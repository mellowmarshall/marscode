// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Pure delegate-shell command parsing, process-tree filtering, and health verdict projection.
import * as NodePath from "node:path";

import type { ProcessTableRow, ProcessTreeIndex } from "./jobProcessLoad.ts";
import type { JobCernoVerdict } from "./types.ts";

const MIN_COMMAND_MATCH_LEN = 6;
const MAX_COMMAND_MATCH_LEN = 64;
const SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash"]);
const CERNO_BIN_NAMES = new Set(["cerno", "cerno-exec"]);

function firstTokenBasename(args: string | undefined, comm: string | undefined): string {
  const raw = args?.trim() ?? "";
  if (raw) {
    const first = raw.split(/\s+/u)[0] ?? "";
    if (first) return NodePath.basename(first);
  }
  return comm ? NodePath.basename(comm) : "";
}

export function isDelegateWrapperRow(row: ProcessTableRow): boolean {
  return firstTokenBasename(row.args, row.comm) === "cerno-bash-delegate";
}

function isCernoWatchRow(row: ProcessTableRow): boolean {
  const bin = firstTokenBasename(row.args, row.comm);
  if (!CERNO_BIN_NAMES.has(bin)) return false;
  const tokens = (row.args ?? "").trim().split(/\s+/u);
  const sub = tokens[1]?.toLowerCase() ?? "";
  return sub === "watch" || sub === "tail";
}

/**
 * Extracts the inner shell command from `cerno-bash-delegate <shell> [flags] -c <cmd>`
 * or `<shell> [flags] -c <cmd>`.
 */
export function extractShellInnerCommand(args: string | undefined): string | null {
  if (!args) return null;
  const trimmed = args.trim();
  if (!trimmed) return null;
  const matchFirst = /^(\S+)\s+(.*)$/u.exec(trimmed);
  if (!matchFirst) return null;
  const firstBin = NodePath.basename(matchFirst[1]!);
  let rest = matchFirst[2]!.trim();

  if (firstBin === "cerno-bash-delegate") {
    const matchShell = /^(\S+)\s+(.*)$/u.exec(rest);
    if (!matchShell) return null;
    const shellBin = NodePath.basename(matchShell[1]!);
    if (!SHELL_NAMES.has(shellBin)) return null;
    rest = matchShell[2]!.trim();
  } else if (!SHELL_NAMES.has(firstBin)) {
    return null;
  }

  for (let steps = 0; steps < 8; steps += 1) {
    const tokenMatch = /^(\S+)\s+(.*)$/u.exec(rest);
    if (!tokenMatch) return null;
    const tok = tokenMatch[1]!;
    const after = tokenMatch[2]!.trim();
    if (/^-[A-Za-z]*c$/u.test(tok)) {
      return after.length > 0 ? after : null;
    }
    if (tok === "--") return null;
    if (/^[-+][A-Za-z]*o$/u.test(tok)) {
      const optArg = /^\S+\s+(.*)$/u.exec(after);
      if (!optArg) return null;
      rest = optArg[1]!.trim();
      continue;
    }
    if (!tok.startsWith("-") && !tok.startsWith("+")) return null;
    rest = after;
  }
  return null;
}

function unwrapShellSnapshotEval(raw: string): string {
  if (!/(?:^|&&\s*)source\s+\S*shell-snapshots\//u.test(raw)) return raw;
  const evalMatch = /(?:^|&&\s*)eval\s+(.*)$/u.exec(raw);
  if (!evalMatch) return raw;
  let payload = evalMatch[1]!
    .trim()
    .replace(/\s*(?:\\?<\s*\/dev\/null\s*&&\s*)?pwd\s+-P\s*>\|.*$/u, "")
    .trim();
  if (payload.startsWith("'")) {
    const inner =
      payload.endsWith("'") && payload.length >= 2 ? payload.slice(1, -1) : payload.slice(1);
    return inner.replace(/'\\''/gu, "'");
  }
  if (payload.startsWith('"')) {
    const inner =
      payload.endsWith('"') && payload.length >= 2 ? payload.slice(1, -1) : payload.slice(1);
    return inner.replace(/\\(["\\$`])/gu, "$1");
  }
  return payload;
}

function normalizeShellCommand(raw: string): string {
  let text = unwrapShellSnapshotEval(raw).replace(/\s+/gu, " ").trim();
  while (/^(?:cd|rm\s+-f|mkdir\s+-p)\s+[^&;]+&&\s*/u.test(text)) {
    text = text.replace(/^(?:cd|rm\s+-f|mkdir\s+-p)\s+[^&;]+&&\s*/u, "");
  }
  return text.replace(/['"]/gu, "").replace(/\s+/gu, " ").trim();
}

export function commandPrefixesMatch(aRaw: string, bRaw: string): boolean {
  const a = normalizeShellCommand(aRaw);
  const b = normalizeShellCommand(bRaw);
  if (a.length < MIN_COMMAND_MATCH_LEN || b.length < MIN_COMMAND_MATCH_LEN) return false;
  const cmpLen = Math.min(MAX_COMMAND_MATCH_LEN, a.length, b.length);
  return a.slice(0, cmpLen) === b.slice(0, cmpLen);
}

export function collectSubtreeRows(index: ProcessTreeIndex, rootPid: number): ProcessTableRow[] {
  const out: ProcessTableRow[] = [];
  const seen = new Set<number>();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = index.byPid.get(pid);
    if (!row) continue;
    out.push(row);
    for (const child of index.childrenByPpid.get(pid) ?? []) stack.push(child);
  }
  return out;
}

export function findDelegateShellRoots(
  rows: ReadonlyArray<ProcessTableRow>,
  index: ProcessTreeIndex,
  liveCernoPids: ReadonlySet<number>,
): ReadonlyArray<{ readonly row: ProcessTableRow; readonly innerCommand: string }> {
  const out: Array<{ readonly row: ProcessTableRow; readonly innerCommand: string }> = [];
  for (const row of rows) {
    const innerCommand = extractShellInnerCommand(row.fullArgs ?? row.args);
    if (!innerCommand) continue;
    const parent = index.byPid.get(row.ppid);
    // Skip child monitor clone of `cerno-bash-delegate` and the real bash child spawned by it.
    if (parent && isDelegateWrapperRow(parent)) continue;
    const subtree = collectSubtreeRows(index, row.pid);
    if (subtree.some((r) => liveCernoPids.has(r.pid) || isCernoWatchRow(r))) continue;
    out.push({ row, innerCommand });
  }
  return out;
}

function formatIdleDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1_000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

export function buildDelegateVerdict(input: {
  readonly now: number;
  readonly cpuActive: boolean;
  readonly workerCpuPct: number;
  readonly idleMs: number;
  readonly idleThresholdMs: number;
  readonly stallThresholdMs: number;
  readonly allStopped: boolean;
  readonly anyUninterruptible: boolean;
  readonly processCount: number;
}): { readonly verdict: JobCernoVerdict; readonly semanticKey: string } {
  const checkedAt = new Date(input.now).toISOString();
  const procLabel = `${input.processCount} ${input.processCount === 1 ? "proc" : "procs"}`;
  const roundedCpu = Math.max(0, Math.round(input.workerCpuPct));

  let state = "RUNNING";
  let tone: NonNullable<JobCernoVerdict["tone"]> = "info";
  let pips: 1 | 2 | 3 | 4 = 3;
  let label = "Healthy";
  let hangLoop = false;
  let summary = `CPU active (${roundedCpu}%) · ${procLabel}`;

  if (input.allStopped) {
    state = "STOPPED";
    tone = "warning";
    pips = 1;
    label = "Stopped";
    summary = `Process stopped (T) · ${procLabel}`;
  } else if (input.cpuActive) {
    state = "RUNNING";
    tone = "info";
    pips = 3;
    label = "Healthy";
    summary = `CPU active (${roundedCpu}%) · ${procLabel}`;
  } else if (input.idleMs >= input.stallThresholdMs) {
    state = "IDLE";
    tone = "destructive";
    pips = 1;
    label = "Idle";
    hangLoop = true;
    summary = input.anyUninterruptible
      ? `Blocked I/O (D) · no CPU for ${formatIdleDuration(input.idleMs)}`
      : `No CPU for ${formatIdleDuration(input.idleMs)} · ${procLabel}`;
  } else if (input.idleMs >= input.idleThresholdMs) {
    state = "IDLE";
    tone = "warning";
    pips = 1;
    label = "Idle";
    summary = input.anyUninterruptible
      ? `Blocked I/O (D) · no CPU for ${formatIdleDuration(input.idleMs)}`
      : `No CPU for ${formatIdleDuration(input.idleMs)} · ${procLabel}`;
  } else {
    state = "RUNNING";
    tone = "neutral";
    pips = 2;
    label = "Quiet";
    summary = input.anyUninterruptible ? `Waiting on I/O · ${procLabel}` : `Waiting · ${procLabel}`;
  }

  const verdict: JobCernoVerdict = {
    checkedAt,
    state,
    tone,
    pips,
    label,
    outcome: "unknown",
    hangLoop,
    needsInput: false,
    serverReady: false,
    summary,
  };
  return {
    verdict,
    semanticKey: `${state}|${tone}|${pips}|${label}|${hangLoop ? 1 : 0}`,
  };
}
