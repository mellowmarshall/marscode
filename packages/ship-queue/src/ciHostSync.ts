// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Fast MarsCode CLI/guards sync to remote CI hosts and pre-route lag reconciliation.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { syncExceptionsToRemoteHost } from "./ciExceptionsSync.ts";
import { loadCiHostsManifest, type CiHostEntry, type CiHostsManifest } from "./ciHosts.ts";
import { execOnHost, type HostExecDeps } from "./hostProbe.ts";
import { runHostPrefixRepair } from "./hostPrefixPolicy.ts";
import { provisionCiHost, SKIPPED_INSTALL, syncCiHostPayload } from "./hostProvision.ts";
import {
  payloadBundleCacheDir,
  readRemotePayloadSha,
  REMOTE_PAYLOAD_DIR,
  resolveTargetPayloadSha,
} from "./payloadBundles.ts";
import { buildToolchainShellSetup, formatDataRootShell } from "./toolchainEnv.ts";

export const MARSCODE_PAYLOAD_TOOLS = ["playbook", "runlog"] as const;

const SHA_RE = /^[0-9a-f]{40,64}$/;
const SAFE_HOST_FILE_RE = /[^A-Za-z0-9._-]/g;
export const FAILED_RETRY_COOLDOWN_MS = 10 * 60_000;
const activeHostSyncs = new Map<string, Promise<RemoteHostSyncOutcome>>();

export interface MarscodeReconcileResult {
  readonly ok: boolean;
  readonly message: string;
  readonly installedTools: ReadonlyArray<string>;
  readonly skippedTools: ReadonlyArray<string>;
}

/**
 * Reinstalls only MarsCode's own payload CLIs (`playbook`, `runlog`) and `guards` from the
 * host's already-synced `REMOTE_PAYLOAD_DIR`. Never touches slow third-party tools or sudo.
 */
export async function reconcileMarscodeToolsOnHost(input: {
  readonly host: CiHostEntry;
  readonly manifest: CiHostsManifest;
  readonly onProgress?: ((line: string) => void) | undefined;
  readonly deps?: HostExecDeps | undefined;
}): Promise<MarscodeReconcileResult> {
  const { host, manifest } = input;
  const setup = buildToolchainShellSetup({ dataRootShell: formatDataRootShell(host.data_root) });
  const envPrefix = `${setup}; export CI_HOST_PAYLOAD=${REMOTE_PAYLOAD_DIR} CI_DEVTOOLS=${REMOTE_PAYLOAD_DIR}`;
  const installedTools: string[] = [];
  const skippedTools: string[] = [];
  let failed = "";

  const repair = await runHostPrefixRepair({
    hostName: host.name,
    setup,
    policy: manifest.prefix_policy,
    exec: (script, opts) => execOnHost(host, script, input.deps, opts),
    onProgress: input.onProgress,
  });
  if (!repair.ok && !failed) failed = repair.line;

  for (const toolName of MARSCODE_PAYLOAD_TOOLS) {
    const spec = manifest.toolchain[toolName];
    if (!spec?.install) continue;
    const res = await execOnHost(host, `${envPrefix}\n${spec.install}`, input.deps, {
      timeoutMs: 120_000,
    });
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

  if (manifest.guards?.install) {
    const res = await execOnHost(host, `${envPrefix}\n${manifest.guards.install}`, input.deps, {
      timeoutMs: 120_000,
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
    } else if (guardsSkipped) {
      skippedTools.push("guards");
    } else {
      installedTools.push("guards");
    }
  }

  return failed
    ? { ok: false, message: failed, installedTools, skippedTools }
    : {
        ok: true,
        message: `Reconciled MarsCode tools on ${host.name}`,
        installedTools,
        skippedTools,
      };
}

/** Resolves the local MarsCode primary repository if present on this host. */
export function resolveMarscodePrimary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = NodeOS.homedir(),
): string | null {
  const candidates = [env.MARSCODE_ROOT?.trim(), NodePath.join(homeDir, "Dev", "marscode")].filter(
    (p): p is string => Boolean(p),
  );
  for (const dir of candidates) {
    if (
      NodeFS.existsSync(NodePath.join(dir, ".git")) &&
      NodeFS.existsSync(NodePath.join(dir, "infra", "ci-host", "ci-hosts.json"))
    ) {
      return dir;
    }
  }
  return null;
}

function attemptStampPath(queueRoot: string, hostName: string): string {
  const safe = hostName.replace(SAFE_HOST_FILE_RE, "_");
  return NodePath.join(queueRoot, "ci-host-sync-attempted", `${safe}.sha`);
}

function readStamp(
  path: string,
  nowMs: number,
): { readonly sha: string | null; readonly skip: boolean } {
  try {
    const text = NodeFS.readFileSync(path, "utf8").trim();
    const [sha, failedAtRaw] = text.split(" ");
    if (!sha || !SHA_RE.test(sha)) return { sha: null, skip: false };
    if (!failedAtRaw) return { sha, skip: true };
    const failedAt = Number.parseInt(failedAtRaw, 10);
    return {
      sha,
      skip: Number.isFinite(failedAt) && nowMs - failedAt < FAILED_RETRY_COOLDOWN_MS,
    };
  } catch {
    return { sha: null, skip: false };
  }
}

function writeStamp(path: string, sha: string, failedAtMs?: number): void {
  try {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    const line = failedAtMs !== undefined ? `${sha} ${failedAtMs}\n` : `${sha}\n`;
    NodeFS.writeFileSync(path, line, "utf8");
  } catch {
    // Non-fatal: next job will simply re-check the remote SHA.
  }
}

export type RemoteHostSyncOutcome =
  | { readonly status: "skipped"; readonly reason: string }
  | { readonly status: "already_checked"; readonly sha: string }
  | { readonly status: "current"; readonly sha: string }
  | { readonly status: "synced"; readonly sha: string }
  | { readonly status: "failed"; readonly sha: string; readonly error: string };

/**
 * Pre-route safety net: before running CI on a remote host, ensures its MarsCode payload
 * (`playbook`, `runlog`, `guards`) matches `origin/main` of the local MarsCode primary checkout.
 * Checked and attempted at most once per `(host, sha)` (with a 10-minute retry cooldown on
 * failure), serialized per host in-process, and never throws to fail a CI job.
 */
export async function ensureRemoteHostCurrent(input: {
  readonly queueRoot: string;
  readonly host: CiHostEntry & { readonly ssh: string };
  readonly log: (text: string) => void;
  readonly manifestPath?: string | undefined;
  readonly marscodeRoot?: string | null | undefined;
  readonly sourceRef?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly deps?: HostExecDeps | undefined;
}): Promise<RemoteHostSyncOutcome> {
  const key = `${input.queueRoot}\0${input.host.name}`;
  const inFlight = activeHostSyncs.get(key);
  if (inFlight) return inFlight;
  const run = runEnsureRemoteHostCurrent(input).finally(() => {
    if (activeHostSyncs.get(key) === run) activeHostSyncs.delete(key);
  });
  activeHostSyncs.set(key, run);
  return run;
}

async function runEnsureRemoteHostCurrent(input: {
  readonly queueRoot: string;
  readonly host: CiHostEntry & { readonly ssh: string };
  readonly log: (text: string) => void;
  readonly manifestPath?: string | undefined;
  readonly marscodeRoot?: string | null | undefined;
  readonly sourceRef?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly deps?: HostExecDeps | undefined;
}): Promise<RemoteHostSyncOutcome> {
  const marscodeRoot =
    input.marscodeRoot !== undefined
      ? input.marscodeRoot
      : resolveMarscodePrimary(process.env, input.deps?.homeDir ?? NodeOS.homedir());
  if (!marscodeRoot) return { status: "skipped", reason: "no local marscode checkout" };

  const targetSha = await resolveTargetPayloadSha(marscodeRoot, input.sourceRef, input.deps);
  if (!targetSha) return { status: "skipped", reason: "cannot resolve marscode target commit" };

  const nowMs = input.nowMs ?? Date.now();
  const stampPath = attemptStampPath(input.queueRoot, input.host.name);
  const stamp = readStamp(stampPath, nowMs);
  if (stamp.sha === targetSha && stamp.skip) {
    return { status: "already_checked", sha: targetSha };
  }

  try {
    const remoteSha = await readRemotePayloadSha(input.host, input.deps);
    if (remoteSha === targetSha) {
      writeStamp(stampPath, targetSha);
      return { status: "current", sha: targetSha };
    }

    const loaded = loadCiHostsManifest({ overridePath: input.manifestPath });
    if (!loaded.ok || !loaded.manifest) {
      return { status: "skipped", reason: loaded.errors[0] ?? "ci-hosts.json unreadable" };
    }
    const bundleCacheDir = payloadBundleCacheDir(
      loaded.manifest.hosts,
      input.deps?.homeDir ?? NodeOS.homedir(),
    );
    if (!bundleCacheDir) {
      return { status: "skipped", reason: "manifest has no local host for bundle cache" };
    }

    input.log(
      `ci host ${input.host.name}: MarsCode tools behind (${remoteSha ? remoteSha.slice(0, 10) : "unknown"} != ${targetSha.slice(0, 10)}); syncing...`,
    );
    const synced = await syncCiHostPayload({
      host: input.host,
      marscodeRoot,
      sourceRef: targetSha,
      bundleCacheDir,
      deps: input.deps,
    });
    if (!synced.ok) {
      writeStamp(stampPath, targetSha, nowMs);
      const err = synced.error ?? "payload sync failed";
      input.log(`ci host ${input.host.name}: MarsCode payload sync warning: ${err}`);
      return { status: "failed", sha: targetSha, error: err };
    }

    const rec = await reconcileMarscodeToolsOnHost({
      host: input.host,
      manifest: loaded.manifest,
      deps: input.deps,
    });
    if (!rec.ok) {
      writeStamp(stampPath, targetSha, nowMs);
      input.log(`ci host ${input.host.name}: MarsCode tool reconcile warning: ${rec.message}`);
      return { status: "failed", sha: targetSha, error: rec.message };
    }
    writeStamp(stampPath, targetSha);
    input.log(`ci host ${input.host.name}: MarsCode tools synced to ${targetSha.slice(0, 10)}`);
    return { status: "synced", sha: targetSha };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    writeStamp(stampPath, targetSha, nowMs);
    input.log(`ci host ${input.host.name}: MarsCode tool sync warning: ${detail}`);
    return { status: "failed", sha: targetSha, error: detail };
  }
}

/** Wires `ensureRemoteHostCurrent` for `ShipQueueDeps`, never throwing to fail a CI job. */
export function makeRemoteHostSyncChecker(
  queueRoot: string,
  options?: {
    readonly manifestPath?: string | undefined;
    readonly marscodeRoot?: string | null | undefined;
    readonly deps?: HostExecDeps | undefined;
  },
): (input: {
  readonly host: CiHostEntry & { readonly ssh: string };
  readonly log: (text: string) => void;
}) => Promise<void> {
  return async ({ host, log }) => {
    try {
      await ensureRemoteHostCurrent({
        queueRoot,
        host,
        log,
        manifestPath: options?.manifestPath,
        marscodeRoot: options?.marscodeRoot,
        deps: options?.deps,
      });
    } catch (err) {
      log(
        `ci host ${host.name}: MarsCode tool sync warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
}

/** Implements `ship-queue hosts sync <HOST|--all> [--source DIR] [--ref REF] [--reconcile-tools|--reconcile-marscode|--exceptions-only]`. */
export async function runHostsSyncSubcommand(input: {
  readonly root: string;
  readonly rest: ReadonlyArray<string>;
  readonly manifestPath: string | undefined;
  readonly usage: string;
  readonly io: {
    readonly stdout: (text: string) => void;
    readonly stderr: (text: string) => void;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly cwd: string;
  };
  readonly hostDeps?: HostExecDeps | undefined;
}): Promise<number> {
  const { root, rest, manifestPath, usage, io, hostDeps } = input;
  const syncAll = rest.includes("--all");
  const exceptionsOnly = rest.includes("--exceptions-only");
  const reconcileTools = rest.includes("--reconcile-tools");
  const reconcileMarscode = rest.includes("--reconcile-marscode");
  const srcIdx = rest.indexOf("--source");
  const refIdx = rest.indexOf("--ref");
  const flagValues = new Set<number>();
  if (srcIdx >= 0) flagValues.add(srcIdx + 1);
  if (refIdx >= 0) flagValues.add(refIdx + 1);
  const hostName = rest.find((a, idx) => !a.startsWith("--") && !flagValues.has(idx)) ?? "";
  if (!syncAll && !hostName) {
    io.stderr(usage);
    return 64;
  }
  const marscodeRoot =
    (srcIdx >= 0 ? rest[srcIdx + 1] : undefined) || io.env.MARSCODE_ROOT?.trim() || io.cwd;
  const sourceRef = (refIdx >= 0 ? rest[refIdx + 1] : undefined) || "HEAD";
  const loaded = loadCiHostsManifest({ overridePath: manifestPath });
  if (!loaded.ok || !loaded.manifest) {
    io.stderr(`ship-queue hosts sync: ${loaded.errors.join("; ")}\n`);
    return 1;
  }
  const targets = syncAll
    ? loaded.manifest.hosts.filter((h) => h.ssh !== null)
    : loaded.manifest.hosts.filter((h) => h.name === hostName);
  if (!syncAll && targets.length === 0) {
    io.stderr(`ship-queue hosts sync: no CI host ${hostName}\n`);
    return 1;
  }

  if (exceptionsOnly) {
    let anyFailed = false;
    for (const host of targets) {
      if (host.ssh === null) {
        io.stdout(`skipped ${host.name}: local host already owns ~/.local/lib/exceptions.json\n`);
        continue;
      }
      const excRes = await syncExceptionsToRemoteHost({
        host,
        runRemote: hostDeps?.runRemote,
        homeDir: hostDeps?.homeDir,
      });
      if (!excRes.ok) {
        io.stderr(`ship-queue hosts sync: ${host.name}: exceptions.json: ${excRes.error}\n`);
        anyFailed = true;
      } else {
        const label = excRes.status === "synced" ? excRes.sha256.slice(0, 10) : excRes.status;
        io.stdout(`synced ${host.name}: ~/.local/lib/exceptions.json (${label})\n`);
      }
    }
    return anyFailed ? 1 : 0;
  }

  const bundleCacheDir = payloadBundleCacheDir(
    loaded.manifest.hosts,
    hostDeps?.homeDir ?? NodeOS.homedir(),
  );
  if (!bundleCacheDir) {
    io.stderr(
      "ship-queue hosts sync: the manifest has no local (ssh: null) host to build payload bundles on\n",
    );
    return 1;
  }

  let anyFailed = false;
  for (const host of targets) {
    const res = await syncCiHostPayload({
      host,
      marscodeRoot,
      sourceRef,
      bundleCacheDir,
      deps: hostDeps,
    });
    if (!res.ok) {
      io.stderr(`ship-queue hosts sync: ${host.name}: ${res.error ?? "failed"}\n`);
      anyFailed = true;
      continue;
    }
    io.stdout(`synced ${host.name}: ${res.paths.join(", ")}\n`);
    if (host.ssh !== null) {
      const excRes = await syncExceptionsToRemoteHost({
        host,
        runRemote: hostDeps?.runRemote,
        homeDir: hostDeps?.homeDir,
      });
      if (!excRes.ok) {
        io.stderr(`ship-queue hosts sync: ${host.name}: exceptions.json: ${excRes.error}\n`);
        anyFailed = true;
      } else {
        const label = excRes.status === "synced" ? excRes.sha256.slice(0, 10) : excRes.status;
        io.stdout(`synced ${host.name}: ~/.local/lib/exceptions.json (${label})\n`);
      }
    }
    if (reconcileMarscode) {
      const rec = await reconcileMarscodeToolsOnHost({
        host,
        manifest: loaded.manifest,
        onProgress: (line) => io.stdout(`${line}\n`),
        deps: hostDeps,
      });
      if (!rec.ok) {
        io.stderr(`ship-queue hosts sync: ${rec.message}\n`);
        anyFailed = true;
        continue;
      }
      if (res.sha) writeStamp(attemptStampPath(root, host.name), res.sha);
    } else if (reconcileTools) {
      const prov = await provisionCiHost({
        queueRoot: root,
        hostName: host.name,
        manifestPath,
        allowRoot: false,
        onProgress: (line) => io.stdout(`${line}\n`),
        deps: hostDeps,
      });
      if (!prov.ok) {
        io.stderr(`ship-queue hosts sync: ${prov.message}\n`);
        anyFailed = true;
        continue;
      }
      if (res.sha) writeStamp(attemptStampPath(root, host.name), res.sha);
    }
  }
  return anyFailed ? 1 : 0;
}
