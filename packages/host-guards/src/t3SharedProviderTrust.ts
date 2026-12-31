// oxlint-disable effecttsgo/node-builtin-import -- Shared multi-thread provider verification, single-hop process-launcher verification, and bounded macOS SIP shell-hop resolution for resolveT3ThreadId.
import * as NodePath from "node:path";
import { AGENT_THREAD_ENV } from "@t3tools/shared/procIdentity";

import { TEST_TMP_PREFIXES } from "./hostConfig.ts";
import { readProcArgv, readProcEnvVar, type ProcFsReader, type ProcStatMeta } from "./procFs.ts";

const AGY_BIN_RE = /^(?:agy(?:[._-].*)?|antigravity(?:[._-].*)?)$/i;
const DARWIN_SIP_SHELLS = new Set(["/bin/sh", "/bin/bash", "/bin/dash", "/bin/zsh"]);
const UNTRUSTED_EXE_PREFIXES = [...TEST_TMP_PREFIXES, "/dev/shm/"];
const MAX_DARWIN_SIP_SHELL_HOPS = 2;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const PROXY_PROCESS_MARKER = "NodeChildProcessSpawner.layerProxyProcess";
const PROXY_DOC_MARKER = "NodeChildProcessProxy";

function isUntrustedExePath(filePath: string): boolean {
  const withSlash = filePath.endsWith("/") ? filePath : `${filePath}/`;
  return UNTRUSTED_EXE_PREFIXES.some((prefix) => withSlash.startsWith(prefix));
}

function isOwnedDir(st: ProcStatMeta | null, uid: number, strictPrivate: boolean): boolean {
  if (!st || (st.mode & S_IFMT) !== S_IFDIR || st.uid !== uid) return false;
  return strictPrivate ? (st.mode & 0o077) === 0 : (st.mode & 0o002) === 0;
}

export function isT3ProcessLauncher(
  pid: number,
  serverExe: { readonly dev: number; readonly ino: number },
  procFs: ProcFsReader,
): boolean {
  const procSt = procFs.stat(`/proc/${pid}`);
  if (!procSt || procSt.uid !== procFs.currentUid()) return false;
  const exeSt = procFs.stat(`/proc/${pid}/exe`);
  if (!exeSt || exeSt.dev !== serverExe.dev || exeSt.ino !== serverExe.ino) return false;
  const argv = readProcArgv(pid, procFs);
  if (argv.length === 2 && argv[1] === "__process-launcher") return true;
  if (argv.length === 2 && NodePath.basename(argv[1] ?? "") === "process-launcher.mjs") return true;
  if (
    argv.length === 3 &&
    argv[1] === "--experimental-strip-types" &&
    NodePath.basename(argv[2] ?? "") === "process-launcher.ts"
  ) {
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

function isCodexAppServer(pid: number, procFs: ProcFsReader): boolean {
  const st = procFs.stat(`/proc/${pid}`);
  if (!st || st.uid !== procFs.currentUid()) return false;
  const rawExe = procFs.readLink(`/proc/${pid}/exe`) ?? "";
  const exe = rawExe.replace(/ \(deleted\)$/, "");
  if (!exe || isUntrustedExePath(exe)) return false;
  const argv = readProcArgv(pid, procFs);
  const exeBase = NodePath.basename(exe).toLowerCase();
  if (exeBase === "codex") {
    return (
      argv.length >= 2 &&
      NodePath.basename(argv[0] ?? "").toLowerCase() === "codex" &&
      argv.slice(1, 3).includes("app-server")
    );
  }
  if ((exeBase === "node" || exeBase === "bun") && argv.length >= 3) {
    const rawScript = argv[1] ?? "";
    if (!NodePath.isAbsolute(rawScript) || isUntrustedExePath(rawScript)) return false;
    const script = procFs.realpath(rawScript);
    if (!NodePath.isAbsolute(script) || isUntrustedExePath(script)) return false;
    const scriptSt = procFs.stat(script);
    if (!scriptSt || !scriptSt.isFile) return false;
    const scriptBase = NodePath.basename(script).toLowerCase();
    return (
      (scriptBase === "codex" || scriptBase === "codex.js") &&
      argv.slice(2, 4).includes("app-server")
    );
  }
  return false;
}

function hasServerSessionShellPath(pid: number, srvPid: number, procFs: ProcFsReader): boolean {
  const canonHome = procFs.canonicalHome();
  if (!canonHome) return false;
  const pathVal = readProcEnvVar(pid, "PATH", procFs);
  if (!pathVal) return false;
  const uid = procFs.currentUid();
  const expectedShellsDir = procFs.realpath(
    NodePath.join(canonHome, ".t3", "userdata", "antigravity-shells"),
  );
  if (
    !NodePath.isAbsolute(expectedShellsDir) ||
    isUntrustedExePath(expectedShellsDir) ||
    !isOwnedDir(procFs.stat(expectedShellsDir), uid, true)
  ) {
    return false;
  }
  const dirPrefix = `${srvPid}-`;
  for (const rawEntry of pathVal.split(":")) {
    const entry = rawEntry.replace(/\/+$/, "");
    if (
      !entry ||
      !NodePath.isAbsolute(entry) ||
      entry.includes("..") ||
      isUntrustedExePath(entry) ||
      NodePath.basename(entry) !== "bin"
    ) {
      continue;
    }
    const realEntry = procFs.realpath(entry);
    if (
      !NodePath.isAbsolute(realEntry) ||
      isUntrustedExePath(realEntry) ||
      NodePath.basename(realEntry) !== "bin"
    ) {
      continue;
    }
    const shellDir = NodePath.dirname(realEntry);
    const shellDirName = NodePath.basename(shellDir);
    if (
      NodePath.dirname(shellDir) !== expectedShellsDir ||
      !shellDirName.startsWith(dirPrefix) ||
      shellDirName.length <= dirPrefix.length
    ) {
      continue;
    }
    if (
      isOwnedDir(procFs.stat(shellDir), uid, true) &&
      isOwnedDir(procFs.stat(realEntry), uid, false)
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
  const exe = procFs.readLink(`/proc/${pid}/exe`) ?? "";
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
  if (top < 1 || top >= chain.length) return "";
  let idx = top - 1;
  let hops = 0;
  while (idx > 0 && hops < MAX_DARWIN_SIP_SHELL_HOPS && isDarwinSipShell(chain[idx]!, procFs)) {
    idx -= 1;
    hops += 1;
  }
  return readProcEnvVar(chain[idx]!, AGENT_THREAD_ENV, procFs);
}
