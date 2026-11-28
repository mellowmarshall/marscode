// @effect-diagnostics nodeBuiltinImport:off globalDate:off - The live fleet check's problems: one repo's `playbook check fleet --trigger full` output, and the newest provision log.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** One problem: what a page says, and the key that tells a new problem from a known one. */
export interface LiveProblem {
  readonly text: string;
  readonly key: string;
}

export type LiveRepoState = "pass" | "skip" | "fail" | "unproven" | "error";
export type LiveCheckStatus = "PASS" | "FAIL" | "UNPROVEN";

/** One result of the playbook's run: its status, `check: summary`, and its errors. */
export interface LiveCheckResult {
  readonly status: LiveCheckStatus;
  readonly text: string;
  readonly errors: ReadonlyArray<string>;
}

export interface LiveProvisionState {
  readonly log: string | null;
  readonly job?: string | undefined;
  readonly exit?: number | string | null | undefined;
}

// The playbook's full log: "STATUS check: summary", then "  error: ...".
const LOG_HEAD = /^(FAIL|UNPROVEN|PASS) (.+)$/;
// Its printed block, when the full log cannot be read: the status padded to 8.
const OUT_HEAD = /^(FAIL|UNPROVEN|PASS) +(.+)$/;
const OUT_SKIP = /^(files|fix|log): |^\(\+\d+ more in the log\)$/;
const FULL_LOG = /full log (\S+)$/;
// The provision lines that are failures; deploy-pending is a person's step, not one.
const PROVISION_BAD = /result=(failed|needs-admin|drift)/;
const PROVISION_TOOL = /^PROVISION host=(\S+) tool=(\S+) result=([a-z-]+)/;
const BAD_TOOL_RESULTS = new Set(["failed", "needs-admin", "drift"]);
/** A log that says `UPDATE start` and no exit line for this long died. */
export const UPDATE_MAX_MS = 7_200_000;
// What changes from run to run: uuids, ulids, shas and long ids, timestamps, durations.
const VOLATILE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9A-HJKMNP-TV-Z]{26}\b|\b[0-9a-fA-F]{12,}\b|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?|\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds?)\b/gi;
export const WIDTH = 200;

/** A problem's key: the text without what changes from run to run, never a name or a port. */
export function problemKey(text: string): string {
  return text.replace(VOLATILE, "#");
}

/** Printable ASCII only, trimmed, and cut to `width` with an ellipsis. */
export function clip(text: string, width = WIDTH): string {
  const printable = Array.from(text, (c) => (c >= " " && c <= "~" ? c : " "))
    .join("")
    .replace(/^ +| +$/g, "");
  return printable.length <= width ? printable : `${printable.slice(0, width - 3)}...`;
}

/** Lines as Python's `str.splitlines` gives them: no empty last line for a trailing newline. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A file as UTF-8 with undecodable bytes replaced, or null when it cannot be read. */
export function readText(path: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(
      NodeFS.readFileSync(path),
    );
  } catch {
    return null;
  }
}

/** Results from the playbook's full log when it can be read (every error), else from the printed blocks. */
export function parseCheckResults(out: string): LiveCheckResult[] {
  const outLines = splitLines(out);
  let path: string | undefined;
  for (let i = outLines.length - 1; i >= 0 && path === undefined; i -= 1) {
    path = FULL_LOG.exec(outLines[i] ?? "")?.[1];
  }
  const logText = path === undefined ? null : readText(path);
  const [lines, head, detail] =
    logText === null
      ? ([outLines, OUT_HEAD, "  "] as const)
      : ([splitLines(logText), LOG_HEAD, "  error: "] as const);
  const found: Array<{ status: LiveCheckStatus; text: string; errors: string[] }> = [];
  let cur: { status: LiveCheckStatus; text: string; errors: string[] } | null = null;
  for (const line of lines) {
    const m = head.exec(line);
    if (m) {
      cur = { status: m[1] as LiveCheckStatus, text: m[2] ?? "", errors: [] };
      found.push(cur);
    } else if (cur && line.startsWith(detail) && line.trim()) {
      const text = line.slice(detail.length).trim();
      if (!(detail === "  " && OUT_SKIP.test(text))) cur.errors.push(text);
    } else if (!line.startsWith("  ")) {
      cur = null;
    }
  }
  return found;
}

/** The check's name: the part of a result before `: `. */
export function checkName(text: string): string {
  const at = text.indexOf(": ");
  return at < 0 ? text : text.slice(0, at);
}

/** One repo's run: its state and its problems. */
export function repoProblems(
  name: string,
  out: string,
  rc: number,
): { readonly state: LiveRepoState; readonly problems: ReadonlyArray<LiveProblem> } {
  const lines = splitLines(out);
  if (rc === 2 && lines.slice(0, 2).some((ln) => ln.startsWith("SKIP "))) {
    return { state: "skip", problems: [] };
  }
  const items: LiveProblem[] = [];
  for (const { status, text, errors } of parseCheckResults(out)) {
    if (status === "PASS") continue;
    const check = checkName(text);
    if (check.startsWith("fleet") && errors.length > 0) {
      // A fleet finding is the problem: one each, so a new one is seen.
      for (const e of errors) {
        const line = `${name}: ${status} ${check}: ${e}`;
        items.push({ text: line, key: problemKey(line) });
      }
    } else {
      // Anything else keeps the fleet check from looking: one line, keyed by the check.
      items.push({ text: `${name}: ${status} ${text}`, key: `${name}: ${status} ${check}` });
    }
  }
  if (rc === 0) return { state: "pass", problems: [] };
  if ((rc === 1 || rc === 3) && items.length > 0) {
    return {
      state: rc === 1 ? "fail" : "unproven",
      problems: items.map((i) => ({ ...i, text: clip(i.text, 400) })),
    };
  }
  let last = "no output";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const ln = lines[i] ?? "";
    if (ln.trim() && !ln.startsWith("  ci doppler ")) {
      last = ln.trim();
      break;
    }
  }
  return {
    state: "error",
    problems: [
      {
        text: clip(`${name}: the check did not finish (exit ${rc}): ${last}`, 400),
        key: `${name}: did not finish`,
      },
    ],
  };
}

/** The newest provision log's problems; `nowMs` is the time a missing exit line is measured to. */
export function provisionProblems(
  path: string,
  nowMs: number,
): { readonly prov: LiveProvisionState; readonly problems: ReadonlyArray<LiveProblem> } {
  let mtimeMs: number;
  try {
    const st = NodeFS.statSync(path);
    if (!path || !st.isFile()) return { prov: { log: null }, problems: [] };
    mtimeMs = st.mtimeMs;
  } catch {
    return { prov: { log: null }, problems: [] };
  }
  const lines = splitLines(readText(path) ?? "");
  const job = NodePath.basename(NodePath.dirname(path));
  // Each tool is probed before install (needs-admin) and at the end (the verdict: ok or drift).
  const toolLast = new Map<string, string>();
  const toolAdmin = new Set<string>();
  for (const ln of lines) {
    const m = PROVISION_TOOL.exec(ln);
    if (!m) continue;
    const ht = `${m[1]}\t${m[2]}`;
    toolLast.set(ht, m[3] ?? "");
    if (m[3] === "needs-admin") toolAdmin.add(ht);
  }
  const items: LiveProblem[] = [];
  for (const ln of lines) {
    if (!(ln.startsWith("PROVISION ") && PROVISION_BAD.test(ln))) continue;
    const m = PROVISION_TOOL.exec(ln);
    if (m) {
      const ht = `${m[1]}\t${m[2]}`;
      if (
        !BAD_TOOL_RESULTS.has(toolLast.get(ht) ?? "") ||
        (m[3] === "drift" && toolAdmin.has(ht))
      ) {
        continue;
      }
    }
    const rest = `provision: ${ln.slice("PROVISION ".length)}`;
    items.push({ text: clip(rest, 400), key: problemKey(rest) });
  }
  const ends = lines.filter((ln) => ln.startsWith("UPDATE exit=")).map((ln) => ln.slice(12));
  const code = ends.length > 0 ? (ends[ends.length - 1] ?? null) : null;
  if (lines.includes("UPDATE start")) {
    if (code === null && nowMs - mtimeMs > UPDATE_MAX_MS) {
      items.push({
        text: `provision: the hosts update after job ${job} wrote no exit line (${path})`,
        key: "provision: no exit line",
      });
    } else if (
      code !== null &&
      code !== "0" &&
      items.length === 0 &&
      !lines.some((ln) => ln.startsWith("PROVISION ") && ln.includes("result=unreachable"))
    ) {
      let last = "no output";
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const ln = lines[i] ?? "";
        if (ln.trim() && !ln.startsWith("UPDATE ")) {
          last = ln;
          break;
        }
      }
      items.push({
        text: clip(`provision: the hosts update after job ${job} exited ${code}: ${last}`, 400),
        key: `provision: exited ${code}: ${problemKey(last)}`,
      });
    }
  }
  const exit = code && /^[0-9]+$/.test(code) ? Number.parseInt(code, 10) : code;
  return { prov: { log: path, job, exit }, problems: items };
}
