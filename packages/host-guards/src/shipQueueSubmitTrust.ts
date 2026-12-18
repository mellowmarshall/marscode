// oxlint-disable effecttsgo/node-builtin-import -- Verifies installed `ship-queue submit` and direct `ship-queue deploy` subcommand peers.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import {
  CHECKOUT_DETACH_FLAGS,
  hasDisallowedSlotOrDeployEnv,
  hasOnlySafeHookDisableConfigs,
  hasSymlinkBeforeRoot,
  hasSymlinkSegment,
  isDirectLeafSymlink,
  isSafeSegment,
  overlapsPrimary,
  parseSinglePositionalWithFlags,
  resolveWithExistingAncestor,
  WORKTREE_PRUNE_FLAGS,
  type HookOverrideContext,
} from "./ciSlotGitOps.ts";
import type { HostGuardsConfig } from "./hostConfig.ts";
import {
  defaultProcFs,
  listAncestorsWithComm,
  readProcArgv,
  readProcEnvVar,
  type ProcFsReader,
} from "./procFs.ts";
import type { RepoInfo } from "./repoScope.ts";
import { isVerifiedGitShimProcess } from "./t3ServerGitOps.ts";
import { findUnsafeWorkerEnvKey, isUntrustedPath } from "./t3ServerTrust.ts";

const SHA40_RE = /^[0-9a-f]{40}$/i;
const FETCH_FLAGS = new Set(["-q", "--quiet"]);
const DEPLOY_STEP_ENV_KEYS = [
  "SHIP_QUEUE_JOB",
  "SHIP_QUEUE_DEPLOY_TREE",
  "SHIP_QUEUE_DEPLOY_ENV",
  "SHIP_QUEUE_DEPLOY_SHA",
] as const;

export interface InstalledShipQueue {
  /** Canonical node binary the installer pinned in the wrapper. */
  readonly nodeBin: string;
  /** Canonical entry script the wrapper runs. */
  readonly script: string;
}

function unquoteShell(word: string): string | null {
  const m = /^'((?:[^']|'\\'')*)'$/.exec(word);
  return m ? m[1]!.replace(/'\\''/g, "'") : null;
}

/** Where `marscode-sync` writes the `ship-queue` wrapper (`<prefix>/bin`, default prefix `~/.local`). */
function wrapperCandidates(procFs: ProcFsReader): ReadonlyArray<string> {
  const home = procFs.canonicalHome();
  return [
    ...(home ? [NodePath.join(home, ".local", "bin", "ship-queue")] : []),
    "/usr/local/bin/ship-queue",
  ];
}

/**
 * Reads the installed wrapper exactly as `atomicInstallNodeCli` writes it: a pinned
 * `node_bin='<abs>'` and `exec "$node_bin" '<abs script>' "$@"`. Any other shape is untrusted,
 * including the wrapper's `command -v node` fallback.
 */
export function readInstalledShipQueue(procFs: ProcFsReader): InstalledShipQueue | null {
  for (const wrapper of wrapperCandidates(procFs)) {
    const st = procFs.lstat(wrapper);
    if (!st || !st.isFile || st.uid !== procFs.currentUid() || (st.mode & 0o022) !== 0) continue;
    const text = procFs.readText(wrapper);
    if (!text) continue;
    const nodeLine = /^node_bin=('.*')$/m.exec(text)?.[1];
    const execLine = /^exec "\$node_bin" ('.*') "\$@"$/m.exec(text)?.[1];
    const nodeBin = nodeLine ? unquoteShell(nodeLine) : null;
    const script = execLine ? unquoteShell(execLine) : null;
    if (!nodeBin || !script || !NodePath.isAbsolute(nodeBin) || !NodePath.isAbsolute(script)) {
      continue;
    }
    const realNode = procFs.realpath(nodeBin);
    const realScript = procFs.realpath(script);
    if (!realNode || !realScript || isUntrustedPath(realNode) || isUntrustedPath(realScript)) {
      continue;
    }
    return { nodeBin: realNode, script: realScript };
  }
  return null;
}

function sha256Of(path: string, procFs: ProcFsReader): string | null {
  const text = procFs.readText(path);
  return text === null ? null : NodeCrypto.createHash("sha256").update(text).digest("hex");
}

/** The installer stages the same bundle as the queue's current version; both must hash alike. */
function matchesStagedVersion(script: string, queueRoot: string, procFs: ProcFsReader): boolean {
  const pointer = procFs.readText(NodePath.join(queueRoot, "versions", "current.json"));
  if (!pointer) return false;
  let entryPath = "";
  try {
    const parsed = JSON.parse(pointer) as { entryPath?: unknown };
    entryPath = typeof parsed.entryPath === "string" ? parsed.entryPath : "";
  } catch {
    return false;
  }
  const versionsDir = `${procFs.realpath(NodePath.join(queueRoot, "versions"))}/`;
  const entry = procFs.realpath(entryPath);
  if (!entry || versionsDir === "/" || !entry.startsWith(versionsDir)) return false;
  const want = sha256Of(entry, procFs);
  return want !== null && sha256Of(script, procFs) === want;
}

/**
 * What follows `submit` once its options are read as the queue's own parser reads them:
 * leading `--review FILE`, `--review-thread ID`, `--commit MSG`, `--add PATH` (or their `=`
 * forms), `--no-start`, `--skip-preflight`, and `--`, plus trailing `--no-start` /
 * `--skip-preflight` (when `--` was not used). Any other option is not a submit the queue runs.
 */
function submitPositionals(args: ReadonlyArray<string>): ReadonlyArray<string> | null {
  const rest: string[] = [];
  let positionalOnly = false;
  let sawCommit = false;
  let sawAdd = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (positionalOnly) {
      rest.push(arg);
      continue;
    }
    if (arg === "--no-start" || arg === "--skip-preflight") {
      continue;
    }
    if (rest.length > 0) {
      if (rest.length >= 4 && arg.startsWith("-")) return null;
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "--review" || arg === "--review-thread" || arg === "--commit" || arg === "--add") {
      const next = args[i + 1];
      if (!next) return null;
      if (arg === "--commit") {
        if (!next.trim()) return null;
        sawCommit = true;
      } else if (arg === "--add") {
        sawAdd = true;
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--review=") || arg.startsWith("--review-thread=")) {
      if (arg.endsWith("=")) return null;
      continue;
    }
    if (arg.startsWith("--commit=")) {
      if (!arg.slice("--commit=".length).trim()) return null;
      sawCommit = true;
      continue;
    }
    if (arg.startsWith("--add=")) {
      if (!arg.slice("--add=".length)) return null;
      sawAdd = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return null;
    }
    rest.push(arg);
  }
  if (sawAdd && !sawCommit) return null;
  return rest;
}

export type ShipQueueSubmitTrustResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function checkTrustedShipQueueSubmit(
  pid: number,
  input: { readonly queueRoot: string; readonly worktree: string; readonly branch: string },
  procFs: ProcFsReader = defaultProcFs,
): ShipQueueSubmitTrustResult {
  const procSt = procFs.stat(`/proc/${pid}`);
  if (!procSt || procSt.uid !== procFs.currentUid()) {
    return { ok: false, reason: "process unreadable or uid mismatch" };
  }
  const unsafeEnvKey = findUnsafeWorkerEnvKey(pid, procFs);
  if (unsafeEnvKey !== null) {
    return { ok: false, reason: `unsafe env: ${unsafeEnvKey}` };
  }
  const rawExe = procFs.readLink(`/proc/${pid}/exe`);
  if (!rawExe || rawExe.endsWith(" (deleted)") || isUntrustedPath(rawExe)) {
    return { ok: false, reason: "untrusted executable" };
  }
  const installed = readInstalledShipQueue(procFs);
  if (!installed || procFs.realpath(rawExe) !== installed.nodeBin) {
    return { ok: false, reason: "executable does not match installed ship-queue" };
  }
  const argv = readProcArgv(pid, procFs);
  if (!argv[1] || procFs.realpath(argv[1]) !== installed.script) {
    return { ok: false, reason: "script does not match installed ship-queue" };
  }
  if (!matchesStagedVersion(installed.script, input.queueRoot, procFs)) {
    return { ok: false, reason: "installed ship-queue does not match staged version" };
  }
  if (argv[2] !== "submit") {
    return { ok: false, reason: "subcommand is not submit" };
  }
  const positionals = submitPositionals(argv.slice(3));
  if (!positionals) {
    return { ok: false, reason: "invalid submit arguments" };
  }
  const [worktreeArg, branchArg] = positionals;
  if (!worktreeArg || branchArg !== input.branch) {
    return { ok: false, reason: "branch argument mismatch" };
  }
  const procCwd = procFs.readLink(`/proc/${pid}/cwd`);
  if (!procCwd) {
    return { ok: false, reason: "cwd unreadable" };
  }
  if (procFs.realpath(NodePath.resolve(procCwd, worktreeArg)) !== input.worktree) {
    return { ok: false, reason: "worktree argument mismatch" };
  }
  return { ok: true };
}

function isInstalledShipQueueSubcommand(
  pid: number,
  queueRoots: ReadonlyArray<string>,
  subcommand: string,
  procFs: ProcFsReader = defaultProcFs,
): boolean {
  const procSt = procFs.stat(`/proc/${pid}`);
  if (!procSt || procSt.uid !== procFs.currentUid()) return false;
  if (findUnsafeWorkerEnvKey(pid, procFs) !== null) return false;
  const rawExe = procFs.readLink(`/proc/${pid}/exe`);
  if (!rawExe || rawExe.endsWith(" (deleted)") || isUntrustedPath(rawExe)) return false;
  const installed = readInstalledShipQueue(procFs);
  if (!installed || procFs.realpath(rawExe) !== installed.nodeBin) return false;
  const argv = readProcArgv(pid, procFs);
  if (!argv[1] || procFs.realpath(argv[1]) !== installed.script) return false;
  if (argv[2] !== subcommand) return false;
  return queueRoots.some((root) => root && matchesStagedVersion(installed.script, root, procFs));
}

export function isTrustedShipQueueSubmit(
  pid: number,
  input: { readonly queueRoot: string; readonly worktree: string; readonly branch: string },
  procFs: ProcFsReader = defaultProcFs,
): boolean {
  return checkTrustedShipQueueSubmit(pid, input, procFs).ok;
}

function candidateQueueRoots(
  config: HostGuardsConfig,
  procFs: ProcFsReader,
): { readonly declared: ReadonlyArray<string>; readonly resolved: ReadonlyArray<string> } {
  const declared = [config.queueRoot];
  const canonHome = procFs.canonicalHome();
  if (canonHome) declared.push(NodePath.join(canonHome, ".local", "share", "ship-queue"));
  const resolved = new Set<string>();
  for (const r of declared) {
    const real = resolveWithExistingAncestor(r, "/");
    if (real && real !== "/") resolved.add(real);
  }
  return { declared, resolved: [...resolved] };
}

function isValidDeployTreePath(
  rawPath: string,
  cwd: string,
  repo: RepoInfo,
  declaredQueueRoots: ReadonlyArray<string>,
  queueRoots: ReadonlyArray<string>,
): boolean {
  if (!repo.slug || repo.slug === "?") return false;
  if (isDirectLeafSymlink(rawPath, cwd)) return false;
  if (hasSymlinkBeforeRoot(rawPath, cwd, declaredQueueRoots, queueRoots)) return false;
  const resolved = resolveWithExistingAncestor(rawPath, cwd);
  if (!resolved || overlapsPrimary(resolved, repo)) return false;

  const slugLower = repo.slug.toLowerCase();
  for (const qRoot of queueRoots) {
    if (!resolved.startsWith(`${qRoot}/`)) continue;
    const segs = resolved.slice(qRoot.length + 1).split("/");
    if (segs[0] !== "repos" || segs.at(-1) !== "deploy-tree") continue;
    if (segs.length !== 3 && segs.length !== 4) continue;
    const middle = segs.slice(1, -1);
    if (!middle.every(isSafeSegment)) continue;
    if (middle.length === 2 && `${middle[0]}/${middle[1]}`.toLowerCase() !== slugLower) continue;
    if (middle.length === 1 && middle[0]!.toLowerCase() !== slugLower.split("/")[1]) continue;
    if (hasSymlinkSegment(qRoot, segs)) return false;
    return true;
  }
  return false;
}

function hasDeployStepEnv(
  runEnv: NodeJS.ProcessEnv,
  pids: ReadonlyArray<number>,
  procFs: ProcFsReader,
): boolean {
  for (const key of DEPLOY_STEP_ENV_KEYS) {
    if (runEnv[key]?.trim()) return true;
    for (const pid of pids) {
      if (readProcEnvVar(pid, key, procFs)) return true;
    }
  }
  return false;
}

function isAllowedDeployCommandShape(
  input: HookOverrideContext,
  declaredQueueRoots: ReadonlyArray<string>,
  queueRoots: ReadonlyArray<string>,
): boolean {
  const { name, sub, cwd, requestedHooks, isPrimary, repo } = input;
  if (requestedHooks !== "/dev/null") return false;

  if (name === "fetch") {
    const parsed = parseSinglePositionalWithFlags(sub.slice(1), FETCH_FLAGS, undefined, false);
    return parsed !== null && parsed.positional === "origin";
  }

  if (name === "worktree" && sub[1] === "prune") {
    return sub.slice(2).every((a) => WORKTREE_PRUNE_FLAGS.has(a));
  }

  if (name === "worktree" && sub[1] === "add") {
    let sawDetach = false;
    let afterEoo = false;
    const positionals: string[] = [];
    for (const a of sub.slice(2)) {
      if (afterEoo) {
        positionals.push(a);
        continue;
      }
      if (a === "--") {
        afterEoo = true;
        continue;
      }
      if (a.startsWith("-")) {
        if (!CHECKOUT_DETACH_FLAGS.has(a)) return false;
        if (a === "-d" || a === "--detach") sawDetach = true;
      } else {
        positionals.push(a);
      }
    }
    if (!sawDetach || positionals.length !== 2) return false;
    return (
      SHA40_RE.test(positionals[1]!) &&
      isValidDeployTreePath(positionals[0]!, cwd, repo, declaredQueueRoots, queueRoots)
    );
  }

  if (name === "checkout") {
    if (isPrimary || !isValidDeployTreePath(repo.top, cwd, repo, declaredQueueRoots, queueRoots)) {
      return false;
    }
    const parsed = parseSinglePositionalWithFlags(
      sub.slice(1),
      CHECKOUT_DETACH_FLAGS,
      undefined,
      false,
    );
    const sawDetach = sub.slice(1).some((a) => a === "-d" || a === "--detach");
    return sawDetach && parsed !== null && SHA40_RE.test(parsed.positional);
  }

  if (name === "clean") {
    if (isPrimary || !isValidDeployTreePath(repo.top, cwd, repo, declaredQueueRoots, queueRoots)) {
      return false;
    }
    const args = sub.slice(1);
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === "--force" || a === "--quiet" || /^-[fdxq]+$/.test(a)) continue;
      if (a === "-e" && args[i + 1] === "node_modules") {
        i += 1;
        continue;
      }
      if (a === "-e=node_modules" || a === "--exclude=node_modules") continue;
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Allows an installed, staged `ship-queue deploy` process directly (0 hops or 1 verified git-shim
 * hop, never child `ship_deploy` scripts) to prepare `<queueRoot>/repos/<repo>/deploy-tree`.
 */
export function isDirectShipQueueDeployHookOverrideAllowed(input: HookOverrideContext): boolean {
  const procFs = input.procFs ?? defaultProcFs;
  if (!procFs.hasProc()) return false;
  if (!hasOnlySafeHookDisableConfigs(input.configs)) return false;
  const selfPid = procFs.selfPid();
  if (hasDisallowedSlotOrDeployEnv(input.runEnv, selfPid, procFs)) return false;
  if (hasDeployStepEnv(input.runEnv, [selfPid], procFs)) return false;

  const { declared: declaredRoots, resolved: queueRoots } = candidateQueueRoots(
    input.config,
    procFs,
  );
  if (queueRoots.length === 0 || !isAllowedDeployCommandShape(input, declaredRoots, queueRoots)) {
    return false;
  }

  const ancestors = listAncestorsWithComm(undefined, procFs);
  if (
    ancestors.length >= 1 &&
    isInstalledShipQueueSubcommand(ancestors[0]!.pid, queueRoots, "deploy", procFs)
  ) {
    return true;
  }
  if (
    ancestors.length >= 2 &&
    !hasDeployStepEnv(input.runEnv, [ancestors[0]!.pid], procFs) &&
    isVerifiedGitShimProcess(ancestors[0]!.pid, input.config, procFs) &&
    isInstalledShipQueueSubcommand(ancestors[1]!.pid, queueRoots, "deploy", procFs)
  ) {
    return true;
  }
  return false;
}
