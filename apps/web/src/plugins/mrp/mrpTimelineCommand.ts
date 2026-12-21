/** Finds MRP verbs, plus generic training/sync commands that name a run dir, in work-log shell commands. */
import type { WorkLogEntry } from "../../session-logic";
import { shellBasename, splitShellCommands, stripShellWrappers } from "./mrpShellWords";
import type { MrpRunSummary } from "./mrpTypes";

export type MrpTimelineVerb = "train" | "watch-metrics" | "card";

export interface MrpTimelineTarget {
  readonly verb: MrpTimelineVerb;
  readonly runHint: string | null;
  readonly cardHint: string | null;
  readonly onlyWhenMatched?: boolean;
}

const MAX_TARGETS = 3;
const PYTHON = /^python(\d+(\.\d+)?)?$/;
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X", "--check-hash-based-pycs"]);
const RUN_FLAGS = new Set(["--output-dir", "--output_dir", "-o", "--run-dir", "--run_dir"]);
const RUN_ID_FLAGS = new Set(["--run-id", "--run_id"]);
const CARD_FLAGS = new Set([
  "--run-card",
  "--model-card",
  "--data-card",
  "--card",
  "-R",
  "-M",
  "-D",
]);
const WATCH_VALUE_FLAGS = new Set([
  "--tail",
  "--interval",
  "--columns",
  "--graph-step-size",
  "--max-cell-width",
  "--max-columns",
]);
const GENERIC_RUN_FLAGS = new Set(
  ["output", "out", "run", "local", "log", "runs", "exp"].flatMap((p) => [
    `--${p}-dir`,
    `--${p}_dir`,
  ]),
);
const GENERIC_RUN_FLAG_LIST = [...GENERIC_RUN_FLAGS];
const TRAIN_LIKE = /train|pipeline|jepa|finetune/i;
const LOGICAL_PASS_SEGMENTS = new Set(["runs", "projects"]);
const CARD_SUBVERBS = new Set(["show", "inspect", "validate", "list", "diff"]);
const CARD_VALUE_FLAGS = new Set(["--format", "--output", "--field"]);

function normalizeHint(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value
    .replace(/\/+$/, "")
    .replace(/(^|\/)metrics\.jsonl$/, "")
    .replace(/\/+$/, "")
    .replace(/^\.\//, "");
  return trimmed.length > 0 && !trimmed.startsWith("$") ? trimmed : null;
}

function flagValue(args: ReadonlyArray<string>, i: number): [string, string | undefined, number] {
  const arg = args[i]!;
  const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
  if (eq > 0) return [arg.slice(0, eq), arg.slice(eq + 1), i];
  return [arg, args[i + 1], i + 1];
}

function parseTrain(args: ReadonlyArray<string>): MrpTimelineTarget {
  let runHint: string | null = null;
  let runIdHint: string | null = null;
  let cardHint: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i]!.startsWith("-")) continue;
    const [flag, value, next] = flagValue(args, i);
    if (RUN_FLAGS.has(flag)) runHint ??= normalizeHint(value);
    else if (RUN_ID_FLAGS.has(flag)) runIdHint ??= normalizeHint(value);
    else if (CARD_FLAGS.has(flag)) cardHint ??= normalizeHint(value);
    else continue;
    i = next;
  }
  return { verb: "train", runHint: runHint ?? runIdHint, cardHint };
}

function firstPositional(
  args: ReadonlyArray<string>,
  valueFlags: ReadonlySet<string>,
  skip: ReadonlySet<string> = new Set(),
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && valueFlags.has(arg)) i += 1;
      continue;
    }
    if (!skip.has(arg)) return arg;
  }
  return undefined;
}

function parseCard(args: ReadonlyArray<string>): MrpTimelineTarget {
  let cardHint: string | null = null;
  for (let i = 0; i < args.length && cardHint === null; i += 1) {
    if (!args[i]!.startsWith("-")) continue;
    const [flag, value] = flagValue(args, i);
    if (CARD_FLAGS.has(flag)) cardHint = normalizeHint(value);
  }
  cardHint ??= normalizeHint(firstPositional(args, CARD_VALUE_FLAGS, CARD_SUBVERBS));
  return { verb: "card", runHint: null, cardHint };
}

function isTrainLike(program: string, command: ReadonlyArray<string>): boolean {
  if (program === "torchrun" || program === "accelerate") return true;
  if (!PYTHON.test(program)) return false;
  const script = command.slice(1).find((arg) => !arg.startsWith("-"));
  return script !== undefined && TRAIN_LIKE.test(script);
}

/** A non-MRP command that names a run dir or `metrics.jsonl`; only shown once it matches a real run. */
function parseGenericRunCommand(
  program: string,
  command: ReadonlyArray<string>,
): MrpTimelineTarget | null {
  let hint: string | null = null;
  for (let i = 1; i < command.length && hint === null; i += 1) {
    const arg = command[i]!;
    if (arg === "metrics.jsonl" || arg.endsWith("/metrics.jsonl")) {
      hint = normalizeHint(arg);
      continue;
    }
    if (!arg.startsWith("--")) continue;
    const [flag, value, next] = flagValue(command, i);
    if (!GENERIC_RUN_FLAGS.has(flag)) continue;
    hint = normalizeHint(value);
    i = next;
  }
  if (hint === null) return null;
  return {
    verb: isTrainLike(program, command) ? "train" : "watch-metrics",
    runHint: hint,
    cardHint: null,
    onlyWhenMatched: true,
  };
}

/** Parses one simple command; returns null unless it invokes an MRP verb or names a run dir. */
function parseMrpInvocation(tokens: ReadonlyArray<string>): MrpTimelineTarget | null {
  const command = stripShellWrappers(tokens);
  const program = command[0] === undefined ? "" : shellBasename(command[0]);
  if (program === "bash" || program === "sh" || program === "zsh") {
    const script = command.find((token, i) => i > 1 && /^-\w*c$/.test(command[i - 1] ?? ""));
    return script === undefined ? null : (findMrpTargets(script)[0] ?? null);
  }
  let rest: ReadonlyArray<string>;
  if (program === "mrp-metrics") {
    rest = ["watch-metrics", ...command.slice(1)];
  } else if (program === "mrp") {
    rest = command.slice(1);
  } else if (PYTHON.test(program)) {
    let m = -1;
    for (let i = 1; i < command.length; i += 1) {
      const arg = command[i]!;
      if (arg === "-m") {
        m = i;
        break;
      }
      if (arg === "-c" || arg === "--" || !arg.startsWith("-")) break;
      if (!arg.includes("=") && PYTHON_VALUE_FLAGS.has(arg)) i += 1;
    }
    if (m < 0 || (command[m + 1] !== "mrp" && command[m + 1] !== "mrp.cli")) {
      return parseGenericRunCommand(program, command);
    }
    rest = command.slice(m + 2);
  } else return parseGenericRunCommand(program, command);
  const verbIndex = rest.findIndex((arg) => !arg.startsWith("-"));
  const verb = rest[verbIndex];
  const args = rest.slice(verbIndex + 1);
  if (verb === "train") return parseTrain(args);
  if (verb === "watch-metrics") {
    return {
      verb: "watch-metrics",
      runHint: normalizeHint(firstPositional(args, WATCH_VALUE_FLAGS)),
      cardHint: null,
    };
  }
  if (verb === "card" || verb === "cards") return parseCard(args);
  return null;
}

export function findMrpTargets(commandText: string): Array<MrpTimelineTarget> {
  if (
    !commandText.includes("mrp") &&
    !commandText.includes("metrics.jsonl") &&
    !GENERIC_RUN_FLAG_LIST.some((flag) => commandText.includes(flag))
  ) {
    return [];
  }
  const out: Array<MrpTimelineTarget> = [];
  for (const tokens of splitShellCommands(commandText)) {
    const target = parseMrpInvocation(tokens);
    if (target) out.push(target);
  }
  return out;
}

export function mrpTargetKey(target: MrpTimelineTarget): string {
  return `${target.verb}:${target.runHint ?? ""}:${target.cardHint ?? ""}`;
}

export function workEntriesMrpSummary(
  entries: ReadonlyArray<Pick<WorkLogEntry, "id" | "command" | "rawCommand">>,
): {
  readonly firstEntryId: string | null;
  readonly targets: Array<MrpTimelineTarget>;
} {
  const seen = new Set<string>();
  let firstEntryId: string | null = null;
  const explicit: Array<MrpTimelineTarget> = [];
  const matchedOnly: Array<MrpTimelineTarget> = [];
  for (const entry of entries) {
    const text = entry.rawCommand ?? entry.command;
    if (!text) continue;
    for (const target of findMrpTargets(text)) {
      const key = mrpTargetKey(target);
      if (seen.has(key)) continue;
      seen.add(key);
      firstEntryId ??= entry.id;
      if (target.onlyWhenMatched) {
        if (matchedOnly.length < MAX_TARGETS) matchedOnly.push(target);
      } else {
        explicit.push(target);
        if (explicit.length >= MAX_TARGETS) {
          return { firstEntryId, targets: explicit };
        }
      }
    }
  }
  return {
    firstEntryId,
    targets: [...explicit, ...matchedOnly].slice(0, MAX_TARGETS),
  };
}

export function workEntriesMrpTargets(
  entries: ReadonlyArray<Pick<WorkLogEntry, "command" | "rawCommand">>,
): Array<MrpTimelineTarget> {
  return workEntriesMrpSummary(entries.map((entry, idx) => ({ id: String(idx), ...entry })))
    .targets;
}

function latest(runs: ReadonlyArray<MrpRunSummary>): MrpRunSummary | null {
  let best: MrpRunSummary | null = null;
  for (const run of runs) if (best === null || run.updatedAtMs > best.updatedAtMs) best = run;
  return best;
}

function bestMatchingRun(candidates: ReadonlyArray<MrpRunSummary>): MrpRunSummary | null {
  if (candidates.length === 0) return null;
  const workspace = candidates.filter((r) => r.inWorkspace === true);
  const live = (list: ReadonlyArray<MrpRunSummary>) =>
    latest(list.filter((r) => r.status === "live"));
  return live(workspace) ?? live(candidates) ?? latest(workspace) ?? latest(candidates);
}

export function matchRunForHint(
  runs: ReadonlyArray<MrpRunSummary>,
  runHint: string | null,
): MrpRunSummary | null {
  if (runHint === null) return bestMatchingRun(runs);
  const hint = normalizeHint(runHint) ?? runHint;
  const base = shellBasename(hint);
  const logical = `/${hint
    .split("/")
    .filter((seg) => !LOGICAL_PASS_SEGMENTS.has(seg))
    .join("/")}`;
  return (
    bestMatchingRun(runs.filter((r) => r.runId === hint)) ??
    bestMatchingRun(runs.filter((r) => r.name === hint)) ??
    bestMatchingRun(
      runs.filter((r) => r.group !== null && logical.endsWith(`/${r.group}/${r.name}`)),
    ) ??
    bestMatchingRun(runs.filter((r) => r.name === base)) ??
    bestMatchingRun(
      runs.filter(
        (r) =>
          r.group !== null &&
          (r.group === hint ||
            logical.endsWith(`/${r.group}`) ||
            r.group === base ||
            r.group.endsWith(`/${base}`)),
      ),
    ) ??
    null
  );
}
