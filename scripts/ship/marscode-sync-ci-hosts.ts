// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge CI-host sync module runs from extracted base tree without Effect/node_modules.
// Syncs MarsCode's CI payload (playbook, runlog, host-guards, infra/ci-host) to CI hosts listed in ci-hosts.json.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import type { SyncState, TargetDecision } from "./marscode-sync-plan.ts";

export const CI_HOSTS_TARGET_ID = "ci-hosts";

const CI_HOST_SYNC_TIMEOUT_MS = 15 * 60_000;
const CI_HOST_WAIT_IDLE_MS = 3 * 60_000;
const CI_HOST_SYNC_MAX_BUFFER = 8 * 1024 * 1024;

const CI_HOST_EXACT_FILES = new Set(["pnpm-lock.yaml", "vite.config.ts", "tsconfig.base.json"]);

const CI_HOST_PREFIXES = [
  "infra/ci-host/",
  "packages/playbook/",
  "packages/runlog/",
  "packages/host-guards/",
  "packages/guard-protocol/",
  "packages/fleet/",
  "packages/surface/",
  "packages/shared/",
  "packages/contracts/",
];

export interface CiHostSyncConfig {
  readonly name: string;
  readonly ssh: string | null;
}

export interface CiHostPlan {
  readonly host: CiHostSyncConfig;
  readonly decision: TargetDecision;
  /** True when `infra/ci-host/` changed (or forced/initial) so rolling tool reconciliation runs. */
  readonly reconcileTools?: boolean | undefined;
}

export interface CiHostsSyncPlan {
  readonly hosts: ReadonlyArray<CiHostPlan>;
  readonly anyHostToSync: boolean;
}

export interface CiHostCommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CiHostSyncRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
  },
) => CiHostCommandResult;

/** Files whose changes require refreshing MarsCode's payload on remote CI hosts. */
export function matchesCiHostPayloadSource(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (CI_HOST_EXACT_FILES.has(normalized)) return true;
  return CI_HOST_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** Files whose changes require rolling CI host toolchain reconciliation (`--reconcile-tools`). */
export function matchesCiHostToolchainSource(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized.startsWith("infra/ci-host/");
}

/** Extracts persisted per-CI-host synced commit SHAs from `.sync-state.json`. */
export function parseCiHostsState(parsed: Partial<SyncState>): {
  readonly ciHosts?: Readonly<Record<string, string>> | undefined;
} {
  const out: Record<string, string> = {};
  if (parsed.ciHosts && typeof parsed.ciHosts === "object") {
    for (const [hostName, sha] of Object.entries(parsed.ciHosts)) {
      if (typeof sha === "string" && sha.trim().length > 0) {
        out[hostName] = sha.trim();
      }
    }
  }
  return Object.keys(out).length > 0 ? { ciHosts: out } : {};
}

/** Parses local (`ssh: null`) and remote (`ssh: string`) entries from `ci-hosts.json`. */
export function parseCiHostsConfig(raw: string): ReadonlyArray<CiHostSyncConfig> {
  const parsed = JSON.parse(raw) as { readonly hosts?: unknown };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.hosts)) {
    throw new Error("ci-hosts.json must contain a hosts array");
  }
  const out: CiHostSyncConfig[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.hosts) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as { readonly name?: unknown; readonly ssh?: unknown };
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!name || seen.has(name)) continue;
    let ssh: string | null;
    if (obj.ssh === null) {
      ssh = null;
    } else if (typeof obj.ssh === "string" && obj.ssh.trim().length > 0) {
      ssh = obj.ssh.trim();
    } else {
      continue;
    }
    seen.add(name);
    out.push({ name, ssh });
  }
  return out;
}

/** Loads CI hosts from `ci-hosts.json`; missing file is normal (returns `[]`). */
export function loadCiHostsForSync(input: {
  readonly configPath: string;
  readonly skipCiHosts: boolean;
  readonly only?: ReadonlySet<string> | undefined;
  readonly warn: (message: string) => void;
}): ReadonlyArray<CiHostSyncConfig> {
  if (input.skipCiHosts) return [];
  if (!NodeFS.existsSync(input.configPath)) return [];
  try {
    return parseCiHostsConfig(NodeFS.readFileSync(input.configPath, "utf8"));
  } catch (err) {
    const targeted = input.only !== undefined && input.only.has(CI_HOSTS_TARGET_ID);
    if (targeted) throw err;
    input.warn(`marscode-sync: warning: ignoring invalid ci-hosts.json: ${String(err)}`);
    return [];
  }
}

export function planCiHostsSync(input: {
  readonly state: SyncState;
  readonly hosts: ReadonlyArray<CiHostSyncConfig>;
  readonly only: ReadonlySet<string> | null;
  readonly skipCiHosts: boolean;
  readonly force: boolean;
  readonly getChanged: (fromSha: string) => ReadonlyArray<string> | null;
}): CiHostsSyncPlan {
  const hosts: CiHostPlan[] = input.hosts.map((host) => {
    if (input.skipCiHosts) {
      return { host, decision: { action: "skip", reason: "flag-skipped" } };
    }
    if (input.only && !input.only.has(CI_HOSTS_TARGET_ID) && !input.only.has(host.name)) {
      return { host, decision: { action: "skip", reason: "filtered" } };
    }
    if (input.force) {
      return {
        host,
        decision: { action: "build", reason: "forced", sinceSha: null },
        reconcileTools: true,
      };
    }
    const lastSha = input.state.ciHosts?.[host.name];
    if (!lastSha) {
      return {
        host,
        decision: { action: "build", reason: "initial", sinceSha: null },
        reconcileTools: true,
      };
    }
    const changed = input.getChanged(lastSha);
    if (changed === null) {
      return {
        host,
        decision: { action: "build", reason: "initial", sinceSha: lastSha },
        reconcileTools: true,
      };
    }
    if (changed.some(matchesCiHostPayloadSource)) {
      return {
        host,
        decision: { action: "build", reason: "changed", sinceSha: lastSha },
        reconcileTools: changed.some(matchesCiHostToolchainSource),
      };
    }
    return { host, decision: { action: "skip", reason: "unchanged" } };
  });
  return {
    hosts,
    anyHostToSync: hosts.some((entry) => entry.decision.action === "build"),
  };
}

export function formatCiHostsDryRunLines(
  planned: ReadonlyArray<CiHostPlan>,
): ReadonlyArray<string> {
  return planned.map(({ host, decision, reconcileTools }) => {
    const desc =
      decision.action === "build"
        ? `${reconcileTools ? "sync+reconcile-tools" : "sync"} (${decision.reason})`
        : `skip (${decision.reason}${decision.detail ? `: ${decision.detail}` : ""})`;
    return `[dry-run] ci-host ${host.name} (${host.ssh ?? "local"}): ${desc}`;
  });
}

function defaultRunSyncCmd(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
  },
): CiHostCommandResult {
  const res = NodeChildProcess.spawnSync(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeoutMs,
    maxBuffer: CI_HOST_SYNC_MAX_BUFFER,
    stdio: "pipe",
  });
  if (res.error) {
    return { status: 1, stdout: res.stdout ?? "", stderr: res.error.message };
  }
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/**
 * Syncs MarsCode payloads to each planned CI host sequentially under per-host maintenance locks.
 * Uses `--reconcile-tools` (local + remote) when `reconcileTools` is set, else `--reconcile-marscode` on remotes.
 */
export function runCiHostsSync(input: {
  readonly planned: ReadonlyArray<CiHostPlan>;
  readonly shipQueueBin: string;
  readonly primary: string;
  readonly headSha: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly onHostSynced: (hostName: string, sha: string) => void;
  readonly runCmd?: CiHostSyncRunner | undefined;
}): ReadonlyArray<{ readonly host: string; readonly ok: boolean; readonly detail?: string }> {
  const run = input.runCmd ?? defaultRunSyncCmd;
  const results: Array<{ readonly host: string; readonly ok: boolean; readonly detail?: string }> =
    [];
  for (const { host, decision, reconcileTools } of input.planned) {
    if (decision.action !== "build") continue;
    const args = [
      "hosts",
      "sync",
      host.name,
      "--source",
      input.primary,
      "--ref",
      input.headSha,
      "--wait-idle-ms",
      String(CI_HOST_WAIT_IDLE_MS),
      ...(reconcileTools
        ? ["--reconcile-tools"]
        : host.ssh !== null
          ? ["--reconcile-marscode"]
          : []),
    ];
    const res = run(input.shipQueueBin, args, {
      cwd: input.primary,
      env: input.env,
      timeoutMs: CI_HOST_SYNC_TIMEOUT_MS,
    });
    if (res.status === 0) {
      input.onHostSynced(host.name, input.headSha);
      input.log(`marscode-sync: synced CI host ${host.name} at ${input.headSha.slice(0, 10)}`);
      results.push({ host: host.name, ok: true });
    } else {
      const detail = `${res.stderr}\n${res.stdout}`.trim() || `exited ${res.status}`;
      input.warn(`marscode-sync: warning: CI host ${host.name} sync failed: ${detail}`);
      results.push({ host: host.name, ok: false, detail });
    }
  }
  return results;
}
