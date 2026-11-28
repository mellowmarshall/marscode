/**
 * The rules one CI run is held to (PLAYBOOK §14), in order, each a FAIL: its selection (ci_unselected), its suites
 * measured by runlog (ci_unmeasured), suites outside the selection (ci_unselected), suites open with no work
 * (ci_unmeasured), and suites run one after another (ci_serial). Messages keep the legacy queue's Python formatting.
 */
import { CiRun, expectedSelection, type SuiteEvent } from "./ciRunJudgeRecord.ts";

const MIN_SAVING = 10.0;
/** A suite open this long that used less CPU than this did no work inside its runlog: the work ran elsewhere. */
const IDLE_SPAN_S = 10.0;
const IDLE_CPU_S = 0.2;

export type RuleReason = "ci_unselected" | "ci_unmeasured" | "ci_serial";

export type RuleVerdict =
  | { readonly ok: true; readonly lines: ReadonlyArray<string> }
  | { readonly ok: false; readonly lines: ReadonlyArray<string>; readonly reason: RuleReason };

/** Python's `f"{x:.Nf}"`: an exact tie rounds to even (JS's toFixed rounds it up). */
export function pyFixed(x: number, digits: number): string {
  const scale = 10 ** digits;
  const scaled = x * scale;
  const floor = Math.floor(scaled);
  if (scaled - floor === 0.5 && scaled / scale === x) {
    const even = floor % 2 === 0 ? floor : floor + 1;
    return (even / scale).toFixed(digits);
  }
  return x.toFixed(digits);
}

/** Python's code-point order of two strings (JS's default order is by UTF-16 unit). */
export function codePointOrder(a: string, b: string): number {
  const ca = Array.from(a);
  const cb = Array.from(b);
  for (let i = 0; i < Math.min(ca.length, cb.length); i += 1) {
    const x = ca[i]?.codePointAt(0) ?? 0;
    const y = cb[i]?.codePointAt(0) ?? 0;
    if (x !== y) return x - y;
  }
  return ca.length - cb.length;
}

function pyTruthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object" && v !== null) return Object.keys(v).length > 0;
  return Boolean(v);
}

/** Python's str() of a JSON value, as the legacy judge printed a selection's reason. */
function pyStr(v: unknown, nested = false): string {
  if (typeof v === "string")
    return nested ? `'${v.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'` : v;
  if (typeof v === "boolean") return v ? "True" : "False";
  if (v === null) return "None";
  if (Array.isArray(v)) return `[${v.map((x) => pyStr(x, true)).join(", ")}]`;
  if (typeof v === "object") {
    const items = Object.entries(v).map(([k, x]) => `${pyStr(k, true)}: ${pyStr(x, true)}`);
    return `{${items.join(", ")}}`;
  }
  return String(v);
}

/** Suite spans plus incomplete (begin without end), failed, and status-less suite names, tracked per pid. */
function analyzeSuites(events: ReadonlyArray<SuiteEvent>): {
  readonly spans: Map<string, readonly [number, number]>;
  readonly completed: ReadonlySet<string>;
  readonly incomplete: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
  readonly noStatus: ReadonlyArray<string>;
} {
  const last = events.reduce((m, e) => Math.max(m, e.t ?? 0), events.length > 0 ? -Infinity : 0);
  const begun = new Map<string, { readonly name: string; readonly at: number }>();
  const out = new Map<string, readonly [number, number]>();
  const completed = new Set<string>();
  const failed = new Set<string>();
  const noStatus = new Set<string>();
  for (const { t, kind, name, pid, status } of events) {
    const at = t ?? 0;
    if (kind === "begin") {
      begun.set(pid, { name, at });
    } else {
      const b = begun.get(pid);
      if (b !== undefined) {
        begun.delete(pid);
        out.set(name, [b.at, at]);
      }
      if (status === "pass") completed.add(name);
      else if (status === "fail") failed.add(name);
      else noStatus.add(name);
    }
  }
  const incomplete = new Set<string>();
  for (const { name, at } of begun.values()) {
    if (!out.has(name)) out.set(name, [at, last]);
    incomplete.add(name);
  }
  return {
    spans: out,
    completed,
    incomplete: [...incomplete].toSorted(codePointOrder),
    failed: [...failed].toSorted(codePointOrder),
    noStatus: [...noStatus].toSorted(codePointOrder),
  };
}

/** Why the counted suites ran serially, or null. */
function serial(
  sp: ReadonlyMap<string, readonly [number, number]>,
  parallel: number,
): string | null {
  if (sp.size < 2) return null;
  const values = [...sp.values()];
  const times = values.map(([b, e]) => e - b);
  const total = times.reduce((s, x) => s + x, 0);
  const longest = Math.max(...times);
  const wall = Math.max(...values.map(([, e]) => e)) - Math.min(...values.map(([b]) => b));
  const ideal = Math.max(longest, total / Math.max(1, parallel));
  const could = total - ideal;
  const saved = total - wall;
  if (could >= MIN_SAVING && saved < could / 2) {
    return (
      `${sp.size} suites took ${pyFixed(total, 1)}s in sum and ${pyFixed(wall, 1)}s of wall time: they saved ` +
      `${pyFixed(saved, 1)}s of the ${pyFixed(could, 1)}s a run on ${parallel} workers could save (less than half)`
    );
  }
  return null;
}

/**
 * The verdict on RUN (its output's lines), held to PARALLEL workers, the selection EXPECT (ci.select's output as the
 * queue ran it) and ALWAYS (ci.always).
 */
export function judgeRun(
  run: CiRun,
  parallel: number,
  expect: string,
  always: ReadonlyArray<string>,
): RuleVerdict {
  const sel = run.sel;
  if (sel === null || "invalid" in sel) {
    const what =
      sel === null
        ? "no `ci-select:` line"
        : `a \`ci-select:\` line that is not the selection JSON: ${pyStr(sel.invalid)}`;
    return {
      ok: false,
      lines: [`ci-run: the CI printed ${what} (PLAYBOOK §14)`],
      reason: "ci_unselected",
    };
  }
  const expected = expectedSelection(expect);
  if (expected.want === null) {
    return {
      ok: false,
      lines: [`ci-run: ${expected.why} (PLAYBOOK §14)`],
      reason: "ci_unselected",
    };
  }
  const want = expected.want;
  const sameSuites =
    new Set(want.suites).size === new Set(sel.suites).size &&
    want.suites.every((s) => sel.suites.includes(s));
  if (!sameSuites || want.full !== sel.full) {
    const count = (s: { readonly full: boolean; readonly suites: ReadonlyArray<string> }) =>
      s.full ? "full" : String(s.suites.length);
    return {
      ok: false,
      lines: [
        `ci-run: the CI printed a selection (${count(sel)} suite(s)) that is not the one ci.select gives for this ` +
          `change (${count(want)} suite(s)): a CI runs what the declared selector selects`,
      ],
      reason: "ci_unselected",
    };
  }
  const reason = sel.reason ?? "";
  const out = [
    `ci-run: selection: {"full": ${sel.full ? "true" : "false"}, "suites": ${sel.suites.length}}` +
      (pyTruthy(reason) ? ` (${pyStr(reason)})` : ""),
  ];
  if (run.foreign.length > 0) {
    return {
      ok: false,
      lines: [
        ...out,
        `ci-run: suite line(s) not written by runlog --ci-suite: ${run.foreign.slice(0, 3).join("; ")}: a CI runs ` +
          "each suite through runlog, which alone reports them",
      ],
      reason: "ci_unmeasured",
    };
  }
  if (run.events.length === 0) {
    return {
      ok: false,
      lines: [
        ...out,
        "ci-run: the CI measured no suite through runlog, so its parallelism is not measured",
      ],
      reason: "ci_unmeasured",
    };
  }
  const { spans: sp, completed, incomplete, failed, noStatus } = analyzeSuites(run.events);
  if (incomplete.length > 0) {
    return {
      ok: false,
      lines: [
        ...out,
        `ci-run: suite(s) began without completing: ${incomplete.slice(0, 8).join(", ")}`,
      ],
      reason: "ci_unmeasured",
    };
  }
  if (failed.length > 0) {
    return {
      ok: false,
      lines: [...out, `ci-run: suite(s) reported failure: ${failed.slice(0, 8).join(", ")}`],
      reason: "ci_unmeasured",
    };
  }
  if (noStatus.length > 0) {
    return {
      ok: false,
      lines: [
        ...out,
        `ci-run: suite(s) ended without pass status: ${noStatus.slice(0, 8).join(", ")}`,
      ],
      reason: "ci_unmeasured",
    };
  }
  const allowed = new Set([...sel.suites, ...always]);
  const stray = [...sp.keys()].filter((n) => !allowed.has(n)).toSorted(codePointOrder);
  if (stray.length > 0 && !sel.full) {
    return {
      ok: false,
      lines: [
        ...out,
        `ci-run: suite(s) outside the selection and ci.always ran: ${stray.slice(0, 8).join(", ")}`,
      ],
      reason: "ci_unselected",
    };
  }
  if (!sel.full && sel.suites.length > 0) {
    const missing = sel.suites.filter((n) => !completed.has(n)).toSorted(codePointOrder);
    if (missing.length > 0) {
      return {
        ok: false,
        lines: [
          ...out,
          `ci-run: selected suite(s) did not complete: ${missing.slice(0, 8).join(", ")}`,
        ],
        reason: "ci_unselected",
      };
    }
  }
  if (run.events.some((e) => e.t === null)) {
    // MarsCode only: output with no stage times cannot show how long a suite ran, so neither rule below is measured.
    return {
      ok: false,
      lines: [
        ...out,
        "ci-run: the CI output carries no stage times, so its parallelism is not measured",
      ],
      reason: "ci_unmeasured",
    };
  }
  const alwaysSet = new Set(always);
  const counted = new Map([...sp].filter(([n]) => !alwaysSet.has(n)));
  const idle = [...counted]
    .filter(([n, [b, e]]) => {
      const cpu = run.cpu.get(n);
      return e - b >= IDLE_SPAN_S && cpu !== undefined && cpu < IDLE_CPU_S;
    })
    .map(
      ([n, [b, e]]) =>
        `${n} (${pyFixed(e - b, 0)}s open, ${pyFixed(run.cpu.get(n) ?? 0, 2)}s of CPU)`,
    );
  if (idle.length > 0) {
    return {
      ok: false,
      lines: [
        ...out,
        `ci-run: suite(s) open with no work inside them: ${idle.slice(0, 4).join(", ")}: a suite's work runs ` +
          "inside its runlog",
      ],
      reason: "ci_unmeasured",
    };
  }
  const why = serial(counted, parallel);
  if (why !== null) {
    return { ok: false, lines: [...out, `ci-run: serial: ${why}`], reason: "ci_serial" };
  }
  return {
    ok: true,
    lines: [...out, `ci-run: ${counted.size} suite(s) measured, parallel and within the selection`],
  };
}
