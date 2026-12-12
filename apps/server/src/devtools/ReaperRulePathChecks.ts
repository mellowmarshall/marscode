// oxlint-disable effecttsgo/node-builtin-import -- Git-repository and /data checks for cleanup rule paths, on canonical paths, at save and sweep time.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as ProcessRunner from "../processRunner.ts";

const BUILD_OUTPUT_NAMES = new Set([
  "target",
  "cargo-target",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  ".lake",
  "out",
  "coverage",
  "__pycache__",
  ".venv",
]);
const CARGO_TARGET_RE = /^(?:cargo-target|[a-z0-9._-]+-target|target-[a-z0-9._-]+)$/i;
const CARGO_TARGET_SUBDIRS = new Set([
  "debug",
  "release",
  "deps",
  "build",
  "incremental",
  "doc",
  "tmp",
  "examples",
  "flycheck0",
]);
const RUST_TARGET_TRIPLE_RE = /^[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?$/;
const TMP_NAMES = new Set(["tmp", "temp", ".tmp"]);
const CACHE_DIR_NAMES = new Set([
  "cache",
  "caches",
  ".cache",
  "gocache",
  ".gocache",
  "_cacache",
  "cacache",
]);
const NAMED_CACHE_RE = /^[a-z0-9._-]+[-_]caches?$/i;

function isCargoTargetDirName(name: string): boolean {
  return name === "target" || CARGO_TARGET_RE.test(name);
}

function isAllowedCargoTargetSubpath(tail: ReadonlyArray<string>): boolean {
  if (tail.length === 0) return true;
  let index = 0;
  if (RUST_TARGET_TRIPLE_RE.test(tail[0]!) && !CARGO_TARGET_SUBDIRS.has(tail[0]!)) {
    index = 1;
    if (tail.length < 2) return false;
  }
  return tail.slice(index).every((segment) => CARGO_TARGET_SUBDIRS.has(segment));
}

function isBuildOutputName(name: string): boolean {
  return BUILD_OUTPUT_NAMES.has(name) || isCargoTargetDirName(name);
}

export function isCacheDirName(name: string): boolean {
  return CACHE_DIR_NAMES.has(name.toLowerCase()) || NAMED_CACHE_RE.test(name);
}

export function isTmpOrCacheName(name: string): boolean {
  return TMP_NAMES.has(name.toLowerCase()) || isCacheDirName(name);
}

function hasCargoManifestNear(checkout: string, targetDir: string): boolean {
  return (
    exists(NodePath.join(checkout, "Cargo.toml")) ||
    exists(NodePath.join(NodePath.dirname(targetDir), "Cargo.toml"))
  );
}

function isAllowedCheckoutBuildPath(checkout: string, relSegments: ReadonlyArray<string>): boolean {
  if (relSegments.length === 0) return false;
  const last = relSegments[relSegments.length - 1]!;
  if (BUILD_OUTPUT_NAMES.has(last)) return true;
  for (let i = 0; i < relSegments.length; i += 1) {
    const segment = relSegments[i]!;
    if (!isCargoTargetDirName(segment)) continue;
    const tail = relSegments.slice(i + 1);
    if (!isAllowedCargoTargetSubpath(tail)) continue;
    if (segment === "target" || segment === "cargo-target") return true;
    const targetDir = NodePath.join(checkout, ...relSegments.slice(0, i + 1));
    if (hasCargoManifestNear(checkout, targetDir)) return true;
  }
  return false;
}

function isValidGitMarker(dotGitPath: string): boolean {
  try {
    const stat = NodeFS.lstatSync(dotGitPath);
    if (stat.isFile() || stat.isSymbolicLink()) return true;
    return stat.isDirectory() && exists(NodePath.join(dotGitPath, "HEAD"));
  } catch {
    return false;
  }
}

export function hasChildGitCheckout(dir: string): boolean {
  try {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (exists(NodePath.join(dir, entry.name, ".git"))) return true;
    }
  } catch {
    // Missing or unreadable directory has no inspected child checkouts.
  }
  return false;
}

// Read-only git, with no hooks, fsmonitor, or user and system config.
const HARDENED_GIT_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
].flatMap((setting) => ["-c", setting]);

const isDir = (target: string) => {
  try {
    return NodeFS.statSync(target).isDirectory();
  } catch {
    return false;
  }
};

const exists = (target: string) => {
  try {
    return NodeFS.existsSync(target);
  } catch {
    return false;
  }
};

/** Git's own data: a `*.git` directory (`.git`, `foo.git`, any case) or a bare repo or mirror. */
function isGitDataDir(dir: string): boolean {
  if (NodePath.basename(dir).toLowerCase().endsWith(".git")) return true;
  return (
    exists(NodePath.join(dir, "HEAD")) &&
    isDir(NodePath.join(dir, "objects")) &&
    isDir(NodePath.join(dir, "refs"))
  );
}

function ancestorsAndSelf(canonicalPath: string): string[] {
  const out: string[] = [];
  let cursor = canonicalPath;
  while (true) {
    out.push(cursor);
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) return out;
    cursor = parent;
  }
}

/** The nearest directory at or above `canonicalPath` that holds a `.git` entry. */
export function gitCheckoutAt(canonicalPath: string): string | null {
  return ancestorsAndSelf(canonicalPath).find((dir) => exists(NodePath.join(dir, ".git"))) ?? null;
}

/** Whether git tracks anything at or under a path in a checkout; null when git could not answer. */
export type GitTracksFiles = (checkout: string, canonicalPath: string) => Promise<boolean | null>;

const GIT_CHECK_TIMEOUT = "10 seconds";

/** `git ls-files` through the server's process runner, off the event loop and bounded in time. */
export const makeGitTracksFiles = Effect.fn("ReaperRulePathChecks.makeGitTracksFiles")(
  function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    const hostEnv = yield* HostProcess.Environment;
    // The runner extends the server's env; undefined clears each inherited variable, so no
    // GIT_DIR or GIT_CONFIG_* reaches git.
    const inherited = new Set([...Object.keys(hostEnv), ...Object.keys(process.env)]);
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries([...inherited].map((key) => [key, undefined])),
      PATH: hostEnv.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    };
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const tracksFiles: GitTracksFiles = (checkout, canonicalPath) =>
      runPromise(
        runner
          .run({
            command: "git",
            args: [...HARDENED_GIT_CONFIG, "-C", checkout, "ls-files", "-z", "--", canonicalPath],
            env,
            timeout: GIT_CHECK_TIMEOUT,
            maxOutputBytes: 4096,
            outputMode: "truncate",
          })
          .pipe(
            Effect.map((out) => (out.code === 0 && !out.timedOut ? out.stdout.length > 0 : null)),
            Effect.orElseSucceed(() => null),
          ),
      ).catch(() => null);
    return tracksFiles;
  },
);

/**
 * Refuses git data, bare repos, and anything inside a checkout except untracked build output.
 * Runs when a rule is saved and again before each sweep, since a parent can become a repo later.
 */
export async function gitRuleRefusal(
  canonicalPath: string,
  tracksFiles: GitTracksFiles,
  options?: { readonly allowUntrackedCheckoutRoot?: string },
): Promise<string | null> {
  const gitData = ancestorsAndSelf(canonicalPath).find(isGitDataDir);
  if (gitData !== undefined) {
    return `Refusing cleanup rule inside git repository data ${gitData}: ${canonicalPath}`;
  }
  const checkout = gitCheckoutAt(canonicalPath);
  if (checkout === null) return null;
  if (checkout === canonicalPath) {
    return `Refusing active git checkout/worktree root: ${canonicalPath}`;
  }
  const isAllowedHomeCache = options?.allowUntrackedCheckoutRoot === checkout;
  const relFromCheckout = NodePath.relative(checkout, canonicalPath)
    .split(NodePath.sep)
    .filter(Boolean);
  if (!isAllowedHomeCache && !isAllowedCheckoutBuildPath(checkout, relFromCheckout)) {
    return `Refusing cleanup rule inside git checkout ${checkout}; only build output (${[...BUILD_OUTPUT_NAMES].join(", ")}, *-target, target-*) may be targeted there: ${canonicalPath}`;
  }
  if (isAllowedHomeCache && !isValidGitMarker(NodePath.join(checkout, ".git"))) {
    return null;
  }
  const tracked = await tracksFiles(checkout, canonicalPath);
  if (tracked === null) {
    return `Refusing cleanup rule inside git checkout ${checkout}: could not check it for tracked files: ${canonicalPath}`;
  }
  return tracked
    ? `Refusing cleanup rule that contains tracked files of git checkout ${checkout}: ${canonicalPath}`
    : null;
}

export function dataProposalRefusal(
  canonicalPath: string,
  options?: { readonly canonicalHome?: string; readonly dataRoot?: string },
): string | null {
  const dataRoot = options?.dataRoot ?? "/data";
  const prefix = dataRoot === "/" ? "/" : `${dataRoot}/`;
  if (!canonicalPath.startsWith(prefix)) return null;
  const segments = canonicalPath.slice(prefix.length).split("/").filter(Boolean);
  if (segments.length === 0) {
    return `Refusing proposed rule under /data that is not build output, tmp, or cache: ${canonicalPath}`;
  }
  const last = segments[segments.length - 1]!;
  if (isBuildOutputName(last) || isTmpOrCacheName(last)) return null;
  const parent = segments.length >= 2 ? segments[segments.length - 2]! : "";
  if (last === "archive-v0" && (parent === "uv" || parent === "uv-cache")) return null;
  let ancestorStart = 0;
  if (segments[0] === "Dev" && segments.length >= 3) {
    const repoCandidate = segments[1]!;
    const mirrorsHomeRepo =
      options?.canonicalHome !== undefined &&
      exists(NodePath.join(options.canonicalHome, "Dev", repoCandidate));
    ancestorStart = mirrorsHomeRepo ? 2 : 1;
  }
  for (let i = ancestorStart; i < segments.length - 1; i += 1) {
    const segment = segments[i]!;
    if (isCacheDirName(segment)) return null;
    if (isCargoTargetDirName(segment) && isAllowedCargoTargetSubpath(segments.slice(i + 1))) {
      return null;
    }
  }
  return `Refusing proposed rule under /data that is not build output, tmp, or cache: ${canonicalPath}`;
}
