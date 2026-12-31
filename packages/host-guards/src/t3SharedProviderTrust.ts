// oxlint-disable effecttsgo/node-builtin-import -- Shared multi-thread provider verification and bounded macOS SIP shell-hop resolution for resolveT3ThreadId.
import * as NodePath from "node:path";
import { AGENT_THREAD_ENV } from "@t3tools/shared/procIdentity";

import { TEST_TMP_PREFIXES } from "./hostConfig.ts";
import { readProcArgv, readProcCgroup, readProcEnvVar, type ProcFsReader } from "./procFs.ts";

const T3_CODEX_SCOPE_RE =
  /\/app-t3code-agents(?:-[0-9a-f]+)?\.slice\/t3code-codex-[A-Za-z0-9_.-]+\.scope(?:\s|$)/;
const AGY_BIN_RE = /^(?:agy(?:[._-].*)?|antigravity(?:[._-].*)?)$/i;
const DARWIN_SIP_SHELLS = new Set(["/bin/sh", "/bin/bash", "/bin/dash", "/bin/zsh"]);
const UNTRUSTED_EXE_PREFIXES = [...TEST_TMP_PREFIXES, "/dev/shm/"];
const MAX_DARWIN_SIP_SHELL_HOPS = 2;

function isUntrustedExePath(filePath: string): boolean {
  return UNTRUSTED_EXE_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

function isCodexAppServer(pid: number, procFs: ProcFsReader): boolean {
  const st = procFs.stat(`/proc/${pid}`);
  if (!st || st.uid !== procFs.currentUid()) return false;
  if (T3_CODEX_SCOPE_RE.test(readProcCgroup(pid, procFs))) return true;
  const rawExe = procFs.readLink(`/proc/${pid}/exe`) ?? "";
  const exe = rawExe.replace(/ \(deleted\)$/, "");
  if (exe && isUntrustedExePath(exe)) return false;
  const argv = readProcArgv(pid, procFs);
  if (
    argv.length >= 2 &&
    NodePath.basename(argv[0] ?? "")
      .toLowerCase()
      .startsWith("codex")
  ) {
    return argv.slice(1).includes("app-server");
  }
  return false;
}

function hasServerSessionShellPath(pid: number, srvPid: number, procFs: ProcFsReader): boolean {
  const canonHome = procFs.canonicalHome();
  if (!canonHome) return false;
  const pathVal = readProcEnvVar(pid, "PATH", procFs);
  if (!pathVal) return false;
  const expectedShellsDir = procFs.realpath(
    NodePath.join(canonHome, ".t3", "userdata", "antigravity-shells"),
  );
  if (isUntrustedExePath(expectedShellsDir)) return false;
  const shellsParentSt = procFs.stat(expectedShellsDir);
  if (
    !shellsParentSt ||
    shellsParentSt.isFile ||
    shellsParentSt.uid !== procFs.currentUid() ||
    (shellsParentSt.mode & 0o077) !== 0
  ) {
    return false;
  }
  const dirPrefix = `${srvPid}-`;
  for (const rawEntry of pathVal.split(":")) {
    const entry = rawEntry.replace(/\/+$/, "");
    if (!entry || entry.includes("..") || NodePath.basename(entry) !== "bin") continue;
    const realEntry = procFs.realpath(entry);
    if (isUntrustedExePath(realEntry) || NodePath.basename(realEntry) !== "bin") continue;
    const shellDir = NodePath.dirname(realEntry);
    if (
      NodePath.dirname(shellDir) !== expectedShellsDir ||
      !NodePath.basename(shellDir).startsWith(dirPrefix)
    ) {
      continue;
    }
    const dirSt = procFs.stat(shellDir);
    if (
      dirSt !== null &&
      !dirSt.isFile &&
      dirSt.uid === procFs.currentUid() &&
      (dirSt.mode & 0o077) === 0
    ) {
      return true;
    }
  }
  return false;
}

function isSharedAntigravityAcpServer(pid: number, srvPid: number, procFs: ProcFsReader): boolean {
  const st = procFs.stat(`/proc/${pid}`);
  if (!st || st.uid !== procFs.currentUid()) return false;
  const rawExe = procFs.readLink(`/proc/${pid}/exe`) ?? "";
  const exe = rawExe.replace(/ \(deleted\)$/, "");
  if (!exe || isUntrustedExePath(exe) || !AGY_BIN_RE.test(NodePath.basename(exe))) return false;
  const argv = readProcArgv(pid, procFs);
  if (
    argv.length < 2 ||
    !AGY_BIN_RE.test(NodePath.basename(argv[0] ?? "")) ||
    !argv.slice(1, 3).includes("acp")
  ) {
    return false;
  }
  return hasServerSessionShellPath(pid, srvPid, procFs);
}

function isDarwinSipShell(pid: number, procFs: ProcFsReader): boolean {
  if (procFs.platform?.() !== "darwin") return false;
  const procSt = procFs.stat(`/proc/${pid}`);
  if (!procSt || procSt.uid !== procFs.currentUid()) return false;
  const exe = (procFs.readLink(`/proc/${pid}/exe`) ?? "").replace(/ \(deleted\)$/, "");
  if (!DARWIN_SIP_SHELLS.has(exe)) return false;
  const exeSt = procFs.stat(exe);
  if (!exeSt || !exeSt.isFile || exeSt.uid !== 0 || (exeSt.mode & 0o002) !== 0) return false;
  const rawEnv = procFs.readText(`/proc/${pid}/environ`);
  return rawEnv === null || rawEnv.length === 0;
}

export function isSharedProviderProcess(
  pid: number,
  srvPid: number,
  procFs: ProcFsReader,
): boolean {
  return isCodexAppServer(pid, procFs) || isSharedAntigravityAcpServer(pid, srvPid, procFs);
}

export function resolveSharedProviderThreadId(
  chain: ReadonlyArray<number>,
  top: number,
  procFs: ProcFsReader,
): string {
  let idx = top - 1;
  let hops = 0;
  while (idx > 0 && hops < MAX_DARWIN_SIP_SHELL_HOPS && isDarwinSipShell(chain[idx]!, procFs)) {
    idx -= 1;
    hops += 1;
  }
  return readProcEnvVar(chain[idx]!, AGENT_THREAD_ENV, procFs);
}
