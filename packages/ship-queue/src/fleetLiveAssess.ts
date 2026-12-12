// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- The live fleet check's memory, page, incident notes and report under `<queue root>/live`.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  checkName,
  clip,
  parseCheckResults,
  problemKey,
  provisionProblems,
  readText,
  repoProblems,
  splitLines,
  type LiveCheckStatus,
  type LiveProblem,
  type LiveRepoState,
} from "./fleetLiveFindings.ts";

/** A known problem is forgotten after this many verified runs without it. */
export const FORGET_RUNS = 3;
/** The most problem lines one page carries. */
const PAGE_LINES = 12;
/**
 * The mark an incident responder looks for on an issue and its comments: `SHIP_QUEUE_LIVE_ISSUE_MARK`
 * names the one this host's responder reads, else this default.
 */
export const DEFAULT_ISSUE_MARK = "<!-- ship-queue-live -->";
const RANK: Readonly<Record<string, number>> = { PASS: 0, FAIL: 1, UNPROVEN: 2 };

export interface IssueNote {
  readonly action: "open" | "back";
  readonly condition: string;
  readonly title?: string | undefined;
  readonly body: string;
}

interface TrackedIssue {
  readonly condition: string;
  readonly keys: ReadonlyArray<string>;
}

const pad = (n: number) => String(n).padStart(2, "0");

function tzOffset(d: Date, colon: boolean): string {
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  return `${off >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}${colon ? ":" : ""}${pad(abs % 60)}`;
}

function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function localTime(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** `%Y-%m-%dT%H:%M:%S%z` in local time. */
export function localStamp(ms: number): string {
  const d = new Date(ms);
  return `${localDate(d)}T${localTime(d)}${tzOffset(d, false)}`;
}

/** `date -Iseconds`: local time with a `+HH:MM` offset. */
export function isoSeconds(ms: number): string {
  const d = new Date(ms);
  return `${localDate(d)}T${localTime(d)}${tzOffset(d, true)}`;
}

/** `%Y-%m-%d %H:%M %Z` in local time. */
function pageStamp(ms: number): string {
  const d = new Date(ms);
  const zone =
    new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
      .formatToParts(d)
      .find((p) => p.type === "timeZoneName")?.value ?? "";
  return `${localDate(d)} ${localTime(d).slice(0, 5)} ${zone}`.trimEnd();
}

/** JSON as Python's `json.dumps(value, indent=n)` writes it: every non-ASCII character escaped. */
export function pyJson(value: unknown, indent: number): string {
  return JSON.stringify(value, null, indent).replace(
    /[\u0080-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Writes a whole file through a temporary name, so a reader never sees half of it. */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}`;
  NodeFS.writeFileSync(tmp, text);
  NodeFS.renameSync(tmp, path);
}

export function loadJson(path: string): unknown {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function removeFile(path: string): void {
  NodeFS.rmSync(path, { force: true });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function loadIssueNotes(path: string): IssueNote[] {
  const raw = loadJson(path);
  return Array.isArray(raw) ? raw.filter(isRecord).map((n) => n as unknown as IssueNote) : [];
}

/** Code-point order, as Python sorts strings. */
function byCodePoint(a: string, b: string): number {
  const ca = Array.from(a);
  const cb = Array.from(b);
  for (let i = 0; i < Math.min(ca.length, cb.length); i += 1) {
    const d = (ca[i]?.codePointAt(0) ?? 0) - (cb[i]?.codePointAt(0) ?? 0);
    if (d !== 0) return d;
  }
  return ca.length - cb.length;
}

function compose(
  host: string,
  items: ReadonlyArray<LiveProblem>,
  fresh: ReadonlySet<string>,
  report: string,
  nowMs: number,
): string {
  const ordered = [
    ...items.filter((i) => fresh.has(i.key)),
    ...items.filter((i) => !fresh.has(i.key)),
  ];
  const lines = [
    `Fleet check on ${host}, ${pageStamp(nowMs)}: ${items.length} problem(s), ${fresh.size} new.`,
    ...ordered.slice(0, PAGE_LINES).map((i) => clip((fresh.has(i.key) ? "NEW " : "") + i.text)),
  ];
  if (ordered.length > PAGE_LINES)
    lines.push(`(+${ordered.length - PAGE_LINES} more in ${report})`);
  lines.push(`Report: ${report}`);
  return `${lines.join("\n")}\n`;
}

/** True when the check that produces `k` looked cleanly enough to count `k`'s absence. */
function canAge(
  k: string,
  repoState: ReadonlyMap<string, LiveRepoState>,
  checkState: ReadonlyMap<string, LiveCheckStatus>,
  provOk: boolean,
): boolean {
  if (k.startsWith("provision: ")) return provOk;
  const at = k.indexOf(": ");
  const repo = at < 0 ? k : k.slice(0, at);
  const rest = at < 0 ? "" : k.slice(at + 2);
  const state = repoState.get(repo);
  if (state === undefined || state === "pass" || state === "skip") return true;
  if (state === "error") return false;
  if (rest === "did not finish") return state === "fail";
  const space = rest.indexOf(" ");
  const check = problemKey(checkName(space < 0 ? "" : rest.slice(space + 1)));
  const seen = checkState.get(`${repo}\t${check}`);
  return seen === "PASS" || seen === "FAIL";
}

/** Queues the open and back incident notes in `d/issue.pending`. */
function queueIssues(input: {
  readonly d: string;
  readonly host: string;
  readonly at: string;
  readonly page: string | null;
  readonly items: ReadonlyArray<LiveProblem>;
  readonly fresh: ReadonlySet<string>;
  readonly known: ReadonlyMap<string, number>;
  readonly mark: string;
}): void {
  const { d, host, at, page, items, fresh, known, mark } = input;
  const rawTracked = loadJson(NodePath.join(d, "issues.json"));
  const tracked = Array.isArray(rawTracked) ? rawTracked.filter(isRecord) : [];
  let pending = loadIssueNotes(NodePath.join(d, "issue.pending"));
  let kept: TrackedIssue[] = [];
  for (const entry of tracked) {
    const keys = Array.isArray(entry.keys) ? entry.keys.map(String) : [];
    // Resolved only once every key has aged out of the memory: a check that could not look
    // never resolves an open incident.
    if (keys.some((k) => known.has(k))) {
      kept.push(entry as unknown as TrackedIssue);
      continue;
    }
    const condition = String(entry.condition);
    pending = pending.filter((p) => p.condition !== condition);
    pending.push({
      action: "back",
      condition,
      body: `Back at ${at}: Fleet check on ${host}: resolved (seen by ship-queue live).\n${mark}\n`,
    });
  }
  if (page && fresh.size > 0) {
    const keys = [...fresh].toSorted(byCodePoint);
    const condition = `fleet_live_${NodeCrypto.createHash("sha256").update(keys.join("\n")).digest("hex").slice(0, 8)}`;
    const first = items.find((i) => fresh.has(i.key))?.text ?? items[0]?.text ?? "";
    const lead = clip(`[production] Fleet check on ${host}: ${first}`, 180 - condition.length);
    const body = `${page.trimEnd()}\n\nCondition: \`${condition}\`\nEnvironment: \`production\`\n${mark}\n`;
    kept = [...kept.filter((e) => e.condition !== condition), { condition, keys }];
    pending = pending.filter((p) => p.condition !== condition);
    pending.push({ action: "open", condition, title: `${lead} (${condition})`, body });
  }
  writeAtomic(NodePath.join(d, "issues.json"), `${pyJson(kept, 1)}\n`);
  if (pending.length > 0) writeAtomic(NodePath.join(d, "issue.pending"), `${pyJson(pending, 1)}\n`);
  else removeFile(NodePath.join(d, "issue.pending"));
}

function readRepoRun(rdir: string, name: string): { readonly rc: number; readonly out: string } {
  const rcText = readText(NodePath.join(rdir, `${name}.rc`));
  const out = readText(NodePath.join(rdir, `${name}.out`));
  const trimmed = rcText?.trim() || "1";
  if (rcText === null || out === null || !/^[+-]?\d+$/.test(trimmed)) {
    return { rc: 1, out: "no output was kept" };
  }
  return { rc: Number.parseInt(trimmed, 10), out };
}

/**
 * Reads each repo's run in `d/repos` and the provision log; writes `state.json`, the page (`pending`),
 * the incident notes (`issue.pending`) and the memory (`known.json`). Returns the line it prints.
 */
export function assessLive(
  d: string,
  host: string,
  provisionLog: string,
  nowMs: number,
  mark = DEFAULT_ISSUE_MARK,
): string {
  const rdir = NodePath.join(d, "repos");
  let names: string[] = [];
  try {
    names = NodeFS.readdirSync(rdir).toSorted(byCodePoint);
  } catch {
    names = [];
  }
  const repos: Array<Record<string, unknown>> = [];
  const items: LiveProblem[] = [];
  const checkState = new Map<string, LiveCheckStatus>();
  const repoState = new Map<string, LiveRepoState>();
  for (const file of names) {
    if (!file.endsWith(".rc")) continue;
    const name = file.slice(0, -3);
    const { rc, out } = readRepoRun(rdir, name);
    const { state, problems } = repoProblems(name, out, rc);
    for (const { status, text } of parseCheckResults(out)) {
      const ck = `${name}\t${problemKey(checkName(text))}`;
      if ((RANK[status] ?? -1) > (RANK[checkState.get(ck) ?? ""] ?? -1)) checkState.set(ck, status);
    }
    const lines = splitLines(out);
    const refLine = lines.find((ln) => ln.startsWith("REF "));
    const ref = refLine === undefined ? null : refLine.slice(refLine.indexOf(" ") + 1);
    const skipLine =
      state === "skip" ? lines.slice(0, 2).find((ln) => ln.startsWith("SKIP ")) : undefined;
    repos.push({
      name,
      state,
      ref,
      skip: skipLine === undefined ? null : skipLine.slice(5),
      problems: problems.map((i) => i.text),
    });
    repoState.set(name, state);
    items.push(...problems);
  }
  const { prov, problems: provFound } = provisionProblems(provisionLog, nowMs);
  items.push(...provFound);
  const provision =
    prov.log === null
      ? { log: null, problems: [] }
      : {
          log: prov.log,
          job: prov.job,
          exit: prov.exit ?? null,
          problems: provFound.map((i) => i.text),
        };

  // known: key -> verified runs since it was last seen.
  const mem = loadJson(NodePath.join(d, "known.json"));
  const knownRaw = isRecord(mem) && isRecord(mem.known) ? mem.known : {};
  const now = new Set(items.map((i) => i.key));
  const fresh = new Set([...now].filter((k) => !Object.hasOwn(knownRaw, k)));
  const provOk = Boolean(prov.log) && prov.exit !== null && prov.exit !== undefined;
  const known = new Map<string, number>();
  for (const [k, raw] of Object.entries(knownRaw)) {
    const n = typeof raw === "number" ? raw : 0;
    known.set(k, now.has(k) ? 0 : canAge(k, repoState, checkState, provOk) ? n + 1 : n);
  }
  for (const k of fresh) known.set(k, 0);
  for (const [k, n] of known) if (n >= FORGET_RUNS) known.delete(k);

  const report = NodePath.join(d, "report.json");
  const page = fresh.size > 0 ? compose(host, items, fresh, report, nowMs) : null;
  if (page) writeAtomic(NodePath.join(d, "pending"), page);
  const at = localStamp(nowMs);
  queueIssues({ d, host, at, page, items, fresh, known, mark });
  writeAtomic(
    NodePath.join(d, "known.json"),
    `${pyJson({ known: Object.fromEntries(known) }, 1)}\n`,
  );
  const state = {
    schema: 1,
    at,
    host,
    repos,
    provision,
    problems: items.map((i) => i.text),
    paged_now: Boolean(page),
  };
  writeAtomic(NodePath.join(d, "state.json"), `${pyJson(state, 1)}\n`);
  return `${items.length} problem(s), ${fresh.size} new; ${page ? "a page is due" : "no page"}\n`;
}

function lastLine(path: string): string | null {
  const text = readText(path);
  if (text === null) return null;
  const lines = splitLines(text)
    .map((ln) => ln.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? null;
}

function fileMtimeMs(path: string): number | null {
  try {
    return NodeFS.statSync(path).isFile() ? NodeFS.statSync(path).mtimeMs : null;
  } catch {
    return null;
  }
}

/** Writes `d/report.json`: `state.json` with the page's and the incident notes' state. */
export function writeLiveReport(d: string): void {
  const loaded = loadJson(NodePath.join(d, "state.json"));
  const state: Record<string, unknown> = isRecord(loaded)
    ? loaded
    : { schema: 1, at: null, repos: [], provision: { log: null }, problems: [] };
  const pendingAt = fileMtimeMs(NodePath.join(d, "pending"));
  const why = readText(NodePath.join(d, "pending.why"))?.trim() ?? null;
  state.page = {
    pending: pendingAt !== null,
    pending_since: pendingAt === null ? null : localStamp(pendingAt),
    unsent_why: pendingAt === null ? null : why,
    last_sent: lastLine(NodePath.join(d, "sent.log")),
  };
  const ipend = loadIssueNotes(NodePath.join(d, "issue.pending"));
  const iwhy = readText(NodePath.join(d, "issue.why"))?.trim() ?? null;
  state.issue = {
    pending: ipend.length,
    unsent_why: ipend.length > 0 ? iwhy : null,
    last_sent: lastLine(NodePath.join(d, "issue.log")),
  };
  writeAtomic(NodePath.join(d, "report.json"), `${pyJson(state, 2)}\n`);
}
