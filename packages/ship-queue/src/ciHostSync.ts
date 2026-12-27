// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Fast MarsCode CLI/guards sync to remote CI hosts and pre-route lag reconciliation.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { canonicalConfigHomeDir } from "@t3tools/guard-protocol/config-home";

import { loadCiHostsManifest, type CiHostEntry, type CiHostsManifest } from "./ciHosts.ts";
import { withHostMaintenanceLock } from "./hostMaintenanceLock.ts";
import { syncCiHostPayload } from "./hostPayloadSync.ts";
import { execOnHost, type HostExecDeps } from "./hostProbe.ts";
import { runHostPrefixRepair } from "./hostPrefixPolicy.ts";
import { SKIPPED_INSTALL } from "./hostProvision.ts";
import {
  payloadBundleCacheDir,
  readRemotePayloadSha,
  readRemoteReconciledSha,
  REMOTE_PAYLOAD_DIR,
  resolveTargetPayloadSha,
  writeRemoteReconciledSha,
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

/**
 * Resolves the local MarsCode primary repository if present on this host. Uses
 * `canonicalConfigHomeDir(env)` when `homeDir` is omitted so forged `HOME` cannot redirect a worker.
 */
export function resolveMarscodePrimary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir?: string,
): string | null {
  const envRoot = env.MARSCODE_ROOT?.trim();
  if (homeDir === undefined && env.VITEST && !envRoot) return null;
  const resolvedHome = homeDir ?? canonicalConfigHomeDir(env);
  const candidates = [envRoot, NodePath.join(resolvedHome, "Dev", "marscode")].filter(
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

/** Records a successful payload sync SHA stamp so pre-route checks skip redundant checks. */
export function recordHostSyncSuccessStamp(queueRoot: string, hostName: string, sha: string): void {
  writeStamp(attemptStampPath(queueRoot, hostName), sha);
}

/** Records a failed sync/reconcile attempt with cooldown so pre-route checks retry after expiry. */
export function recordHostSyncFailureStamp(
  queueRoot: string,
  hostName: string,
  sha: string,
  nowMs: number = Date.now(),
): void {
  writeStamp(attemptStampPath(queueRoot, hostName), sha, nowMs);
}

/** Clears any prior local sync stamp before replacing a remote host's payload. */
export function clearHostSyncStamp(queueRoot: string, hostName: string): void {
  try {
    NodeFS.rmSync(attemptStampPath(queueRoot, hostName), { force: true });
  } catch {
    // Non-fatal: stamp may not exist.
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
  readonly jobId?: string | undefined;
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
  readonly jobId?: string | undefined;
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
      : resolveMarscodePrimary(process.env, input.deps?.homeDir);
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
    const remoteReconciledSha = await readRemoteReconciledSha(input.host, input.deps);
    if (remoteReconciledSha === targetSha) {
      writeStamp(stampPath, targetSha);
      return { status: "current", sha: targetSha };
    }

    const loaded = loadCiHostsManifest({
      overridePath: input.manifestPath,
      marscodeRoot,
      sourceRef: targetSha,
      homeDir: input.deps?.homeDir,
    });
    if (!loaded.ok || !loaded.manifest) {
      return { status: "skipped", reason: loaded.errors[0] ?? "ci-hosts.json unreadable" };
    }
    const bundleCacheDir = payloadBundleCacheDir(
      loaded.manifest.hosts,
      input.deps?.homeDir ?? canonicalConfigHomeDir(process.env),
    );
    if (!bundleCacheDir) {
      return { status: "skipped", reason: "manifest has no local host for bundle cache" };
    }

    const locked = await withHostMaintenanceLock(
      {
        queueRoot: input.queueRoot,
        hostName: input.host.name,
        excludeJobId: input.jobId,
        waitForIdleMs: 0,
        nowMs: input.deps?.nowMs,
      },
      async (): Promise<RemoteHostSyncOutcome> => {
        const remotePayloadSha = await readRemotePayloadSha(input.host, input.deps);
        input.log(
          `ci host ${input.host.name}: MarsCode tools behind (${remoteReconciledSha ? remoteReconciledSha.slice(0, 10) : "unknown"} != ${targetSha.slice(0, 10)}); syncing...`,
        );
        if (remotePayloadSha !== targetSha) {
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
        }
        const rec = await reconcileMarscodeToolsOnHost({
          host: input.host,
          manifest: loaded.manifest!,
          deps: input.deps,
        });
        if (!rec.ok) {
          writeStamp(stampPath, targetSha, nowMs);
          input.log(`ci host ${input.host.name}: MarsCode tool reconcile warning: ${rec.message}`);
          return { status: "failed", sha: targetSha, error: rec.message };
        }
        const stamped = await writeRemoteReconciledSha(input.host, targetSha, input.deps);
        if (!stamped) {
          writeStamp(stampPath, targetSha, nowMs);
          const err = "failed to write remote reconciled SHA stamp";
          input.log(`ci host ${input.host.name}: MarsCode tool reconcile warning: ${err}`);
          return { status: "failed", sha: targetSha, error: err };
        }
        writeStamp(stampPath, targetSha);
        input.log(`ci host ${input.host.name}: MarsCode tools synced to ${targetSha.slice(0, 10)}`);
        return { status: "synced", sha: targetSha };
      },
    );
    if (!locked.acquired) {
      return {
        status: "skipped",
        reason:
          locked.reason === "busy" ? "host busy with another CI job" : "host under maintenance",
      };
    }
    return locked.value;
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
  readonly jobId?: string | undefined;
  readonly log: (text: string) => void;
}) => Promise<void> {
  return async ({ host, jobId, log }) => {
    try {
      await ensureRemoteHostCurrent({
        queueRoot,
        host,
        ...(jobId ? { jobId } : {}),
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
