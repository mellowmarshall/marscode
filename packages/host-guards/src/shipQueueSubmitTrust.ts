// oxlint-disable effecttsgo/node-builtin-import -- Verifies a peer process is the installed `ship-queue submit <worktree> <branch>` for one job.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { defaultProcFs, readProcArgv, type ProcFsReader } from "./procFs.ts";
import { findUnsafeWorkerEnvKey, isUntrustedPath } from "./t3ServerTrust.ts";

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
 * What follows `submit` once its leading options are read as the queue's own parser reads them:
 * `--no-start` anywhere, then `--review FILE`, `--review-thread ID` (or their `=` forms) and `--`.
 * Any other leading option is not a submit the queue would run.
 */
function submitPositionals(args: ReadonlyArray<string>): ReadonlyArray<string> | null {
  const rest = args.filter((a) => a !== "--no-start");
  let i = 0;
  while (i < rest.length) {
    const arg = rest[i]!;
    if (arg === "--review" || arg === "--review-thread") {
      if (!rest[i + 1]) return null;
      i += 2;
    } else if (arg.startsWith("--review=") || arg.startsWith("--review-thread=")) {
      if (arg.endsWith("=")) return null;
      i += 1;
    } else if (arg === "--") {
      i += 1;
      break;
    } else if (arg.startsWith("-")) {
      return null;
    } else {
      break;
    }
  }
  return rest.slice(i);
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

export function isTrustedShipQueueSubmit(
  pid: number,
  input: { readonly queueRoot: string; readonly worktree: string; readonly branch: string },
  procFs: ProcFsReader = defaultProcFs,
): boolean {
  return checkTrustedShipQueueSubmit(pid, input, procFs).ok;
}
