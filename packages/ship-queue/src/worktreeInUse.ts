// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- What says a worktree is in use, read once per sweep: each process's working directory, executable and command line, and the worktree each agent session last worked in.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";

import type { ProcessRunner } from "./types.ts";

const DAY_MS = 86_400_000;
const CHUNK_BYTES = 64 * 1024;
const MAX_HEAD_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_CWD_MATCH_BYTES = 64 * 1024;
const MAX_SCAN_DEPTH = 8;
const MAX_SCAN_ENTRIES = 50_000;
const CWD_PREFIX = '"cwd":"';

interface ScanBudget {
  remainingEntries: number;
  remainingBytes: number;
  truncated: boolean;
}

function isMissingError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export interface InUseSources {
  readonly home: string;
  readonly runtimeDir: string;
  readonly procRoot: string;
  readonly nowMs: number;
}

export function defaultInUseSources(
  env: Readonly<Record<string, string | undefined>>,
): InUseSources {
  const home = env.HOME || NodeOS.homedir();
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return {
    home,
    runtimeDir: env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
    procRoot: "/proc",
    nowMs: Date.now(),
  };
}

/** Whether this host can say what processes work in: /proc, or lsof. */
export async function canReadProcesses(run: ProcessRunner, procRoot: string): Promise<boolean> {
  if (NodeFS.existsSync(procRoot)) return true;
  const res = await run({ command: "sh", args: ["-c", "command -v lsof"], cwd: "/" });
  return res.exitCode === 0 && res.stdout.trim() !== "";
}

function procLines(procRoot: string): string[] | null {
  let pids: string[];
  try {
    pids = NodeFS.readdirSync(procRoot).filter((p) => /^\d+$/.test(p));
  } catch {
    return null;
  }
  const out: string[] = [];
  for (const pid of pids) {
    for (const link of ["cwd", "exe"]) {
      try {
        out.push(NodeFS.readlinkSync(NodePath.join(procRoot, pid, link)));
      } catch {
        // gone, or another user's
      }
    }
    try {
      out.push(
        NodeFS.readFileSync(NodePath.join(procRoot, pid, "cmdline"))
          .toString("utf8")
          .replaceAll("\0", " "),
      );
    } catch {
      out.push("");
    }
  }
  return out;
}

/** Files under DIR (recursively) modified within the last day. */
function recentFiles(
  dir: string,
  nowMs: number,
  match: (name: string) => boolean,
  budget: ScanBudget,
  depth = 0,
): string[] {
  if (budget.truncated || depth > MAX_SCAN_DEPTH) {
    budget.truncated = true;
    return [];
  }
  const out: string[] = [];
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (!isMissingError(err)) budget.truncated = true;
    return out;
  }
  for (const entry of entries) {
    if (budget.truncated || budget.remainingEntries <= 0) {
      budget.truncated = true;
      break;
    }
    budget.remainingEntries -= 1;
    const p = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...recentFiles(p, nowMs, match, budget, depth + 1));
    } else if (entry.isFile() && match(entry.name)) {
      try {
        if (nowMs - NodeFS.statSync(p).mtimeMs < DAY_MS) out.push(p);
      } catch (err) {
        if (!isMissingError(err)) {
          budget.truncated = true;
          break;
        }
      }
    }
  }
  return out;
}

function readHead(
  p: string,
  budget: ScanBudget,
  buf: Buffer,
  maxBytes = MAX_HEAD_BYTES,
): string | null {
  if (budget.truncated) return null;
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(p, "r");
    const allowed = Math.min(maxBytes, budget.remainingBytes);
    const target = allowed + 1;
    let total = 0;
    while (total < target) {
      const n = NodeFS.readSync(fd, buf, total, target - total, total);
      if (n === 0) break;
      total += n;
    }
    if (total > allowed) {
      budget.truncated = true;
      return null;
    }
    budget.remainingBytes -= total;
    return buf.subarray(0, total).toString("utf8");
  } catch (err) {
    if (!isMissingError(err)) budget.truncated = true;
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // descriptor already closed
      }
    }
  }
}

/** `"cwd":"…"` values in a transcript's first lines. */
function transcriptCwds(
  file: string,
  lines: number,
  budget: ScanBudget,
  buf: Buffer,
  maxFileBytes = MAX_TRANSCRIPT_FILE_BYTES,
): string[] {
  if (budget.truncated || lines <= 0) return [];
  const out: string[] = [];
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(file, "r");
    const decoder = new NodeStringDecoder.StringDecoder("utf8");
    let offset = 0;
    let fileRemaining = maxFileBytes;
    let linesRemaining = lines;
    let inCwd = false;
    let cwdValue = "";
    let carry = "";

    const consumeText = (text: string): boolean => {
      if (!text) return true;
      let pos = 0;
      if (inCwd) {
        const end = text.indexOf('"');
        if (end === -1) {
          if (cwdValue.length + text.length > MAX_CWD_MATCH_BYTES) {
            budget.truncated = true;
            return false;
          }
          cwdValue += text;
          return true;
        }
        if (cwdValue.length + end > MAX_CWD_MATCH_BYTES) {
          budget.truncated = true;
          return false;
        }
        const value = cwdValue + text.slice(0, end);
        if (value) out.push(value);
        cwdValue = "";
        inCwd = false;
        pos = end + 1;
      }
      const s = pos === 0 ? carry + text : text.slice(pos);
      carry = "";
      let scanPos = 0;
      while (scanPos < s.length) {
        const idx = s.indexOf(CWD_PREFIX, scanPos);
        if (idx === -1) {
          carry = s.slice(Math.max(scanPos, s.length - (CWD_PREFIX.length - 1)));
          return true;
        }
        const valStart = idx + CWD_PREFIX.length;
        const end = s.indexOf('"', valStart);
        if (end === -1) {
          const tail = s.slice(valStart);
          if (tail.length > MAX_CWD_MATCH_BYTES) {
            budget.truncated = true;
            return false;
          }
          inCwd = true;
          cwdValue = tail;
          return true;
        }
        const match = s.slice(valStart, end);
        if (match.length > MAX_CWD_MATCH_BYTES) {
          budget.truncated = true;
          return false;
        }
        if (match) out.push(match);
        scanPos = end + 1;
      }
      return true;
    };

    let hitLineLimit = false;
    while (!hitLineLimit) {
      const toRead = Math.min(CHUNK_BYTES, fileRemaining, budget.remainingBytes);
      if (toRead <= 0) {
        const probe = NodeFS.readSync(fd, buf, 0, 1, offset);
        if (probe > 0) {
          budget.truncated = true;
          return [];
        }
        break;
      }
      const n = NodeFS.readSync(fd, buf, 0, toRead, offset);
      if (n === 0) break;
      offset += n;
      fileRemaining -= n;
      budget.remainingBytes -= n;

      const chunk = buf.subarray(0, n);
      let sliceEnd = n;
      let searchFrom = 0;
      while (searchFrom < n) {
        const nl = chunk.indexOf(0x0a, searchFrom);
        if (nl === -1) break;
        linesRemaining -= 1;
        if (linesRemaining === 0) {
          sliceEnd = nl;
          hitLineLimit = true;
          break;
        }
        searchFrom = nl + 1;
      }

      if (!consumeText(decoder.write(chunk.subarray(0, sliceEnd)))) return [];
    }

    if (!consumeText(decoder.end())) return [];
    return out;
  } catch (err) {
    if (!isMissingError(err)) budget.truncated = true;
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // descriptor already closed
      }
    }
  }
}

function agentLines(src: InUseSources): string[] | null {
  const out: string[] = [];
  const scanBudget: ScanBudget = {
    remainingEntries: MAX_SCAN_ENTRIES,
    remainingBytes: MAX_TOTAL_SCAN_BYTES,
    truncated: false,
  };
  const buf = Buffer.allocUnsafe(Math.max(CHUNK_BYTES, MAX_HEAD_BYTES + 1));
  for (const dir of [
    NodePath.join(src.home, ".local", "state", "agent-worktrees"),
    NodePath.join(src.home, ".claude", "session-worktree"),
  ]) {
    for (const f of recentFiles(dir, src.nowMs, () => true, scanBudget)) {
      const text = readHead(f, scanBudget, buf);
      if (scanBudget.truncated) return null;
      if (text) out.push(...text.split("\n"));
    }
    if (scanBudget.truncated) return null;
  }
  const kitty = NodePath.join(src.runtimeDir, "kitty-recovery");
  let instances: string[] = [];
  try {
    instances = NodeFS.readdirSync(kitty);
  } catch (err) {
    if (!isMissingError(err)) return null;
  }
  for (const inst of instances) {
    if (scanBudget.truncated || scanBudget.remainingEntries <= 0) return null;
    scanBudget.remainingEntries -= 1;
    if (!inst.startsWith("instance-")) continue;
    let windows: NodeFS.Dirent[] = [];
    try {
      windows = NodeFS.readdirSync(NodePath.join(kitty, inst), { withFileTypes: true });
    } catch (err) {
      if (!isMissingError(err)) return null;
      continue;
    }
    for (const w of windows) {
      if (scanBudget.truncated || scanBudget.remainingEntries <= 0) return null;
      scanBudget.remainingEntries -= 1;
      if (w.isDirectory() || !w.name.startsWith("window-") || !w.name.endsWith(".json")) continue;
      const text = readHead(NodePath.join(kitty, inst, w.name), scanBudget, buf);
      if (scanBudget.truncated) return null;
      if (text === null) continue;
      try {
        const cwd = (JSON.parse(text) as { cwd?: unknown }).cwd;
        if (typeof cwd === "string" && cwd) out.push(cwd);
      } catch {
        // not a record
      }
    }
  }
  let homeNames: string[] = [];
  try {
    homeNames = NodeFS.readdirSync(NodePath.join(src.home, ".codex"));
  } catch (err) {
    if (!isMissingError(err)) return null;
  }
  for (const name of homeNames) {
    if (scanBudget.truncated || scanBudget.remainingEntries <= 0) return null;
    scanBudget.remainingEntries -= 1;
    if (!name.startsWith("sessions")) continue;
    const dir = NodePath.join(src.home, ".codex", name);
    for (const f of recentFiles(dir, src.nowMs, (n) => /^rollout-.*\.jsonl$/.test(n), scanBudget)) {
      out.push(...transcriptCwds(f, 20, scanBudget, buf));
      if (scanBudget.truncated) return null;
    }
    if (scanBudget.truncated) return null;
  }
  const agy = NodePath.join(src.home, ".gemini", "antigravity-cli", "brain");
  for (const f of recentFiles(agy, src.nowMs, (n) => n === "transcript.jsonl", scanBudget)) {
    out.push(...transcriptCwds(f, 30, scanBudget, buf));
    if (scanBudget.truncated) return null;
  }
  return scanBudget.truncated ? null : out;
}

/**
 * Every line that can name a worktree in use; null when the processes cannot be read (then nothing
 * is swept).
 */
export async function processCwds(run: ProcessRunner, src: InUseSources): Promise<string[] | null> {
  let lines: string[];
  if (NodeFS.existsSync(src.procRoot)) {
    const read = procLines(src.procRoot);
    if (read === null) return null;
    lines = read;
  } else {
    lines = [];
    const lsof = await run({ command: "lsof", args: ["-a", "-d", "cwd", "-Fn"], cwd: "/" });
    if (lsof.exitCode !== 0 || lsof.stdout.trim() === "") return null;
    for (const l of lsof.stdout.split("\n")) if (l.startsWith("n")) lines.push(l.slice(1));
    const ps = await run({ command: "ps", args: ["-axww", "-o", "command="], cwd: "/" });
    if (ps.exitCode !== 0 || ps.stdout.trim() === "") return null;
    lines.push(...ps.stdout.split("\n"));
  }
  const agents = agentLines(src);
  if (agents === null) return null;
  return [...lines, ...agents];
}

/** A line names the worktree: as itself, a path below it, or inside a command line. */
export function inUse(wt: string, seen: ReadonlyArray<string>): boolean {
  return seen.some(
    (c) =>
      c === wt ||
      c.startsWith(`${wt}/`) ||
      c.includes(`${wt}/`) ||
      c.endsWith(wt) ||
      c.includes(`${wt} `),
  );
}
