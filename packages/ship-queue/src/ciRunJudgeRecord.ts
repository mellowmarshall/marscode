/**
 * One CI run's output as the judge reads it (PLAYBOOK §14). A stage line is `  +SSSS.sss | <text>`: when the output
 * holds any, only they are the CI's lines (the rest is the queue's own); output with none is the CI's line by line,
 * with no times.
 */

const STAGE_LINE = /^ {2}\+ *(\d+\.\d{3}) \| (.*)$/;
const LINE = /^(ci-suite|ci-select):\s?(.*)$/;
/** runlog --ci-suite's own line: its own pid, the suite's CPU seconds at the end. */
const SUITE =
  /^(begin|end)\s+(.+?)(?:\s+(pass|fail))?\s+pid=(\d+)(?:\s+cpu=([0-9.]+))?\s+by=runlog\s*$/;

/** A selection as the CI and ci.select print it: `{"suites": [names], "full": bool, ...}`. */
export interface Selection {
  readonly suites: ReadonlyArray<string>;
  readonly full: boolean;
  readonly [key: string]: unknown;
}

/** One suite event: its stage time (null when the output carries no times), begin or end, suite name, pid, and end status. */
export interface SuiteEvent {
  readonly t: number | null;
  readonly kind: "begin" | "end";
  readonly name: string;
  readonly pid: string;
  readonly status?: "pass" | "fail" | undefined;
}

/** The first N code points of TEXT (a Python slice of a str). */
export function codePoints(text: string, n: number): string {
  return Array.from(text).slice(0, n).join("");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** DATA as a selection, or null. */
export function selection(data: unknown): Selection | null {
  if (!isRecord(data) || typeof data.full !== "boolean" || !Array.isArray(data.suites)) return null;
  if (!data.suites.every((x) => typeof x === "string" && x.trim() !== "")) return null;
  return data as unknown as Selection;
}

function parseJson(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** [(stage time or null, text)] of the CI's own lines in OUTPUT. */
export function stageLines(output: string): ReadonlyArray<readonly [number | null, string]> {
  const raw = output.split("\n").map((l) => l.replace(/\r+$/, ""));
  const stamped: Array<readonly [number | null, string]> = [];
  for (const l of raw) {
    const m = STAGE_LINE.exec(l);
    if (m) stamped.push([Number(m[1]), m[2] ?? ""]);
  }
  if (stamped.length > 0) return stamped;
  return raw.map((l) => [null, l] as const);
}

/** A cpu= value as Python's float() reads it; null where float() raises. */
function cpuSeconds(text: string): number | null {
  return /^(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : null;
}

interface SuiteLine {
  readonly t: number | null;
  readonly kind: "begin" | "end";
  readonly name: string;
  readonly status?: "pass" | "fail" | undefined;
  readonly pid: string;
  readonly text: string;
}

/** What one run's lines say. A `ci-select:` selection that is not one is kept as `{invalid}`. */
export class CiRun {
  sel: Selection | { readonly invalid: unknown } | null = null;
  readonly foreign: string[] = [];
  readonly cpu = new Map<string, number>();
  readonly events: ReadonlyArray<SuiteEvent> = [];
  /** The judge's own fault reading the lines (`Kind: message`): the run gets no verdict but `ci_judge_error`. */
  readonly fault: string | null = null;

  constructor(lines: ReadonlyArray<readonly [number | null, string]>) {
    const suiteLines: SuiteLine[] = [];
    for (const [t, text] of lines) {
      const m = LINE.exec(text);
      if (!m) continue;
      const body = m[2] ?? "";
      if (m[1] === "ci-select") {
        const parsed = parseJson(body);
        this.sel = (parsed.ok ? selection(parsed.value) : null) ?? {
          invalid: codePoints(body, 200),
        };
        continue;
      }
      const s = SUITE.exec(body);
      if (s) {
        const kind = s[1] === "begin" ? "begin" : "end";
        const name = s[2] ?? "";
        const status = s[3] === "pass" ? "pass" : s[3] === "fail" ? "fail" : undefined;
        suiteLines.push({ t, kind, name, status, pid: String(BigInt(s[4] ?? "0")), text });
        if (kind === "end" && s[5]) {
          const cpu = cpuSeconds(s[5]);
          if (cpu === null) {
            this.fault = `ValueError: could not convert string to float: '${s[5]}'`;
            return;
          }
          this.cpu.set(name, cpu);
        }
      } else {
        this.foreign.push(`${codePoints(text, 120)} (not in runlog's form)`);
      }
    }
    this.events = this.pair(suiteLines);
  }

  /** The events of the suite lines one runlog wrote: per pid one begin and one end, of one name. */
  private pair(lines: ReadonlyArray<SuiteLine>): ReadonlyArray<SuiteEvent> {
    const byPid = new Map<string, SuiteLine[]>();
    for (const item of lines) {
      const group = byPid.get(item.pid);
      if (group) group.push(item);
      else byPid.set(item.pid, [item]);
    }
    const events: SuiteEvent[] = [];
    for (const items of byPid.values()) {
      const begins = items.filter((x) => x.kind === "begin");
      const ends = items.filter((x) => x.kind === "end");
      let why = "";
      if (begins.length > 1 || ends.length > 1 || new Set(items.map((x) => x.name)).size > 1) {
        why = "one runlog wrote more than one begin, end or suite name";
      } else if (begins.length === 0) {
        why = "an end with no begin from the same runlog";
      }
      if (why) {
        this.foreign.push(...items.map((x) => `${codePoints(x.text, 100)} (${why})`));
        continue;
      }
      events.push(
        ...items.map((x) => ({
          t: x.t,
          kind: x.kind,
          name: x.name,
          pid: x.pid,
          ...(x.status !== undefined ? { status: x.status } : {}),
        })),
      );
    }
    return events.toSorted(compareEvents);
  }
}

/** Python's tuple order on (time, kind, name). */
function compareEvents(a: SuiteEvent, b: SuiteEvent): number {
  const ta = a.t ?? 0;
  const tb = b.t ?? 0;
  if (ta !== tb) return ta < tb ? -1 : 1;
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return 0;
}

const PY_LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;

/** The selection the queue computed by running ci.select itself (its whole output, or its last line), or why none. */
export function expectedSelection(
  text: string,
): { readonly want: Selection; readonly why: "" } | { readonly want: null; readonly why: string } {
  const trimmed = text.trim();
  const lines = trimmed ? trimmed.split(PY_LINE_BREAK) : [];
  for (const cand of [trimmed, ...lines.slice(-1)]) {
    const parsed = parseJson(cand);
    if (!parsed.ok) continue;
    const got = selection(parsed.value);
    if (got !== null) return { want: got, why: "" };
  }
  return { want: null, why: "the declared ci.select printed no selection when the queue ran it" };
}
