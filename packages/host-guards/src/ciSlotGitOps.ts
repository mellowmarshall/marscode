// oxlint-disable effecttsgo/node-builtin-import -- Strict hook-override allowlist for remote CI slot setup/teardown and scratch index plumbing.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  isTempPath,
  safeRealpath,
  TEST_TMP_PREFIXES,
  type HostGuardsConfig,
} from "./hostConfig.ts";
import {
  defaultProcFs,
  isUnsafeEnvEntry,
  listAncestorsWithComm,
  readProcCgroup,
  readProcStat,
  type ProcFsReader,
} from "./procFs.ts";
import { hasControllingTty, isSystemdUserService, resolveCallerIdentity } from "./procIdentity.ts";
import type { RepoInfo } from "./repoScope.ts";
import {
  hasDisallowedProcEnv,
  hasDisallowedRunEnv,
  isAgentOrTerminalCgroup,
} from "./t3ServerGitOps.ts";

const SAFE_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CI_REF_RE = /^refs\/ci\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const CI_BRANCH_RE = /^ship-queue-ci-([A-Za-z0-9._-]+)$/;
const SSH_BATCH_ROOT_COMMS = new Set(["sshd", "sshd-session"]);
const MULTIPLEXER_COMMS = new Set(["tmux", "screen", "zellij", "dtach"]);
const GIT_REPO_OVERRIDE_ENV_KEYS = new Set([
  "GIT_INDEX_FILE",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

const WORKTREE_ADD_BOOL_FLAGS = new Set([
  "-q",
  "--quiet",
  "-f",
  "--force",
  "-d",
  "--detach",
  "--no-checkout",
]);
const WORKTREE_REMOVE_FLAGS = new Set(["-f", "--force"]);
export const WORKTREE_PRUNE_FLAGS = new Set(["-v", "--verbose", "-n", "--dry-run"]);
export const CHECKOUT_DETACH_FLAGS = new Set(["-q", "--quiet", "-f", "--force", "-d", "--detach"]);
const RESET_HARD_FLAGS = new Set(["-q", "--quiet", "--hard", "--no-recurse-submodules"]);
const BRANCH_DELETE_FLAGS = new Set(["-D", "-q", "--quiet"]);

export interface HookOverrideContext {
  readonly name: string;
  readonly sub: ReadonlyArray<string>;
  readonly configs?: ReadonlyArray<string> | undefined;
  readonly cwd: string;
  readonly requestedHooks: string;
  readonly isPrimary: boolean;
  readonly repo: RepoInfo;
  readonly runEnv: NodeJS.ProcessEnv;
  readonly config: HostGuardsConfig;
  readonly procFs?: ProcFsReader | undefined;
}

type CiSlotTarget =
  | { readonly kind: "slot-0"; readonly key: string; readonly resolved: string }
  | {
      readonly kind: "ephemeral";
      readonly key: string;
      readonly jobId: string;
      readonly resolved: string;
    };

export function isSafeSegment(seg: string): boolean {
  return SAFE_SEG_RE.test(seg) && !seg.includes("..") && seg !== ".";
}

export function isDirectLeafSymlink(rawPath: string, cwd: string): boolean {
  if (!rawPath) return false;
  try {
    return NodeFS.lstatSync(NodePath.resolve(cwd, rawPath)).isSymbolicLink();
  } catch {
    return false;
  }
}

export function hasSymlinkBeforeRoot(
  rawPath: string,
  cwd: string,
  declaredRoots: ReadonlyArray<string>,
  resolvedRoots: ReadonlyArray<string>,
): boolean {
  const stopSet = new Set([
    "/",
    ...declaredRoots.map((r) => NodePath.resolve(r)),
    ...resolvedRoots,
  ]);
  let cur = NodePath.resolve(cwd, rawPath);
  for (let i = 0; i < 64; i += 1) {
    if (stopSet.has(cur)) return false;
    try {
      if (NodeFS.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      // Non-existent tail segments do not exist yet before worktree creation.
    }
    const parent = NodePath.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return true;
}

export function hasOnlySafeHookDisableConfigs(configs: ReadonlyArray<string> | undefined): boolean {
  for (const pair of configs ?? []) {
    const low = pair.toLowerCase();
    if (low !== "core.hookspath=/dev/null" && low !== "core.fsmonitor=") {
      return false;
    }
  }
  return true;
}

export function hasDisallowedSlotOrDeployEnv(
  runEnv: NodeJS.ProcessEnv,
  selfPid: number,
  procFs: ProcFsReader,
  options?: { readonly allowBashFuncEnv?: boolean | undefined },
): boolean {
  if (
    hasDisallowedRunEnv(runEnv, procFs, options) ||
    hasDisallowedProcEnv(selfPid, procFs, options)
  ) {
    return true;
  }
  for (const [key, val] of Object.entries(runEnv)) {
    if (val !== undefined && isUnsafeEnvEntry(`${key}=${val}`, GIT_REPO_OVERRIDE_ENV_KEYS)) {
      return true;
    }
  }
  const raw = procFs.readText(`/proc/${selfPid}/environ`);
  if (raw === null) return true;
  for (const entry of raw.split("\0")) {
    if (entry && isUnsafeEnvEntry(entry, GIT_REPO_OVERRIDE_ENV_KEYS)) return true;
  }
  return false;
}

export function resolveWithExistingAncestor(rawPath: string, cwd: string): string | null {
  if (!rawPath || rawPath.split(/[\\/]/).includes("..")) return null;
  let cur = NodePath.resolve(cwd, rawPath);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = NodeFS.realpathSync(cur);
      return tail.length > 0 ? NodePath.join(real, ...tail.toReversed()) : real;
    } catch {
      const parent = NodePath.dirname(cur);
      if (parent === cur) return null;
      tail.push(NodePath.basename(cur));
      cur = parent;
    }
  }
}

export function hasSymlinkSegment(baseDir: string, segments: ReadonlyArray<string>): boolean {
  let cur = baseDir;
  for (const seg of segments) {
    cur = NodePath.join(cur, seg);
    try {
      if (NodeFS.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      // Missing tail segments do not exist yet before worktree creation.
    }
  }
  return false;
}

export function overlapsPrimary(resolved: string, repo: RepoInfo): boolean {
  const realPrimary = safeRealpath(repo.primary);
  return (
    resolved === realPrimary ||
    realPrimary.startsWith(`${resolved}/`) ||
    resolved.startsWith(`${realPrimary}/`)
  );
}

/** Validates a scratch `GIT_INDEX_FILE` under `/tmp` outside any `.git` or repo directories, without symlink escapes. */
export function isSafeScratchGitIndexFile(rawPath: string | undefined, repo?: RepoInfo): boolean {
  if (!rawPath || rawPath.includes("\0") || !NodePath.isAbsolute(rawPath)) return false;
  if (isDirectLeafSymlink(rawPath, "/")) return false;
  const matchedPrefix = TEST_TMP_PREFIXES.find((prefix) => rawPath.startsWith(prefix));
  if (!matchedPrefix) return false;
  const tempRoot = safeRealpath(matchedPrefix.slice(0, -1));
  const relSegs = rawPath.slice(matchedPrefix.length).split("/").filter(Boolean);
  if (relSegs.length === 0 || hasSymlinkSegment(tempRoot, relSegs)) return false;
  const resolved = resolveWithExistingAncestor(rawPath, "/");
  if (!resolved || !isTempPath(resolved)) return false;
  if (resolved.split("/").includes(".git")) return false;
  if (repo) {
    for (const dir of [repo.primary, repo.top, repo.gitDir, repo.commonDir]) {
      const realDir = safeRealpath(dir);
      if (resolved === realDir || resolved.startsWith(`${realDir}/`)) return false;
    }
  }
  return true;
}

function parseSafeCiRef(refArg: string): { readonly jobId: string } | null {
  const m = CI_REF_RE.exec(refArg);
  if (!m?.[1] || !m[2]) return null;
  if (!isSafeSegment(m[1]) || !isSafeSegment(m[2])) return null;
  return { jobId: m[1] };
}

function isNonBaseNonHeadBranch(branch: string, repo: RepoInfo): boolean {
  return Boolean(
    branch &&
    !branch.startsWith("-") &&
    !repo.bases().includes(branch) &&
    branch !== repo.headBranch,
  );
}

export function parseCiSlotWorktreePath(
  rawPath: string,
  cwd: string,
  repo: RepoInfo,
  config: HostGuardsConfig,
): CiSlotTarget | null {
  if (!repo.slug || repo.slug === "?") return null;
  if (isDirectLeafSymlink(rawPath, cwd)) return null;
  const realDataRoot = resolveWithExistingAncestor(config.dataRoot, "/");
  const resolved = resolveWithExistingAncestor(rawPath, cwd);
  if (!realDataRoot || realDataRoot === "/" || !resolved) return null;
  if (!resolved.startsWith(`${realDataRoot}/`) || overlapsPrimary(resolved, repo)) return null;
  if (hasSymlinkBeforeRoot(rawPath, cwd, [config.dataRoot], [realDataRoot])) return null;

  const rel = resolved.slice(realDataRoot.length + 1);
  const segs = rel.split("/");
  if (segs.length !== 3) return null;
  const [kindDir, key, leaf] = segs as [string, string, string];
  if (!isSafeSegment(key)) return null;
  if (key.toLowerCase() !== repo.slug.toLowerCase().replace("/", "_")) return null;
  if (hasSymlinkSegment(realDataRoot, segs)) return null;

  if (kindDir === "ci-slots" && leaf === "slot-0") {
    return { kind: "slot-0", key, resolved };
  }
  if (kindDir === "ci" && isSafeSegment(leaf)) {
    return { kind: "ephemeral", key, jobId: leaf, resolved };
  }
  return null;
}

export function isCleanNonAgentBatchCaller(
  runEnv: NodeJS.ProcessEnv,
  procFs: ProcFsReader,
  options?: { readonly allowBashFuncEnv?: boolean | undefined },
): boolean {
  if (!procFs.hasProc()) return false;
  if (runEnv.TERM_PROGRAM === "t3code") return false;
  if (hasControllingTty(procFs)) return false;
  const selfPid = procFs.selfPid();
  if (hasDisallowedSlotOrDeployEnv(runEnv, selfPid, procFs, options)) return false;
  const selfCg = readProcCgroup(selfPid, procFs) || readProcCgroup("self", procFs);
  if (isAgentOrTerminalCgroup(selfCg) || isSystemdUserService(selfPid, procFs)) return false;

  let sawRootSshd = false;
  for (const { pid, comm } of listAncestorsWithComm(selfPid, procFs)) {
    const low = comm.toLowerCase();
    if (MULTIPLEXER_COMMS.has(low)) return false;
    if (readProcStat(pid, procFs).ttyNr !== 0) return false;
    if (SSH_BATCH_ROOT_COMMS.has(low)) {
      const st = procFs.stat(`/proc/${pid}`);
      if (st && st.uid === 0) {
        sawRootSshd = true;
        break;
      }
    }
  }
  if (!sawRootSshd) return false;

  const identity = resolveCallerIdentity({ env: runEnv, procFs, testMode: false });
  return !identity.isAgent && !identity.isT3Terminal;
}

export function parseSinglePositionalWithFlags(
  args: ReadonlyArray<string>,
  allowedFlags: ReadonlySet<string>,
  requiredFlag?: string,
  allowEndOfOptions = true,
): { readonly positional: string } | null {
  let sawRequired = requiredFlag === undefined;
  let afterEoo = false;
  const positionals: string[] = [];
  for (const a of args) {
    if (afterEoo) {
      positionals.push(a);
      continue;
    }
    if (allowEndOfOptions && a === "--") {
      afterEoo = true;
      continue;
    }
    if (a.startsWith("-")) {
      if (!allowedFlags.has(a)) return null;
      if (a === requiredFlag) sawRequired = true;
      continue;
    }
    positionals.push(a);
  }
  if (!sawRequired || positionals.length !== 1) return null;
  return { positional: positionals[0]! };
}

function isCiSlotWorktreeAddArgs(
  args: ReadonlyArray<string>,
  cwd: string,
  repo: RepoInfo,
  config: HostGuardsConfig,
): boolean {
  let sawDetach = false;
  let sawNoCheckout = false;
  let branchArg: string | null = null;
  let afterEoo = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (afterEoo) {
      positionals.push(a);
      continue;
    }
    if (a === "--") {
      afterEoo = true;
      continue;
    }
    if (a === "-B") {
      if (branchArg !== null || i + 1 >= args.length) return false;
      branchArg = args[i + 1]!;
      i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      if (!WORKTREE_ADD_BOOL_FLAGS.has(a)) return false;
      if (a === "-d" || a === "--detach") sawDetach = true;
      if (a === "--no-checkout") sawNoCheckout = true;
      continue;
    }
    positionals.push(a);
  }

  if (!sawNoCheckout || positionals.length !== 2) return false;
  const [wtArg, refArg] = positionals as [string, string];
  const ref = parseSafeCiRef(refArg);
  if (!ref) return false;
  const target = parseCiSlotWorktreePath(wtArg, cwd, repo, config);
  if (!target) return false;

  if (target.kind === "slot-0") {
    return sawDetach && branchArg === null;
  }
  if (sawDetach || branchArg === null) return false;
  const bm = CI_BRANCH_RE.exec(branchArg);
  if (!bm?.[1] || !isNonBaseNonHeadBranch(branchArg, repo)) return false;
  return target.jobId === bm[1] && target.jobId === ref.jobId;
}

function isCiSlotResetArgs(args: ReadonlyArray<string>): boolean {
  let sawHard = false;
  const positionals: string[] = [];
  for (const a of args) {
    if (a.startsWith("-")) {
      if (!RESET_HARD_FLAGS.has(a)) return false;
      if (a === "--hard") sawHard = true;
      continue;
    }
    positionals.push(a);
  }
  if (!sawHard || positionals.length > 1) return false;
  return positionals.length === 0 || parseSafeCiRef(positionals[0]!) !== null;
}

function isCiSlotCleanArgs(args: ReadonlyArray<string>): boolean {
  for (const a of args) {
    if (a === "--force" || a === "--quiet") continue;
    if (/^-[fdxq]+$/.test(a)) continue;
    return false;
  }
  return true;
}

function isAllowedCiSlotCommandShape(input: HookOverrideContext): boolean {
  const { name, sub, cwd, requestedHooks, isPrimary, repo, config } = input;
  if (requestedHooks !== "/dev/null") return false;

  if (name === "worktree") {
    const action = sub[1];
    if (action === "add") return isCiSlotWorktreeAddArgs(sub.slice(2), cwd, repo, config);
    if (action === "remove") {
      const parsed = parseSinglePositionalWithFlags(sub.slice(2), WORKTREE_REMOVE_FLAGS);
      return (
        parsed !== null && parseCiSlotWorktreePath(parsed.positional, cwd, repo, config) !== null
      );
    }
    if (action === "prune") return sub.slice(2).every((a) => WORKTREE_PRUNE_FLAGS.has(a));
    return false;
  }

  if (name === "checkout") {
    if (isPrimary || parseCiSlotWorktreePath(repo.top, cwd, repo, config) === null) return false;
    let sawDetach = false;
    const positionals: string[] = [];
    for (const a of sub.slice(1)) {
      if (a.startsWith("-")) {
        if (!CHECKOUT_DETACH_FLAGS.has(a)) return false;
        if (a === "-d" || a === "--detach") sawDetach = true;
      } else {
        positionals.push(a);
      }
    }
    return sawDetach && positionals.length === 1 && parseSafeCiRef(positionals[0]!) !== null;
  }

  if (name === "reset") {
    if (isPrimary || parseCiSlotWorktreePath(repo.top, cwd, repo, config) === null) return false;
    return isCiSlotResetArgs(sub.slice(1));
  }

  if (name === "clean") {
    if (isPrimary || parseCiSlotWorktreePath(repo.top, cwd, repo, config) === null) return false;
    return isCiSlotCleanArgs(sub.slice(1));
  }

  if (name === "update-ref") {
    return sub.length === 3 && sub[1] === "-d" && parseSafeCiRef(sub[2] ?? "") !== null;
  }

  if (name === "branch") {
    const parsed = parseSinglePositionalWithFlags(sub.slice(1), BRANCH_DELETE_FLAGS, "-D");
    if (!parsed) return false;
    return CI_BRANCH_RE.test(parsed.positional) && isNonBaseNonHeadBranch(parsed.positional, repo);
  }

  return false;
}

/**
 * Allows clean, non-agent batch callers (e.g., remote CI slot setup over SSH) to run hook-disabled
 * plumbing strictly scoped to `<dataRoot>/ci-slots/<key>/slot-0` or `<dataRoot>/ci/<key>/<jobId>`
 * and `refs/ci/<jobId>/*`. Never allows `commit`, `push`, `rebase`, `merge`, `config`, or agent sessions.
 */
export function isCiSlotHookOverrideAllowed(input: HookOverrideContext): boolean {
  if (!hasOnlySafeHookDisableConfigs(input.configs)) return false;
  if (!isAllowedCiSlotCommandShape(input)) return false;
  return isCleanNonAgentBatchCaller(input.runEnv, input.procFs ?? defaultProcFs);
}
