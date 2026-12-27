// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge macOS CLI and host-guards sync module runs without Effect or node_modules.
import * as NodeChildProcess from "node:child_process";

import type { FleetHostConfig } from "./marscode-sync-fleet-config.ts";
import { SSH_COMMON_ARGS, type CommandResult } from "./marscode-sync-fleet.ts";
import { assertValidSha, remotePathExpr, shellSingleQuote } from "./marscode-sync-fleet-scripts.ts";
import type { SyncState, TargetDecision } from "./marscode-sync-plan.ts";

export const MAC_CLI_HOSTS_TARGET_ID = "mac-cli";

const MAC_CLI_SYNC_TIMEOUT_MS = 10 * 60_000;
const MAC_CLI_SYNC_MAX_BUFFER = 8 * 1024 * 1024;

const MAC_CLI_EXACT_FILES = new Set(["pnpm-lock.yaml", "vite.config.ts", "tsconfig.base.json"]);
const MAC_CLI_PREFIXES = [
  "packages/ship-queue/",
  "packages/host-guards/",
  "packages/guard-protocol/",
  "packages/playbook/",
  "packages/runlog/",
  "packages/fleet/",
  "packages/surface/",
  "packages/ssh/",
  "packages/shared/",
  "packages/contracts/",
  "scripts/ship/marscode-sync",
];

export interface MacCliHostPlan {
  readonly host: FleetHostConfig;
  readonly decision: TargetDecision;
}

export interface MacCliHostsSyncPlan {
  readonly hosts: ReadonlyArray<MacCliHostPlan>;
  readonly anyHostToSync: boolean;
}

export type MacCliSyncRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly input?: string | undefined;
    readonly timeoutMs: number;
  },
) => CommandResult;

/** Files whose changes require refreshing MarsCode CLIs and host-guards on macOS fleet hosts. */
export function matchesMacCliHostSource(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (MAC_CLI_EXACT_FILES.has(normalized)) return true;
  return MAC_CLI_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** Extracts persisted per-macOS-host synced CLI/guard commit SHAs from `.sync-state.json`. */
export function parseMacCliHostsState(parsed: Partial<SyncState>): {
  readonly macCliHosts?: Readonly<Record<string, string>> | undefined;
} {
  const out: Record<string, string> = {};
  if (parsed.macCliHosts && typeof parsed.macCliHosts === "object") {
    for (const [hostName, sha] of Object.entries(parsed.macCliHosts)) {
      if (typeof sha === "string" && sha.trim().length > 0) {
        out[hostName] = sha.trim();
      }
    }
  }
  return Object.keys(out).length > 0 ? { macCliHosts: out } : {};
}

/** Plans direct CLI and host-guards sync for macOS fleet hosts (never burst-deferred like desktop app builds). */
export function planMacCliHostsSync(input: {
  readonly state: SyncState;
  readonly fleetHosts: ReadonlyArray<FleetHostConfig>;
  readonly only: ReadonlySet<string> | null;
  readonly skipCiHosts: boolean;
  readonly skipFleet: boolean;
  readonly force: boolean;
  readonly getChanged: (fromSha: string) => ReadonlyArray<string> | null;
}): MacCliHostsSyncPlan {
  const macHosts = input.fleetHosts.filter((h) => h.kind === "macos-arm64-app");
  const hosts: MacCliHostPlan[] = macHosts.map((host) => {
    if (input.skipCiHosts || input.skipFleet) {
      return { host, decision: { action: "skip", reason: "flag-skipped" } };
    }
    if (
      input.only &&
      !input.only.has(MAC_CLI_HOSTS_TARGET_ID) &&
      !input.only.has("ci-hosts") &&
      !input.only.has(host.name)
    ) {
      return { host, decision: { action: "skip", reason: "filtered" } };
    }
    if (input.force) {
      return { host, decision: { action: "build", reason: "forced", sinceSha: null } };
    }
    const lastSha = input.state.macCliHosts?.[host.name];
    if (!lastSha) {
      return { host, decision: { action: "build", reason: "initial", sinceSha: null } };
    }
    const changed = input.getChanged(lastSha);
    if (changed === null) {
      return { host, decision: { action: "build", reason: "initial", sinceSha: lastSha } };
    }
    if (changed.some(matchesMacCliHostSource)) {
      return { host, decision: { action: "build", reason: "changed", sinceSha: lastSha } };
    }
    return { host, decision: { action: "skip", reason: "unchanged" } };
  });
  return {
    hosts,
    anyHostToSync: hosts.some((entry) => entry.decision.action === "build"),
  };
}

export function formatMacCliHostsDryRunLines(
  planned: ReadonlyArray<MacCliHostPlan>,
): ReadonlyArray<string> {
  return planned.map(({ host, decision }) => {
    const desc =
      decision.action === "build"
        ? `sync (${decision.reason})`
        : `skip (${decision.reason}${decision.detail ? `: ${decision.detail}` : ""})`;
    return `[dry-run] mac-cli ${host.name} (${host.ssh}): ${desc}`;
  });
}

/** Builds a POSIX shell script that updates CLIs and host-guards on a macOS host without restarting the desktop app. */
export function buildMacCliSyncScript(input: {
  readonly headSha: string;
  readonly repo: string;
  readonly dataRoot: string;
}): string {
  const sha = assertValidSha(input.headSha);
  const qSha = shellSingleQuote(sha);
  const repoExpr = remotePathExpr(input.repo);
  const dataRootExpr = remotePathExpr(input.dataRoot);

  return [
    "set -eu",
    "umask 022",
    'export PATH="$HOME/.local/share/ship-queue-ci/bin:$HOME/.local/bin:$HOME/.local/share/vite-plus/bin:$HOME/.vite-plus/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'if [ -d "$HOME/.local/share/ship-queue-ci/vite-plus" ]; then export VP_HOME="$HOME/.local/share/ship-queue-ci/vite-plus"; fi',
    `REPO=${repoExpr}`,
    `DATA_ROOT=${dataRootExpr}`,
    `HEAD_SHA=${qSha}`,
    'CLI_DATA_ROOT="$DATA_ROOT/cli-sync"',
    'CLI_WORKTREE="$CLI_DATA_ROOT/sync-worktree"',
    'CLI_LOCK_DIR="$DATA_ROOT/.mac-cli-sync.lock"',
    'mkdir -p "$CLI_DATA_ROOT"',
    "acquire_lock() {",
    '  if mkdir "$CLI_LOCK_DIR" 2>/dev/null; then',
    '    printf "%s\\n" "$$" > "$CLI_LOCK_DIR/pid"',
    "    return 0",
    "  fi",
    '  OLD_PID="$(cat "$CLI_LOCK_DIR/pid" 2>/dev/null || true)"',
    "  STALE_LOCK=0",
    '  if [ -n "$OLD_PID" ]; then',
    '    if ! kill -0 "$OLD_PID" 2>/dev/null; then',
    "      STALE_LOCK=1",
    '    elif [ -n "$(find "$CLI_LOCK_DIR" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then',
    "      STALE_LOCK=1",
    "    fi",
    '  elif [ -n "$(find "$CLI_LOCK_DIR" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then',
    "    STALE_LOCK=1",
    "  fi",
    '  if [ "$STALE_LOCK" = "1" ]; then',
    '    rm -rf "$CLI_LOCK_DIR"',
    '    if mkdir "$CLI_LOCK_DIR" 2>/dev/null; then',
    '      printf "%s\\n" "$$" > "$CLI_LOCK_DIR/pid"',
    "      return 0",
    "    fi",
    "  fi",
    "  return 1",
    "}",
    "if ! acquire_lock; then",
    '  printf "MAC_CLI_LOCKED\\n" >&2',
    "  exit 1",
    "fi",
    "trap 'rm -rf \"$CLI_LOCK_DIR\" 2>/dev/null || true' EXIT HUP INT TERM",
    'if [ ! -d "$REPO/.git" ]; then',
    '  printf "MISSING_REPO %s\\n" "$REPO" >&2',
    "  exit 2",
    "fi",
    'git -C "$REPO" fetch --quiet origin main',
    'if [ -d "$CLI_WORKTREE" ] && ! git -C "$CLI_WORKTREE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
    '  rm -rf "$CLI_WORKTREE"',
    "fi",
    'git -C "$REPO" worktree prune',
    'if [ ! -e "$CLI_WORKTREE/.git" ]; then',
    '  git -C "$REPO" worktree add --detach "$CLI_WORKTREE" "$HEAD_SHA"',
    "else",
    '  git -C "$CLI_WORKTREE" reset --hard --quiet',
    '  git -C "$CLI_WORKTREE" clean -fd --quiet',
    '  git -C "$CLI_WORKTREE" checkout --detach --quiet "$HEAD_SHA"',
    "fi",
    'ACTUAL_SHA="$(git -C "$CLI_WORKTREE" rev-parse HEAD)"',
    '[ "$ACTUAL_SHA" = "$HEAD_SHA" ] || { printf "SHA_MISMATCH expected=%s actual=%s\\n" "$HEAD_SHA" "$ACTUAL_SHA" >&2; exit 1; }',
    'NODE_BIN="$(command -v node || true)"',
    '[ -n "$NODE_BIN" ] || { printf "NODE_NOT_FOUND\\n" >&2; exit 1; }',
    '"$NODE_BIN" "$CLI_WORKTREE/scripts/ship/marscode-sync.ts" --target-sha "$HEAD_SHA" --primary "$REPO" --data-root "$CLI_DATA_ROOT" --skip-app --skip-fleet --skip-mobile --skip-ci-hosts',
  ].join("\n");
}

function defaultRunMacCliCmd(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly input?: string | undefined;
    readonly timeoutMs: number;
  },
): CommandResult {
  const res = NodeChildProcess.spawnSync(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    timeout: options.timeoutMs,
    maxBuffer: MAC_CLI_SYNC_MAX_BUFFER,
    stdio: "pipe",
  });
  if (res.error) {
    return { status: 1, stdout: res.stdout ?? "", stderr: res.error.message };
  }
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** Syncs MarsCode CLIs and host-guards directly to each planned macOS fleet host over SSH. */
export function runMacCliHostsSync(input: {
  readonly planned: ReadonlyArray<MacCliHostPlan>;
  readonly primary: string;
  readonly headSha: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly onHostSynced: (hostName: string, sha: string) => void;
  readonly runCmd?: MacCliSyncRunner | undefined;
}): ReadonlyArray<{ readonly host: string; readonly ok: boolean; readonly detail?: string }> {
  const run = input.runCmd ?? defaultRunMacCliCmd;
  const results: Array<{ readonly host: string; readonly ok: boolean; readonly detail?: string }> =
    [];
  for (const { host, decision } of input.planned) {
    if (decision.action !== "build") continue;
    const script = buildMacCliSyncScript({
      headSha: input.headSha,
      repo: host.repo ?? "~/Dev/marscode",
      dataRoot: host.dataRoot ?? "~/.local/share/marscode-sync",
    });
    const res = run("ssh", [...SSH_COMMON_ARGS, "--", host.ssh, "sh", "-s"], {
      cwd: input.primary,
      env: input.env,
      input: `${script}\n`,
      timeoutMs: MAC_CLI_SYNC_TIMEOUT_MS,
    });
    if (res.status === 0) {
      input.onHostSynced(host.name, input.headSha);
      input.log(
        `marscode-sync: synced macOS CLIs on ${host.name} at ${input.headSha.slice(0, 10)}`,
      );
      results.push({ host: host.name, ok: true });
    } else {
      const detail = `${res.stderr}\n${res.stdout}`.trim() || `exited ${res.status}`;
      input.warn(`marscode-sync: warning: macOS CLI sync on ${host.name} failed: ${detail}`);
      results.push({ host: host.name, ok: false, detail });
    }
  }
  return results;
}
