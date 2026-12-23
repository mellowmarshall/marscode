// oxlint-disable effecttsgo/node-builtin-import -- Verified direct T3 server caller checks for non-commit, non-push Git plumbing and worktree branch setup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { resolveGuardSocketPath } from "@t3tools/guard-protocol/client";
import { AGENT_THREAD_ENV } from "@t3tools/shared/procIdentity";

import { safeRealpath, type HostGuardsConfig } from "./hostConfig.ts";
import {
  defaultProcFs,
  listAncestorsWithComm,
  readProcArgv,
  readProcCgroup,
  readProcEnvVar,
  readProcStat,
  type ProcFsReader,
  type ProcStatMeta,
} from "./procFs.ts";
import { hasControllingTty, isAgentCgroup, resolveCallerIdentity } from "./procIdentity.ts";
import type { RepoInfo } from "./repoScope.ts";
import { isSafeLdLibraryPath, isUntrustedPath, resolveT3ServerPid } from "./t3ServerTrust.ts";

const T3_TERM_PROGRAM = "t3code";
const GIT_SHIM_MARKER = "# MarsCode host `git` shim.";
const PROXY_PROCESS_MARKER = "NodeChildProcessSpawner.layerProxyProcess";
const PROXY_DOC_MARKER = "NodeChildProcessProxy";
const T3_QUARANTINE_OBJDIR_RE = /^tmp_objdir-t3code-[A-Za-z0-9._-]+$/;
const T3_SCOPED_CHILD_CGROUP_RE = /\/t3code-/;

const TRUSTED_BASH_PATHS = new Set([
  "/usr/bin/bash",
  "/bin/bash",
  "/usr/local/bin/bash",
  "/usr/libexec/cerno-real/bash",
]);

const T3_SERVER_NO_HOOK_PLUMBING_SUBS = new Set([
  "add",
  "clone",
  "commit-tree",
  "fetch",
  "sparse-checkout",
  "update-index",
  "worktree",
  "write-tree",
]);

const CHECKOUT_PATHSPEC_FLAGS = new Set([
  "-q",
  "--quiet",
  "-f",
  "--force",
  "--no-overlay",
  "--ignore-skip-worktree-bits",
]);

const CHECKOUT_DETACH_FLAGS = new Set(["-q", "--quiet", "-f", "--force", "-d", "--detach"]);
const RESET_PATHSPEC_FLAGS = new Set(["-q", "--quiet"]);

const INJECTION_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_AUDIT",
  "BASH_ENV",
  "ENV",
  "OPENSSL_CONF",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "SHELLOPTS",
  "BASHOPTS",
]);
const INJECTION_ENV_PREFIXES: ReadonlyArray<string> = ["DYLD_", "BASH_FUNC_"];

const SCRIPT_MARKER_ENV_KEYS = new Set([
  "T3_PROJECT_ROOT",
  "T3_WORKTREE_ROOT",
  "T3_WORKTREE_PROJECT_PATH",
  "T3CODE_PROJECT_ROOT",
  "T3CODE_WORKTREE_PATH",
]);

export function isAgentOrTerminalCgroup(cg: string): boolean {
  return (
    isAgentCgroup(cg) || cg.includes("app-t3code-agents") || T3_SCOPED_CHILD_CGROUP_RE.test(cg)
  );
}

function isDisallowedEnvPair(
  key: string,
  val: string,
  procFs: ProcFsReader,
  options?: { readonly allowBashFuncEnv?: boolean | undefined },
): boolean {
  if (!val) return false;
  if (key === "LD_LIBRARY_PATH") {
    return !isSafeLdLibraryPath(val, procFs);
  }
  if (INJECTION_ENV_KEYS.has(key) || SCRIPT_MARKER_ENV_KEYS.has(key)) return true;
  return INJECTION_ENV_PREFIXES.some(
    (prefix) => !(options?.allowBashFuncEnv && prefix === "BASH_FUNC_") && key.startsWith(prefix),
  );
}

export function hasDisallowedRunEnv(
  env: NodeJS.ProcessEnv,
  procFs: ProcFsReader,
  options?: { readonly allowBashFuncEnv?: boolean | undefined },
): boolean {
  for (const [key, val] of Object.entries(env)) {
    if (val !== undefined && isDisallowedEnvPair(key, val, procFs, options)) return true;
  }
  return false;
}

export function hasDisallowedProcEnv(
  pid: number,
  procFs: ProcFsReader,
  options?: { readonly allowBashFuncEnv?: boolean | undefined },
): boolean {
  const raw = procFs.readText(`/proc/${pid}/environ`);
  if (raw === null) return true;
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    const val = entry.slice(eq + 1);
    if (isDisallowedEnvPair(key, val, procFs, options)) return true;
  }
  return false;
}

function hasCleanProcessContext(pid: number, procFs: ProcFsReader, allowedTtyNr = 0): boolean {
  const procSt = procFs.stat(`/proc/${pid}`);
  if (!procSt || procSt.uid !== procFs.currentUid()) return false;
  const ttyNr = readProcStat(pid, procFs).ttyNr;
  if (ttyNr !== 0 && ttyNr !== allowedTtyNr) return false;
  if (isAgentOrTerminalCgroup(readProcCgroup(pid, procFs))) return false;
  if (readProcEnvVar(pid, AGENT_THREAD_ENV, procFs)) return false;
  if (readProcEnvVar(pid, "TERM_PROGRAM", procFs) === T3_TERM_PROGRAM) return false;
  if (hasDisallowedProcEnv(pid, procFs)) return false;
  return true;
}

function isSameServerBinary(pid: number, serverExe: ProcStatMeta, procFs: ProcFsReader): boolean {
  const exeSt = procFs.stat(`/proc/${pid}/exe`);
  return exeSt !== null && exeSt.dev === serverExe.dev && exeSt.ino === serverExe.ino;
}

function isServerProcessLauncher(
  pid: number,
  serverPid: number,
  serverTtyNr: number,
  serverExe: ProcStatMeta,
  procFs: ProcFsReader,
): boolean {
  if (!hasCleanProcessContext(pid, procFs, serverTtyNr)) return false;
  if (readProcStat(pid, procFs).ppid !== serverPid) return false;
  if (!isSameServerBinary(pid, serverExe, procFs)) return false;
  const argv = readProcArgv(pid, procFs);
  if (argv.length === 2 && argv[1] === "__process-launcher") {
    return true;
  }
  if (
    argv.length === 4 &&
    argv[1] === "--input-type=module" &&
    argv[2] === "-e" &&
    readProcEnvVar(pid, "NODE_CHANNEL_FD", procFs) !== ""
  ) {
    const script = argv[3] ?? "";
    return script.includes(PROXY_PROCESS_MARKER) && script.includes(PROXY_DOC_MARKER);
  }
  return false;
}

function trustedGitShimPaths(config: HostGuardsConfig, procFs: ProcFsReader): ReadonlySet<string> {
  const candidates: string[] = ["/usr/local/bin/git"];
  const canonHome = procFs.canonicalHome();
  if (canonHome) {
    candidates.push(NodePath.join(canonHome, ".local", "bin", "git"));
  }
  for (const dir of config.trustedPathDirs) {
    candidates.push(NodePath.join(dir, "git"));
  }
  return new Set(candidates.map((candidate) => procFs.realpath(candidate)));
}

export function isVerifiedGitShimProcess(
  pid: number,
  config: HostGuardsConfig,
  procFs: ProcFsReader,
): boolean {
  const procSt = procFs.stat(`/proc/${pid}`);
  if (!procSt || procSt.uid !== procFs.currentUid()) return false;
  if (hasDisallowedProcEnv(pid, procFs)) return false;
  const rawExe = procFs.readLink(`/proc/${pid}/exe`);
  if (!rawExe || rawExe.endsWith(" (deleted)") || isUntrustedPath(rawExe)) return false;
  const realExe = procFs.realpath(rawExe);
  if (!TRUSTED_BASH_PATHS.has(realExe)) return false;
  const exeSt = procFs.stat(realExe);
  if (!exeSt || !exeSt.isFile || exeSt.uid !== 0 || (exeSt.mode & 0o022) !== 0) return false;

  const argv = readProcArgv(pid, procFs);
  if (argv.length < 3 || argv[1] !== "-p") return false;
  const scriptArg = argv[2] ?? "";
  if (!scriptArg || !NodePath.isAbsolute(scriptArg)) return false;

  const scriptReal = procFs.realpath(scriptArg);
  if (!scriptReal || isUntrustedPath(scriptReal) || NodePath.basename(scriptReal) !== "git") {
    return false;
  }
  if (!trustedGitShimPaths(config, procFs).has(scriptReal)) {
    return false;
  }
  const st = procFs.lstat(scriptReal);
  const uid = procFs.currentUid();
  if (!st || !st.isFile || (st.uid !== uid && st.uid !== 0) || (st.mode & 0o022) !== 0) {
    return false;
  }
  const scriptText = procFs.readText(scriptReal);
  return scriptText !== null && scriptText.includes(GIT_SHIM_MARKER);
}

function isInstalledGitShimProcess(
  pid: number,
  config: HostGuardsConfig,
  procFs: ProcFsReader,
): boolean {
  return hasCleanProcessContext(pid, procFs) && isVerifiedGitShimProcess(pid, config, procFs);
}

function isDirectT3ServerCaller(
  runEnv: NodeJS.ProcessEnv,
  config: HostGuardsConfig,
  procFs: ProcFsReader = defaultProcFs,
): boolean {
  if (!procFs.hasProc()) return false;
  if (runEnv.TERM_PROGRAM === T3_TERM_PROGRAM) return false;
  if (hasDisallowedRunEnv(runEnv, procFs)) return false;
  if (hasControllingTty(procFs)) return false;

  const selfPid = procFs.selfPid();
  const selfCg = readProcCgroup(selfPid, procFs) || readProcCgroup("self", procFs);
  if (isAgentOrTerminalCgroup(selfCg)) return false;
  if (hasDisallowedProcEnv(selfPid, procFs)) return false;

  const socketPath =
    procFs === defaultProcFs ? (resolveGuardSocketPath({}) ?? undefined) : undefined;
  const serverPid = resolveT3ServerPid({ procFs, socketPath });
  if (serverPid === null) return false;
  const serverExe = procFs.stat(`/proc/${serverPid}/exe`);
  if (serverExe === null) return false;
  const serverTtyNr = readProcStat(serverPid, procFs).ttyNr;

  const identity = resolveCallerIdentity({
    env: runEnv,
    procFs,
    t3ServerPid: serverPid,
  });
  if (identity.isAgent || identity.isT3Terminal) return false;

  const between: number[] = [];
  let reachedServer = false;
  for (const { pid } of listAncestorsWithComm(undefined, procFs)) {
    if (pid === serverPid) {
      reachedServer = true;
      break;
    }
    between.push(pid);
    if (between.length > 2) return false;
  }
  if (!reachedServer) return false;

  if (between.length === 0) return true;
  if (between.length === 1) {
    const hop = between[0]!;
    return (
      isInstalledGitShimProcess(hop, config, procFs) ||
      isServerProcessLauncher(hop, serverPid, serverTtyNr, serverExe, procFs)
    );
  }
  const [shimHop, launcherHop] = between as [number, number];
  return (
    isInstalledGitShimProcess(shimHop, config, procFs) &&
    isServerProcessLauncher(launcherHop, serverPid, serverTtyNr, serverExe, procFs)
  );
}

function isNonBaseNonHeadBranch(branch: string, repo: RepoInfo): boolean {
  return Boolean(
    branch &&
    !branch.startsWith("-") &&
    !repo.bases().includes(branch) &&
    branch !== repo.headBranch,
  );
}

function isT3ServerWorktreeBranchOpArgs(sub: ReadonlyArray<string>, repo: RepoInfo): boolean {
  let branch = "";
  if (sub.length === 5 && sub[0] === "branch" && sub[1] === "--no-track" && sub[2] === "--") {
    branch = sub[3] ?? "";
  } else if (
    sub.length === 4 &&
    sub[0] === "branch" &&
    (sub[1] ?? "").startsWith("--set-upstream-to=refs/remotes/") &&
    sub[2] === "--"
  ) {
    branch = sub[3] ?? "";
  } else if (
    sub.length === 5 &&
    sub[0] === "branch" &&
    sub[1] === "--set-upstream-to" &&
    (sub[2] ?? "").startsWith("refs/remotes/") &&
    sub[3] === "--"
  ) {
    branch = sub[4] ?? "";
  }
  return isNonBaseNonHeadBranch(branch, repo);
}

function isT3ServerWorktreeBranchDeleteArgs(sub: ReadonlyArray<string>, repo: RepoInfo): boolean {
  if (
    sub.length === 4 &&
    sub[0] === "branch" &&
    (sub[1] === "-d" || sub[1] === "-D") &&
    sub[2] === "--"
  ) {
    return isNonBaseNonHeadBranch(sub[3] ?? "", repo);
  }
  return false;
}

export function isT3ServerWorktreeBranchOp(
  sub: ReadonlyArray<string>,
  repo: RepoInfo,
  runEnv: NodeJS.ProcessEnv,
  config: HostGuardsConfig,
  procFs: ProcFsReader = defaultProcFs,
): boolean {
  return (
    isT3ServerWorktreeBranchOpArgs(sub, repo) && isDirectT3ServerCaller(runEnv, config, procFs)
  );
}

function isT3ServerHooklessCheckout(sub: ReadonlyArray<string>, isPrimary: boolean): boolean {
  if (isPrimary) return false;
  const args = sub.slice(1);
  if (args.length === 0) return true;

  const eoo = args.indexOf("--");
  if (eoo !== -1) {
    if (eoo + 1 >= args.length) return false;
    let refs = 0;
    for (let i = 0; i < eoo; i += 1) {
      const a = args[i]!;
      if (a.startsWith("-")) {
        if (!CHECKOUT_PATHSPEC_FLAGS.has(a)) return false;
      } else {
        refs += 1;
        if (refs > 1) return false;
      }
    }
    return true;
  }

  let hasDetach = false;
  let refs = 0;
  for (const a of args) {
    if (a.startsWith("-")) {
      if (!CHECKOUT_DETACH_FLAGS.has(a)) return false;
      if (a === "--detach" || a === "-d") hasDetach = true;
    } else {
      refs += 1;
      if (refs > 1) return false;
    }
  }
  return hasDetach && refs === 1;
}

function isT3ServerHooklessUpdateRef(sub: ReadonlyArray<string>, repo: RepoInfo): boolean {
  const args = sub.slice(1);
  const isDelete = args[0] === "-d";
  const rest = isDelete ? args.slice(1) : args;
  if (rest.some((a) => a.startsWith("-"))) return false;
  if (isDelete ? rest.length < 1 || rest.length > 2 : rest.length < 2 || rest.length > 3) {
    return false;
  }
  const ref = rest[0] ?? "";
  if (ref.startsWith("refs/t3code/handoff/")) {
    return ref.length > "refs/t3code/handoff/".length && !ref.includes("..");
  }
  if (ref.startsWith("refs/heads/")) {
    return isNonBaseNonHeadBranch(ref.slice("refs/heads/".length), repo);
  }
  return false;
}

function isT3ServerHooklessReset(sub: ReadonlyArray<string>): boolean {
  const args = sub.slice(1);
  const eoo = args.indexOf("--");
  if (eoo === -1 || eoo + 1 >= args.length) return false;
  let refs = 0;
  for (let i = 0; i < eoo; i += 1) {
    const a = args[i]!;
    if (a.startsWith("-")) {
      if (!RESET_PATHSPEC_FLAGS.has(a)) return false;
    } else {
      refs += 1;
      if (refs > 1) return false;
    }
  }
  return true;
}

function isT3QuarantineFetchHooksDir(requestedHooks: string, repo: RepoInfo): boolean {
  if (!requestedHooks || requestedHooks === "?" || requestedHooks.split(/[\\/]/).includes("..")) {
    return false;
  }
  const hostUid = typeof process.getuid === "function" ? process.getuid() : null;
  let realRequested: string;
  try {
    const st = NodeFS.lstatSync(requestedHooks);
    if (!st.isDirectory()) return false;
    if (hostUid !== null && st.uid !== hostUid) return false;
    if ((st.mode & 0o002) !== 0) return false;
    realRequested = NodeFS.realpathSync(requestedHooks);
  } catch {
    return false;
  }
  if (NodePath.basename(realRequested) !== "hooks") return false;
  const quarantineDir = NodePath.dirname(realRequested);
  if (!T3_QUARANTINE_OBJDIR_RE.test(NodePath.basename(quarantineDir))) return false;
  try {
    const qSt = NodeFS.lstatSync(quarantineDir);
    if (!qSt.isDirectory()) return false;
    if (hostUid !== null && qSt.uid !== hostUid) return false;
    if ((qSt.mode & 0o002) !== 0) return false;
  } catch {
    return false;
  }
  const realObjectsDir = safeRealpath(NodePath.join(repo.commonDir, "objects"));
  return NodePath.dirname(quarantineDir) === realObjectsDir;
}

function isAllowedServerHookOverrideShape(
  name: string,
  sub: ReadonlyArray<string>,
  requestedHooks: string,
  isPrimary: boolean,
  repo: RepoInfo,
): boolean {
  if (requestedHooks === "/dev/null") {
    if (T3_SERVER_NO_HOOK_PLUMBING_SUBS.has(name)) return true;
    if (name === "update-ref") return isT3ServerHooklessUpdateRef(sub, repo);
    if (name === "submodule") {
      return sub[1] === "update" || (sub[1] === "init" && (sub.length === 2 || sub[2] === "--"));
    }
    if (name === "checkout") return isT3ServerHooklessCheckout(sub, isPrimary);
    if (name === "reset") return isT3ServerHooklessReset(sub);
    if (name === "branch") {
      return (
        isT3ServerWorktreeBranchOpArgs(sub, repo) || isT3ServerWorktreeBranchDeleteArgs(sub, repo)
      );
    }
    return false;
  }
  return name === "fetch" && isT3QuarantineFetchHooksDir(requestedHooks, repo);
}

export function isT3ServerHookOverrideAllowed(input: {
  readonly name: string;
  readonly sub: ReadonlyArray<string>;
  readonly requestedHooks: string;
  readonly isPrimary: boolean;
  readonly repo: RepoInfo;
  readonly runEnv: NodeJS.ProcessEnv;
  readonly config: HostGuardsConfig;
  readonly procFs?: ProcFsReader | undefined;
}): boolean {
  const procFs = input.procFs ?? defaultProcFs;
  if (
    !isAllowedServerHookOverrideShape(
      input.name,
      input.sub,
      input.requestedHooks,
      input.isPrimary,
      input.repo,
    )
  ) {
    return false;
  }
  return isDirectT3ServerCaller(input.runEnv, input.config, procFs);
}
