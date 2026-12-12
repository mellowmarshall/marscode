// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- What says a worktree is in use, read once per sweep: each process's working directory, executable and command line, and the worktree each agent session last worked in.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ProcessRunner } from "./types.ts";

const DAY_MS = 86_400_000;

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
function recentFiles(dir: string, nowMs: number, match: (name: string) => boolean): string[] {
  const out: string[] = [];
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const p = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...recentFiles(p, nowMs, match));
    else if (entry.isFile() && match(entry.name)) {
      try {
        if (nowMs - NodeFS.statSync(p).mtimeMs < DAY_MS) out.push(p);
      } catch {
        // removed meanwhile
      }
    }
  }
  return out;
}

function readText(p: string): string {
  try {
    return NodeFS.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

/** `"cwd":"…"` values in a transcript's first lines. */
function transcriptCwds(file: string, lines: number): string[] {
  const head = readText(file).split("\n").slice(0, lines).join("\n");
  return [...head.matchAll(/"cwd":"([^"]*)"/g)].map((m) => m[1] ?? "");
}

function agentLines(src: InUseSources): string[] {
  const out: string[] = [];
  for (const dir of [
    NodePath.join(src.home, ".local", "state", "agent-worktrees"),
    NodePath.join(src.home, ".claude", "session-worktree"),
  ]) {
    for (const f of recentFiles(dir, src.nowMs, () => true)) out.push(...readText(f).split("\n"));
  }
  const kitty = NodePath.join(src.runtimeDir, "kitty-recovery");
  let instances: string[] = [];
  try {
    instances = NodeFS.readdirSync(kitty).filter((n) => n.startsWith("instance-"));
  } catch {
    instances = [];
  }
  for (const inst of instances) {
    let windows: string[] = [];
    try {
      windows = NodeFS.readdirSync(NodePath.join(kitty, inst));
    } catch {
      continue;
    }
    for (const w of windows.filter((n) => n.startsWith("window-") && n.endsWith(".json"))) {
      try {
        const cwd = (JSON.parse(readText(NodePath.join(kitty, inst, w))) as { cwd?: unknown }).cwd;
        if (typeof cwd === "string" && cwd) out.push(cwd);
      } catch {
        // not a record
      }
    }
  }
  let homeNames: string[] = [];
  try {
    homeNames = NodeFS.readdirSync(NodePath.join(src.home, ".codex"));
  } catch {
    homeNames = [];
  }
  for (const name of homeNames.filter((n) => n.startsWith("sessions"))) {
    const dir = NodePath.join(src.home, ".codex", name);
    for (const f of recentFiles(dir, src.nowMs, (n) => /^rollout-.*\.jsonl$/.test(n))) {
      out.push(...transcriptCwds(f, 20));
    }
  }
  const agy = NodePath.join(src.home, ".gemini", "antigravity-cli", "brain");
  for (const f of recentFiles(agy, src.nowMs, (n) => n === "transcript.jsonl")) {
    out.push(...transcriptCwds(f, 30));
  }
  return out;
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
    for (const l of lsof.stdout.split("\n")) if (l.startsWith("n")) lines.push(l.slice(1));
    const ps = await run({ command: "ps", args: ["-axww", "-o", "command="], cwd: "/" });
    lines.push(...ps.stdout.split("\n"));
  }
  return [...lines, ...agentLines(src)];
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
