import * as NodeOS from "node:os";

import { syncProvisionHostExceptions } from "./ciExceptionsSync.ts";
import { loadCiHostsManifest, type CiHostEntry, type CiHostsManifest } from "./ciHosts.ts";
import { computeHostLacks, isToolOutOfScope } from "./ciToolVersion.ts";
import { withHostMaintenanceLock } from "./hostMaintenanceLock.ts";
import { syncCiHostPayload } from "./hostPayloadSync.ts";
import { execOnHost, probeCiHost, type HostExecDeps } from "./hostProbe.ts";
import { maybeRepairHostPrefix, verifyPrefixDriftAfterRepair } from "./hostPrefixPolicy.ts";
import {
  clearHostSyncStamp,
  clearRemoteReconciledSha,
  payloadBundleCacheDir,
  readRemotePayloadSha,
  recordHostSyncFailureStamp,
  recordHostSyncSuccessStamp,
  REMOTE_PAYLOAD_DIR,
  resolveTargetPayloadSha,
  writeRemoteReconciledSha,
} from "./payloadBundles.ts";
import { runHostRootProvision, type RootDriftApprovalFn } from "./toolDriftRootApproval.ts";
import { buildToolchainShellSetup, formatDataRootShell } from "./toolchainEnv.ts";

const GUARD_SHIMMED_TOOLS: ReadonlySet<string> = new Set([
  "node",
  "git",
  "gh",
  "pnpm",
  "npm",
  "yarn",
  "bun",
  "pip",
  "pip3",
  "vp",
  "docker",
  "python3",
  "uv",
  "fly",
  "flyctl",
  "doppler",
]);

/** The one line an installer prints when it kept another install's CLI (ci-marscode-cli.sh). */
export const SKIPPED_INSTALL = /^[\w.-]+: warning: skipped .*$/m;

export interface ProvisionCiHostInput {
  readonly queueRoot: string;
  readonly hostName: string;
  readonly manifestPath?: string | undefined;
  readonly marscodeRoot?: string | undefined;
  readonly sourceRef?: string | undefined;
  /** When true with `marscodeRoot`, skip payload upload if `.marscode-payload-sha` already matches and warn-continue on sync failure. */
  readonly syncPayloadIfStale?: boolean | undefined;
  /** When true, runs TOCTOU-safe prefix permission repair even when `onlyTools` is set (default: `!onlyTools`). */
  readonly repairPrefix?: boolean | undefined;
  /** Restrict provisioning to this subset of tool names (used by automated drift convergence). */
  readonly onlyTools?: ReadonlyArray<string> | undefined;
  /** When false, never executes root/sudo/WSL-root commands; owner root-grant approval remains required. */
  readonly allowRoot?: boolean | undefined;
  /** When set, only these catalog tools may run their `root` command (never co-drifted tools). */
  readonly allowedRootTools?: ReadonlyArray<string> | undefined;
  /** When set, requires broker/owner approval before running any root provisioning commands. */
  readonly requestRootApproval?: RootDriftApprovalFn | undefined;
  /** When true, reads catalog from `marscodeRoot`/`sourceRef` without uploading payload (caller already synced it). */
  readonly skipPayloadSync?: boolean | undefined;
  /** Set by callers (`reconcileToolDrift`, `runHostsSyncSubcommand`) that already hold the host maintenance lock. */
  readonly skipMaintenanceLock?: boolean | undefined;
  /** Max ms to wait for active CI jobs on this host to drain before provisioning (default 10m; 0 = skip if busy). */
  readonly waitForIdleMs?: number | undefined;
  readonly onProgress?: ((line: string) => void) | undefined;
  readonly deps?: HostExecDeps | undefined;
}

export interface ProvisionCiHostResult {
  readonly ok: boolean;
  readonly message: string;
  readonly installedTools?: ReadonlyArray<string> | undefined;
  readonly skippedRootTools?: ReadonlyArray<string> | undefined;
  /** Tools whose installer kept another install's CLI that the new one has no flag parity with. */
  readonly skippedTools?: ReadonlyArray<string> | undefined;
  /** True when host prefix permissions were actually repaired (changed) during this provision pass. */
  readonly prefixRepaired?: boolean | undefined;
}

/** Provisions missing user-level tools (and optionally WSL/passwordless-sudo root tools) on one CI host. */
export async function provisionCiHost(input: ProvisionCiHostInput): Promise<ProvisionCiHostResult> {
  const loaded = loadCiHostsManifest({
    overridePath: input.manifestPath,
    marscodeRoot: input.marscodeRoot,
    sourceRef: input.sourceRef,
    homeDir: input.deps?.homeDir,
  });
  if (!loaded.ok || !loaded.manifest) {
    return { ok: false, message: loaded.errors.join("; ") };
  }
  const manifest = loaded.manifest;
  const host = manifest.hosts.find((h) => h.name === input.hostName);
  if (!host) return { ok: false, message: `no CI host ${input.hostName} in manifest` };

  const run = () =>
    provisionCiHostUnlocked(
      input,
      manifest,
      loaded.path ?? undefined,
      loaded.catalogFingerprint,
      loaded.catalogMtimeMs,
      host,
    );
  if (input.skipMaintenanceLock) return run();

  const locked = await withHostMaintenanceLock(
    {
      queueRoot: input.queueRoot,
      hostName: host.name,
      isLocal: host.ssh === null,
      waitForIdleMs: input.waitForIdleMs,
      nowMs: input.deps?.nowMs,
      onWaiting: (ids) =>
        input.onProgress?.(
          `PROVISION host=${host.name} waiting for active CI job(s) ${ids.join(",")} to finish`,
        ),
    },
    run,
  );
  if (!locked.acquired) {
    const detail = locked.activeJobIds?.length
      ? `${locked.reason} (active jobs: ${locked.activeJobIds.join(",")})`
      : locked.reason;
    const msg = `PROVISION host=${host.name} result=skipped: maintenance lock ${detail}`;
    input.onProgress?.(msg);
    return { ok: false, message: msg };
  }
  return locked.value;
}

async function provisionCiHostUnlocked(
  input: ProvisionCiHostInput,
  manifest: CiHostsManifest,
  loadedManifestPath: string | undefined,
  catalogFingerprint: string | undefined,
  catalogMtimeMs: number,
  host: CiHostEntry,
): Promise<ProvisionCiHostResult> {
  let syncedPayloadSha: string | undefined;
  let reconcileTargetSha: string | undefined;
  if (input.marscodeRoot && !input.skipPayloadSync) {
    const bundleCacheDir = payloadBundleCacheDir(
      manifest.hosts,
      input.deps?.homeDir ?? NodeOS.homedir(),
    );
    if (!bundleCacheDir) {
      const detail = "the manifest has no local (ssh: null) host to build payload bundles on";
      if (input.syncPayloadIfStale) {
        input.onProgress?.(`PROVISION host=${host.name} sync result=warning: ${detail}`);
      } else {
        const msg = `PROVISION host=${host.name} sync result=failed: ${detail}`;
        input.onProgress?.(msg);
        return { ok: false, message: msg };
      }
    } else {
      let needsSync = true;
      let resolvedRef = catalogFingerprint?.startsWith("git:")
        ? catalogFingerprint.slice(4)
        : input.sourceRef;
      if (input.syncPayloadIfStale) {
        const targetSha = await resolveTargetPayloadSha(
          input.marscodeRoot,
          resolvedRef,
          input.deps,
        );
        if (targetSha) {
          resolvedRef = targetSha;
          const remoteSha = await readRemotePayloadSha(host, input.deps);
          if (remoteSha === targetSha) {
            needsSync = false;
            reconcileTargetSha = targetSha;
            input.onProgress?.(
              `PROVISION host=${host.name} sync result=current (${targetSha.slice(0, 10)})`,
            );
          }
        }
      }
      if (needsSync) {
        clearHostSyncStamp(input.queueRoot, host.name);
        const synced = await syncCiHostPayload({
          host,
          marscodeRoot: input.marscodeRoot,
          sourceRef: resolvedRef,
          bundleCacheDir,
          queueRoot: input.queueRoot,
          deps: input.deps,
        });
        if (!synced.ok) {
          if (synced.sha) {
            recordHostSyncFailureStamp(
              input.queueRoot,
              host.name,
              synced.sha,
              input.deps?.nowMs?.(),
            );
          }
          if (input.syncPayloadIfStale) {
            input.onProgress?.(`PROVISION host=${host.name} sync result=warning: ${synced.error}`);
          } else {
            const msg = `PROVISION host=${host.name} sync result=failed: ${synced.error}`;
            input.onProgress?.(msg);
            return { ok: false, message: msg };
          }
        } else {
          syncedPayloadSha = synced.sha;
          input.onProgress?.(
            `PROVISION host=${host.name} sync result=ok (${synced.paths.join(", ")})`,
          );
        }
      }
    }
  }

  const probe = await probeCiHost({
    queueRoot: input.queueRoot,
    manifest,
    manifestPath: loadedManifestPath,
    catalogFingerprint,
    catalogMtimeMs,
    host,
    fresh: true,
    deps: input.deps,
  });
  if (!probe) {
    if (syncedPayloadSha && host.ssh !== null) {
      recordHostSyncFailureStamp(
        input.queueRoot,
        host.name,
        syncedPayloadSha,
        input.deps?.nowMs?.(),
      );
    }
    return { ok: false, message: `PROVISION host=${host.name} result=failed: host unreachable` };
  }

  const onlySpecs = input.onlyTools ? [...input.onlyTools] : null;
  const onlyNames = onlySpecs
    ? new Set(onlySpecs.map((spec) => spec.split("@", 1)[0] ?? spec).filter(Boolean))
    : null;
  const lacks = onlySpecs
    ? computeHostLacks(manifest, probe, "base", onlySpecs)
    : computeHostLacks(manifest, probe, "all");
  const lackingNames = new Set(lacks.map((l) => l.split("@", 1)[0] ?? ""));
  const setup = buildToolchainShellSetup({ dataRootShell: formatDataRootShell(host.data_root) });
  const envPrefix = `${setup}; export CI_HOST_PAYLOAD=${REMOTE_PAYLOAD_DIR} CI_DEVTOOLS=${REMOTE_PAYLOAD_DIR}`;
  const installedTools: string[] = [];
  const skippedRootTools: string[] = [];
  const skippedTools: string[] = [];
  let failed = "";
  const prefixOutcome = await maybeRepairHostPrefix({
    shouldRepair: input.repairPrefix ?? !onlyNames,
    hostName: host.name,
    setup,
    policy: manifest.prefix_policy,
    preProbePrefixDrift: probe.__prefix_drift,
    exec: (script, opts) => execOnHost(host, script, input.deps, opts),
    onProgress: input.onProgress,
  });
  const { prefixRepaired, prefixNeedsVerify } = prefixOutcome;
  if (prefixOutcome.failed && !failed) failed = prefixOutcome.failed;

  const targetLacking = onlyNames
    ? [...lackingNames].filter((name) => onlyNames.has(name))
    : [...lackingNames];
  const shouldRefreshGuards =
    manifest.guards !== undefined &&
    (!onlyNames || targetLacking.some((name) => GUARD_SHIMMED_TOOLS.has(name)));
  const willTouchMarscodeTools =
    shouldRefreshGuards ||
    ["playbook", "runlog"].some((toolName) => {
      const spec = manifest.toolchain[toolName];
      if (!spec?.install) return false;
      if (onlyNames && !onlyNames.has(toolName)) return false;
      if (isToolOutOfScope(spec, probe.__os, probe.__arch)) return false;
      return lackingNames.has(toolName) || (!onlyNames && Boolean(spec.refresh));
    });
  if (host.ssh !== null && willTouchMarscodeTools && !syncedPayloadSha) {
    clearHostSyncStamp(input.queueRoot, host.name);
    if (!(await clearRemoteReconciledSha(host, input.deps))) {
      const msg = `PROVISION host=${host.name} result=failed: failed to clear remote reconciled SHA stamp`;
      input.onProgress?.(msg);
      if (reconcileTargetSha) {
        recordHostSyncFailureStamp(
          input.queueRoot,
          host.name,
          reconcileTargetSha,
          input.deps?.nowMs?.(),
        );
      }
      return { ok: false, message: msg };
    }
  }

  for (const [toolName, spec] of Object.entries(manifest.toolchain)) {
    if (onlyNames && !onlyNames.has(toolName)) continue;
    // A tool for another OS or CPU arch is never installed, refresh or not (its installer refuses it).
    if (isToolOutOfScope(spec, probe.__os, probe.__arch)) continue;
    if (!lackingNames.has(toolName) && (onlyNames || !spec.refresh)) continue;
    if (!spec.install) {
      if (lackingNames.has(toolName) && input.allowRoot === false) {
        skippedRootTools.push(toolName);
        input.onProgress?.(
          `PROVISION host=${host.name} tool=${toolName} result=skipped_needs_root`,
        );
      }
      continue;
    }
    const res = await execOnHost(host, `${envPrefix}\n${spec.install}`, input.deps, {
      timeoutMs: 15 * 60_000,
    });
    // An installer that kept another install's CLI (no flag parity) says so in one line: skipped, not failed.
    const skippedWhy = res.exitCode === 0 ? SKIPPED_INSTALL.exec(res.stdout)?.[0] : undefined;
    const line =
      res.exitCode !== 0
        ? `PROVISION host=${host.name} tool=${toolName} result=failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`
        : skippedWhy
          ? `PROVISION host=${host.name} tool=${toolName} result=skipped: ${skippedWhy}`
          : `PROVISION host=${host.name} tool=${toolName} result=installed`;
    input.onProgress?.(line);
    if (res.exitCode !== 0) {
      if (!failed) failed = line;
    } else if (skippedWhy) {
      skippedTools.push(toolName);
    } else {
      installedTools.push(toolName);
    }
  }

  const rootRes = await runHostRootProvision({
    queueRoot: input.queueRoot,
    manifest,
    host,
    probe,
    lackingNames,
    onlyNames,
    allowRoot: input.allowRoot !== false,
    allowedRootSet: input.allowedRootTools ? new Set(input.allowedRootTools) : null,
    requestRootApproval: input.requestRootApproval,
    execCmd: (cmd) => execOnHost(host, cmd, input.deps, { timeoutMs: 15 * 60_000 }),
    onProgress: input.onProgress,
  });
  for (const toolName of rootRes.installedTools) {
    if (!installedTools.includes(toolName)) installedTools.push(toolName);
  }
  skippedRootTools.push(...rootRes.skippedRootTools);
  if (rootRes.failed && !failed) failed = rootRes.failed;

  const guards = manifest.guards;
  let guardsRefreshed = false;
  if (shouldRefreshGuards && guards) {
    const res = await execOnHost(host, `${envPrefix}\n${guards.install}`, input.deps, {
      timeoutMs: 15 * 60_000,
    });
    const guardsSkipped = res.exitCode === 0 ? SKIPPED_INSTALL.exec(res.stdout)?.[0] : undefined;
    const line =
      res.exitCode !== 0
        ? `PROVISION host=${host.name} guards result=failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`
        : guardsSkipped
          ? `PROVISION host=${host.name} guards result=skipped: ${guardsSkipped}`
          : `PROVISION host=${host.name} guards result=installed`;
    input.onProgress?.(line);
    if (res.exitCode !== 0) {
      if (!failed) failed = line;
    } else if (!guardsSkipped) {
      guardsRefreshed = true;
    }
  }

  if (installedTools.length > 0 || guardsRefreshed || prefixNeedsVerify) {
    const afterProbe = await probeCiHost({
      queueRoot: input.queueRoot,
      manifest,
      manifestPath: loadedManifestPath,
      catalogFingerprint,
      catalogMtimeMs,
      host,
      fresh: true,
      deps: input.deps,
    });
    if (!failed) {
      if (!afterProbe) {
        failed = `PROVISION host=${host.name} result=failed: host unreachable after install`;
        input.onProgress?.(failed);
      } else {
        const verifiedTools = new Set<string>([
          ...installedTools,
          ...(guardsRefreshed ? targetLacking.filter((name) => GUARD_SHIMMED_TOOLS.has(name)) : []),
        ]);
        if (verifiedTools.size > 0) {
          const remainingLacks = onlySpecs
            ? computeHostLacks(manifest, afterProbe, "base", onlySpecs)
            : computeHostLacks(manifest, afterProbe, "all");
          const stillDrifted = remainingLacks.filter((lack) =>
            verifiedTools.has(lack.split("@", 1)[0] ?? ""),
          );
          if (stillDrifted.length > 0) {
            failed = `PROVISION host=${host.name} result=failed: still drifted after install (${stillDrifted.join(", ")})`;
            input.onProgress?.(failed);
          }
        }
        if (prefixNeedsVerify) {
          const msg = verifyPrefixDriftAfterRepair({
            hostName: host.name,
            rawPrefixDrift: afterProbe.__prefix_drift,
            targeted: onlyNames !== null,
            onProgress: input.onProgress,
          });
          if (msg && !failed) failed = msg;
        }
      }
    }
  }

  if (host.ssh !== null && !onlyNames) {
    const excErr = await syncProvisionHostExceptions(host, input.onProgress, input.deps);
    if (excErr && !failed) failed = excErr;
  }

  if ((syncedPayloadSha || willTouchMarscodeTools) && host.ssh !== null) {
    const stampSha =
      syncedPayloadSha ??
      reconcileTargetSha ??
      (await readRemotePayloadSha(host, input.deps)) ??
      undefined;
    if (failed) {
      if (stampSha) {
        recordHostSyncFailureStamp(input.queueRoot, host.name, stampSha, input.deps?.nowMs?.());
      }
    } else if (!onlyNames && stampSha) {
      if (await writeRemoteReconciledSha(host, stampSha, input.deps)) {
        recordHostSyncSuccessStamp(input.queueRoot, host.name, stampSha);
      } else {
        failed = `PROVISION host=${host.name} result=failed: failed to write remote reconciled SHA stamp`;
        input.onProgress?.(failed);
        recordHostSyncFailureStamp(input.queueRoot, host.name, stampSha, input.deps?.nowMs?.());
      }
    }
  }

  return failed
    ? {
        ok: false,
        message: failed,
        installedTools,
        skippedRootTools,
        skippedTools,
        ...(prefixRepaired ? { prefixRepaired } : {}),
      }
    : {
        ok: true,
        message: `Provisioned ${host.name}`,
        installedTools,
        skippedRootTools,
        skippedTools,
        ...(prefixRepaired ? { prefixRepaired } : {}),
      };
}
