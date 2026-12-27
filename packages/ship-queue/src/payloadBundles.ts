// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Builds the CI host payload's CLI bundles from the exact synced commit, cached per commit.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expandDataRoot, type CiHostEntry } from "./ciHosts.ts";
import { execOnHost, type HostExecDeps } from "./hostProbe.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { HOST_UMASK } from "./hostPrefixPolicy.ts";
import { buildToolchainEnv } from "./toolchainEnv.ts";
import type { ProcessRunner } from "./types.ts";

export const REMOTE_PAYLOAD_DIR = "$HOME/.local/share/ship-queue-ci/marscode-ci-host";
/** Commit SHA stamped atomically inside `REMOTE_PAYLOAD_DIR` when `syncCiHostPayload` unpacks. */
export const REMOTE_PAYLOAD_SHA_FILE = ".marscode-payload-sha";
/** Commit SHA stamped atomically inside `REMOTE_PAYLOAD_DIR` only after MarsCode tool reconciliation succeeds. */
export const REMOTE_RECONCILED_SHA_FILE = ".marscode-reconciled-sha";
const PAYLOAD_SHA_RE = /^[0-9a-f]{40,64}$/;
const SAFE_HOST_STAMP_RE = /[^A-Za-z0-9._-]/g;
export const FAILED_RETRY_COOLDOWN_MS = 10 * 60_000;

function hostSyncStampPath(queueRoot: string, hostName: string): string {
  const safe = hostName.replace(SAFE_HOST_STAMP_RE, "_");
  return NodePath.join(queueRoot, "ci-host-sync-attempted", `${safe}.sha`);
}

export function readHostSyncStamp(
  queueRoot: string,
  hostName: string,
  nowMs: number,
): { readonly sha: string | null; readonly skip: boolean } {
  try {
    const text = NodeFS.readFileSync(hostSyncStampPath(queueRoot, hostName), "utf8").trim();
    const [sha, failedAtRaw] = text.split(" ");
    if (!sha || !PAYLOAD_SHA_RE.test(sha)) return { sha: null, skip: false };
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

function writeHostSyncStampFile(
  queueRoot: string,
  hostName: string,
  sha: string,
  failedAtMs?: number,
): void {
  try {
    const path = hostSyncStampPath(queueRoot, hostName);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    const line = failedAtMs !== undefined ? `${sha} ${failedAtMs}\n` : `${sha}\n`;
    NodeFS.writeFileSync(path, line, "utf8");
  } catch {
    // Non-fatal: next job will simply re-check the remote SHA.
  }
}

/** Records a successful payload sync SHA stamp so pre-route checks skip redundant checks. */
export function recordHostSyncSuccessStamp(queueRoot: string, hostName: string, sha: string): void {
  writeHostSyncStampFile(queueRoot, hostName, sha);
}

/** Records a failed sync/reconcile attempt with cooldown so pre-route checks retry after expiry. */
export function recordHostSyncFailureStamp(
  queueRoot: string,
  hostName: string,
  sha: string,
  nowMs: number = Date.now(),
): void {
  writeHostSyncStampFile(queueRoot, hostName, sha, nowMs);
}

/** Clears any prior local sync stamp before replacing a remote host's payload. */
export function clearHostSyncStamp(queueRoot: string, hostName: string): void {
  try {
    NodeFS.rmSync(hostSyncStampPath(queueRoot, hostName), { force: true });
  } catch {
    // Non-fatal: stamp may not exist.
  }
}

/** Packages whose `dist/bin.mjs` the payload carries: runlog and playbook CLIs, and the host guards. */
export const PAYLOAD_BUNDLE_PACKAGES: ReadonlyArray<string> = ["runlog", "playbook", "host-guards"];

/**
 * The payload path of each bundle, relative to a build directory: each package's CLI, and the
 * playbook's design scan (`ci-marscode-cli.sh` installs it where repos' design evidence runs it).
 */
export const PAYLOAD_BUNDLE_PATHS: ReadonlyArray<string> = [
  ...PAYLOAD_BUNDLE_PACKAGES.map((p) => `packages/${p}/dist/bin.mjs`),
  "packages/playbook/dist/pb_design_scan.mjs",
];

/** Bundles missing (or empty) in a build directory; a usable build has none. */
export function missingPayloadBundles(dir: string): ReadonlyArray<string> {
  return PAYLOAD_BUNDLE_PATHS.filter((rel) => {
    try {
      return NodeFS.statSync(NodePath.join(dir, rel)).size === 0;
    } catch {
      return true;
    }
  });
}

/** Longest one build may take once it holds the lock. */
const BUILD_TIMEOUT_MS = 15 * 60_000;
/** Longest a build waits for another build of the same cache to finish. */
const LOCK_WAIT_S = 15 * 60;
const KEEP_BUILDS = 5;

const CACHE_REL: ReadonlyArray<string> = ["ship-queue-ci", "payload-bundles"];

/** The data root a `payloadBundleCacheDir` result sits under (undefined for any other path). */
function dataRootOf(cacheDir: string): string | undefined {
  const parts = NodePath.resolve(cacheDir).split(NodePath.sep);
  return parts.slice(-2).join("/") === CACHE_REL.join("/")
    ? parts.slice(0, -2).join(NodePath.sep) || NodePath.sep
    : undefined;
}

/** `<local data root>/ship-queue-ci/payload-bundles` for a local CI host, or `~/.cache/marscode/ship-queue-ci/payload-bundles` on a remote-only workstation. */
export function payloadBundleCacheDir(
  hosts: ReadonlyArray<CiHostEntry>,
  homeDir: string = NodeOS.homedir(),
): string | null {
  const local = hosts.find((h) => h.ssh === null);
  if (local) return NodePath.join(expandDataRoot(local.data_root, homeDir), ...CACHE_REL);
  return hosts.length > 0 ? NodePath.join(homeDir, ".cache", "marscode", ...CACHE_REL) : null;
}

/**
 * The bundles for `sha`, built once from a detached worktree of that commit (frozen lockfile,
 * `vp pack` per package) and kept under `<cacheDir>/<sha>`. A bundle therefore always matches
 * the source it ships with. The newest few builds are kept.
 */
export async function buildPayloadBundles(input: {
  readonly marscodeRoot: string;
  readonly sha: string;
  readonly cacheDir: string;
  readonly run?: ProcessRunner | undefined;
}): Promise<{ readonly ok: boolean; readonly dir: string; readonly error?: string | undefined }> {
  const dir = NodePath.join(input.cacheDir, input.sha);
  if (!/^[0-9a-f]{40,64}$/.test(input.sha)) {
    return { ok: false, dir, error: `not a commit id: ${JSON.stringify(input.sha)}` };
  }
  if (NodeFS.existsSync(NodePath.join(dir, ".complete"))) {
    if (missingPayloadBundles(dir).length === 0) {
      // A cache hit counts as use, so the newest-first prune keeps commits that are still synced.
      const at = new Date();
      NodeFS.utimesSync(dir, at, at);
      return { ok: true, dir };
    }
    // A cached build that lost a bundle is not a build: drop it and build again.
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
  const run = input.run ?? nodeProcessRunner;
  const script = [
    "set -euo pipefail",
    `umask ${HOST_UMASK}`,
    "root=$1; sha=$2; cache=$3; keep=$4; lockwait=$5; shift 5",
    'mkdir -p "$cache"',
    // One build at a time per cache: concurrent installs race on the managed toolchain download
    // and fall back to the wrong package manager. A waiter reuses the build that finished first.
    'exec 9> "$cache/.lock"',
    "locked=0",
    'if command -v flock > /dev/null 2>&1; then flock -w "$lockwait" 9 || { echo "another payload bundle build held the lock for $lockwait s" >&2; exit 1; }; locked=1; fi',
    // Only the lock holder clears what a killed build left (its .build.* directory and worktree
    // record): while it holds the lock no other build can be running, whatever its age.
    'if [ "$locked" = 1 ]; then rm -rf "$cache"/.build.*; git -C "$root" worktree prune > /dev/null 2>&1 || true; fi',
    '[ ! -f "$cache/$sha/.complete" ] || exit 0',
    'w=$(mktemp -d "$cache/.build.XXXXXX")',
    // Remove the build first, then drop its worktree record: a kill mid-trap leaves at most a
    // record whose directory is gone, which the next build's prune clears.
    'trap \'rm -rf "$w"; git -C "$root" worktree prune >/dev/null 2>&1 || true\' EXIT',
    'git -C "$root" worktree add --detach --quiet "$w/src" "$sha"',
    'cd "$w/src"',
    // Install with exactly the pnpm the repo pins (packageManager), from Vite+'s managed store:
    // `vp install` silently falls back to whatever pnpm is on PATH when it cannot use its own.
    'pm=$(sed -n \'s/.*"packageManager": *"pnpm@\\([0-9][0-9.]*\\)[+"].*/\\1/p\' package.json | head -n 1)',
    '[ -n "$pm" ] || { echo "package.json pins no pnpm packageManager" >&2; exit 1; }',
    'pnpm_bin="${VP_HOME:-$HOME/.vite-plus}/package_manager/pnpm/$pm/pnpm/bin/pnpm"',
    // A newly pinned pnpm is fetched into this Vite+ home (vp resolves the repo's packageManager).
    '[ -x "$pnpm_bin" ] || vp --version > /dev/null 2>&1 || true',
    '[ -x "$pnpm_bin" ] || { echo "pnpm $pm is not in the Vite+ store at VP_HOME=$VP_HOME ($pnpm_bin)" >&2; exit 1; }',
    '[ "$("$pnpm_bin" --version 2>/dev/null)" = "$pm" ] || { echo "$pnpm_bin is not pnpm $pm" >&2; exit 1; }',
    'CI=1 VP_GIT_HOOKS=0 "$pnpm_bin" install --frozen-lockfile > "$w/install.log" 2>&1 || { tail -n 20 "$w/install.log" >&2; exit 1; }',
    'IFS=" " read -r -a outputs <<< "$1"; shift',
    'for p in "$@"; do',
    '  (cd "packages/$p" && vp pack > "$w/pack-$p.log" 2>&1) || { tail -n 20 "$w/pack-$p.log" >&2; exit 1; }',
    "done",
    // Every payload file is copied by its exact path; a missing one fails the build.
    'for f in "${outputs[@]}"; do mkdir -p "$w/out/$(dirname "$f")" && cp "$f" "$w/out/$f"; done',
    'touch "$w/out/.complete"',
    // Portable atomic directory publish (works on both BSD/macOS and GNU/Linux without GNU `mv -T`).
    'if [ ! -e "$cache/$sha" ]; then mv_err=$(mv -n "$w/out" "$cache/$sha" 2>&1) || true; rm -rf "$cache/$sha/out" 2>/dev/null || true; if [ ! -f "$cache/$sha/.complete" ]; then [ -n "$mv_err" ] && printf "%s\\n" "$mv_err" >&2; exit 1; fi; fi',
    '[ -f "$cache/$sha/.complete" ]',
    'ls -1t "$cache" | tail -n +"$((keep + 1))" | while IFS= read -r old; do rm -rf "${cache:?}/$old"; done',
  ].join("\n");
  const res = await run({
    command: "bash",
    args: [
      "-c",
      script,
      "--",
      input.marscodeRoot,
      input.sha,
      input.cacheDir,
      String(KEEP_BUILDS),
      String(LOCK_WAIT_S),
      PAYLOAD_BUNDLE_PATHS.join(" "),
      ...PAYLOAD_BUNDLE_PACKAGES,
    ],
    cwd: input.marscodeRoot,
    // The pnpm store lives on the data root, beside the build, so installs hard-link from it.
    env: buildToolchainEnv(process.env, { dataRoot: dataRootOf(input.cacheDir) }),
    replaceEnv: true,
    timeoutMs: BUILD_TIMEOUT_MS + LOCK_WAIT_S * 1000,
  });
  if (res.exitCode !== 0 || !NodeFS.existsSync(NodePath.join(dir, ".complete"))) {
    const tail = res.stderr.trim().split("\n").slice(-5).join(" | ");
    return {
      ok: false,
      dir,
      error: `bundle build for ${input.sha} failed: ${tail || `exit ${res.exitCode}`}`,
    };
  }
  const missing = missingPayloadBundles(dir);
  if (missing.length > 0) {
    return { ok: false, dir, error: `bundle build for ${input.sha} lacks ${missing.join(", ")}` };
  }
  return { ok: true, dir };
}

/** Reads the stamped commit SHA inside `REMOTE_PAYLOAD_DIR` on `host`, or `null` if absent. */
export async function readRemotePayloadSha(
  host: CiHostEntry,
  deps?: HostExecDeps,
): Promise<string | null> {
  const res = await execOnHost(
    host,
    `cat "${REMOTE_PAYLOAD_DIR}/${REMOTE_PAYLOAD_SHA_FILE}" 2>/dev/null || true`,
    deps,
    { timeoutMs: 15_000 },
  ).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  const sha = res.stdout.trim();
  return PAYLOAD_SHA_RE.test(sha) ? sha : null;
}

/**
 * Reads the post-reconciliation commit SHA stamped inside `REMOTE_PAYLOAD_DIR` on `host`,
 * returning `null` if absent or if the unpacked payload SHA no longer matches it.
 */
export async function readRemoteReconciledSha(
  host: CiHostEntry,
  deps?: HostExecDeps,
): Promise<string | null> {
  const script = [
    `d="${REMOTE_PAYLOAD_DIR}"`,
    `read_pair() { r=$(cat "$d/${REMOTE_RECONCILED_SHA_FILE}" 2>/dev/null || true); p=$(cat "$d/${REMOTE_PAYLOAD_SHA_FILE}" 2>/dev/null || true); if [ -n "$r" ] && [ "$r" = "$p" ]; then printf '%s\\n' "$r"; fi; }`,
    'if [ -d "$d" ] && command -v flock >/dev/null 2>&1; then (flock -s -w 15 9 && read_pair) 9>"$d.lock"; else read_pair; fi',
  ].join("; ");
  const res = await execOnHost(host, script, deps, { timeoutMs: 15_000 }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  const sha = res.stdout.trim();
  return PAYLOAD_SHA_RE.test(sha) ? sha : null;
}

/**
 * Atomically stamps `REMOTE_RECONCILED_SHA_FILE` inside `REMOTE_PAYLOAD_DIR` under the same
 * `"$d.lock"` used by `syncCiHostPayload`, refusing to stamp if the unpacked payload SHA changed.
 */
export async function writeRemoteReconciledSha(
  host: CiHostEntry,
  sha: string,
  deps?: HostExecDeps,
): Promise<boolean> {
  if (!PAYLOAD_SHA_RE.test(sha)) return false;
  const script = [
    `d="${REMOTE_PAYLOAD_DIR}"`,
    `stamp() { [ -d "$d" ] || return 1; cur=$(cat "$d/${REMOTE_PAYLOAD_SHA_FILE}" 2>/dev/null || true); [ "$cur" = '${sha}' ] || return 1; tmp="$d/${REMOTE_RECONCILED_SHA_FILE}.tmp.$$"; printf '%s\\n' '${sha}' > "$tmp" && mv "$tmp" "$d/${REMOTE_RECONCILED_SHA_FILE}"; }`,
    'if command -v flock >/dev/null 2>&1; then (flock -w 120 9 && stamp) 9>"$d.lock"; else stamp; fi',
  ].join("; ");
  const res = await execOnHost(host, script, deps, { timeoutMs: 15_000 }).catch(() => null);
  return Boolean(res && res.exitCode === 0);
}

/**
 * Clears `REMOTE_RECONCILED_SHA_FILE` under `"$d.lock"` before refreshing MarsCode tools in-place
 * on an already-unpacked payload directory.
 */
export async function clearRemoteReconciledSha(
  host: CiHostEntry,
  deps?: HostExecDeps,
): Promise<boolean> {
  const script = [
    `d="${REMOTE_PAYLOAD_DIR}"`,
    `clear_stamp() { rm -f "$d/${REMOTE_RECONCILED_SHA_FILE}"; }`,
    'if [ -d "$d" ] && command -v flock >/dev/null 2>&1; then (flock -w 120 9 && clear_stamp) 9>"$d.lock"; else clear_stamp; fi',
  ].join("; ");
  const res = await execOnHost(host, script, deps, { timeoutMs: 15_000 }).catch(() => null);
  return Boolean(res && res.exitCode === 0);
}

/** Resolves the target MarsCode commit SHA (`sourceRef`, or `origin/main` falling back to `HEAD`). */
export async function resolveTargetPayloadSha(
  marscodeRoot: string,
  sourceRef: string | undefined,
  deps?: HostExecDeps,
): Promise<string | null> {
  const runLocal = deps?.runLocal ?? nodeProcessRunner;
  const refs = sourceRef ? [sourceRef] : ["refs/remotes/origin/main", "HEAD"];
  for (const ref of refs) {
    const rev = await runLocal({
      command: "git",
      args: ["-C", marscodeRoot, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
      cwd: marscodeRoot,
    });
    const sha = rev.exitCode === 0 ? rev.stdout.trim() : "";
    if (PAYLOAD_SHA_RE.test(sha)) return sha;
  }
  return null;
}
