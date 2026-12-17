// oxlint-disable effecttsgo/node-builtin-import -- Verified direct T3 server caller checks for non-commit, non-push Git plumbing and worktree branch setup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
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
import { isUntrustedPath, resolveT3ServerPid } from "./t3ServerTrust.ts";

const T3_TERM_PROGRAM = "t3code";
const GIT_SHIM_MARKER = "# MarsCode host `git` shim.";
const SHIM_SHELL_EXES = new Set(["bash", "sh"]);
const PROXY_PROCESS_MARKER = "NodeChildProcessSpawner.layerProxyProcess";
const T3_QUARANTINE_OBJDIR_RE = /^tmp_objdir-t3code-[A-Za-z0-9._-]+$/;

const T3_SERVER_NO_HOOK_PLUMBING_SUBS = new Set([
  "add",
  "clone",
  "commit-tree",
  "fetch",
  "update-ref",
  "worktree",
  "write-tree",
]);

const CHECKOUT_BRANCH_CREATE_FLAGS = new Set(["-b", "-B", "--orphan", "-t", "--track"]);
const RESET_MODE_FLAGS = new Set(["--hard", "--soft", "--mixed", "--merge", "--keep"]);

const INJECTION_ENV_KEYS = new Set(["LD_PRELOAD", "LD_AUDIT", "BASH_ENV", "ENV", "OPENSSL_CONF"]);
const INJECTION_ENV_PREFIXES: ReadonlyArray<string> = ["DYLD_", "BASH_FUNC_"];

function isAgentOrTerminalCgroup(cg: string): boolean {
  return isAgentCgroup(cg) || cg.includes("app-t3code-agents") || cg.includes("t3code-");
}

function hasInjectionRunEnv(env: NodeJS.ProcessEnv): boolean {
  for (const [key, val] of Object.entries(env)) {
    if (!val) continue;
    if (INJECTION_ENV_KEYS.has(key)) return true;
    if (INJECTION_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
  }
  return false;
}

function hasInjectionEnv(pid: number, procFs: ProcFsReader): boolean {
  const raw = procFs.readText(`/proc/${pid}/environ`);
  if (raw === null) return true;
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    const val = entry.slice(eq + 1);
    if (!val) continue;
    if (INJECTION_ENV_KEYS.has(key)) return true;
    if (INJECTION_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
  }
  return false;
}

function hasCleanProcessContext(pid: number, procFs: ProcFsReader): boolean {
  const procSt = procFs.stat(`/proc/${pid}`);
  if (!procSt || procSt.uid !== procFs.currentUid()) return false;
  if (readProcStat(pid, procFs).ttyNr !== 0) return false;
  if (isAgentOrTerminalCgroup(readProcCgroup(pid, procFs))) return false;
  if (readProcEnvVar(pid, AGENT_THREAD_ENV, procFs)) return false;
  if (readProcEnvVar(pid, "TERM_PROGRAM", procFs) === T3_TERM_PROGRAM) return false;
  if (hasInjectionEnv(pid, procFs)) return false;
  return true;
}

function isSameServerBinary(pid: number, serverExe: ProcStatMeta, procFs: ProcFsReader): boolean {
  const exeSt = procFs.stat(`/proc/${pid}/exe`);
  return exeSt !== null && exeSt.dev === serverExe.dev && exeSt.ino === serverExe.ino;
}

function isServerProcessLauncher(
  pid: number,
  serverPid: number,
  serverExe: ProcStatMeta,
  procFs: ProcFsReader,
): boolean {
  if (!hasCleanProcessContext(pid, procFs)) return false;
  if (readProcStat(pid, procFs).ppid !== serverPid) return false;
  if (!isSameServerBinary(pid, serverExe, procFs)) return false;
  const argv = readProcArgv(pid, procFs);
  if (argv.length === 2 && argv[1] === "__process-launcher") {
    return true;
  }
  return (
    argv.length === 4 &&
    argv[1] === "--input-type=module" &&
    argv[2] === "-e" &&
    (argv[3] ?? "").includes(PROXY_PROCESS_MARKER)
  );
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

function isInstalledGitShimProcess(
  pid: number,
  config: HostGuardsConfig,
  procFs: ProcFsReader,
): boolean {
  if (!hasCleanProcessContext(pid, procFs)) return false;
  const rawExe = procFs.readLink(`/proc/${pid}/exe`);
  if (!rawExe || rawExe.endsWith(" (deleted)") || isUntrustedPath(rawExe)) return false;
  const exeBase = NodePath.basename(rawExe).toLowerCase();
  if (!SHIM_SHELL_EXES.has(exeBase)) return false;

  const argv = readProcArgv(pid, procFs);
  if (argv.length < 2) return false;
  const scriptIdx = argv[1] === "-p" || argv[1] === "--" ? 2 : 1;
  const scriptArg = argv[scriptIdx] ?? "";
  if (!scriptArg || scriptArg.startsWith("-")) return false;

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

/**
 * Verifies the caller is a direct Git invocation from the trusted MarsCode/T3 server process
 * (optionally via the server's `NodeChildProcessProxy` launcher and installed `git` shim),
 * rejecting agents, T3 terminals, setup scripts, hooks, and arbitrary child processes.
 */
function isDirectT3ServerCaller(
  runEnv: NodeJS.ProcessEnv,
  config: HostGuardsConfig,
  procFs: ProcFsReader = defaultProcFs,
): boolean {
  if (!procFs.hasProc()) return false;
  if (runEnv.TERM_PROGRAM === T3_TERM_PROGRAM) return false;
  if (hasInjectionRunEnv(runEnv)) return false;
  if (hasControllingTty(procFs)) return false;

  const selfPid = procFs.selfPid();
  const selfCg = readProcCgroup(selfPid, procFs) || readProcCgroup("self", procFs);
  if (isAgentOrTerminalCgroup(selfCg)) return false;
  if (hasInjectionEnv(selfPid, procFs)) return false;

  const serverPid = resolveT3ServerPid({ procFs });
  if (serverPid === null) return false;
  const serverExe = procFs.stat(`/proc/${serverPid}/exe`);
  if (serverExe === null) return false;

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
      isServerProcessLauncher(hop, serverPid, serverExe, procFs)
    );
  }
  const [shimHop, launcherHop] = between as [number, number];
  return (
    isInstalledGitShimProcess(shimHop, config, procFs) &&
    isServerProcessLauncher(launcherHop, serverPid, serverExe, procFs)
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
  }
  return Boolean(
    branch &&
    !branch.startsWith("-") &&
    !repo.bases().includes(branch) &&
    branch !== repo.headBranch,
  );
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

function isT3ServerHooklessCheckout(sub: ReadonlyArray<string>): boolean {
  let hasDetach = false;
  const args = sub.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      return i + 1 < args.length;
    }
    if (
      CHECKOUT_BRANCH_CREATE_FLAGS.has(a) ||
      a.startsWith("-b") ||
      a.startsWith("-B") ||
      a.startsWith("--orphan=") ||
      a.startsWith("--track=")
    ) {
      return false;
    }
    if (a === "--detach" || a === "-d") {
      hasDetach = true;
    }
  }
  return hasDetach;
}

function isT3ServerHooklessReset(sub: ReadonlyArray<string>): boolean {
  const args = sub.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      return i + 1 < args.length;
    }
    const base = a.split("=", 1)[0] ?? "";
    if (RESET_MODE_FLAGS.has(base)) return false;
  }
  return false;
}

function isT3QuarantineFetchHooksDir(requestedHooks: string, repo: RepoInfo): boolean {
  if (!requestedHooks || requestedHooks === "?" || requestedHooks.includes("..")) return false;
  let realRequested: string;
  try {
    const st = NodeFS.lstatSync(requestedHooks);
    if (!st.isDirectory()) return false;
    realRequested = NodeFS.realpathSync(requestedHooks);
  } catch {
    return false;
  }
  if (NodePath.basename(realRequested) !== "hooks") return false;
  const quarantineDir = NodePath.dirname(realRequested);
  if (!T3_QUARANTINE_OBJDIR_RE.test(NodePath.basename(quarantineDir))) return false;
  const realObjectsDir = safeRealpath(NodePath.join(repo.commonDir, "objects"));
  return NodePath.dirname(quarantineDir) === realObjectsDir;
}

function isAllowedServerHookOverrideShape(
  name: string,
  sub: ReadonlyArray<string>,
  requestedHooks: string,
  repo: RepoInfo,
): boolean {
  if (requestedHooks === "/dev/null") {
    if (T3_SERVER_NO_HOOK_PLUMBING_SUBS.has(name)) return true;
    if (name === "checkout") return isT3ServerHooklessCheckout(sub);
    if (name === "reset") return isT3ServerHooklessReset(sub);
    if (name === "branch") return isT3ServerWorktreeBranchOpArgs(sub, repo);
    return false;
  }
  return name === "fetch" && isT3QuarantineFetchHooksDir(requestedHooks, repo);
}

export function isT3ServerHookOverrideAllowed(input: {
  readonly name: string;
  readonly sub: ReadonlyArray<string>;
  readonly requestedHooks: string;
  readonly repo: RepoInfo;
  readonly runEnv: NodeJS.ProcessEnv;
  readonly config: HostGuardsConfig;
  readonly procFs?: ProcFsReader | undefined;
}): boolean {
  if (!isAllowedServerHookOverrideShape(input.name, input.sub, input.requestedHooks, input.repo)) {
    return false;
  }
  return isDirectT3ServerCaller(input.runEnv, input.config, input.procFs);
}
