// check:changed (the ship queue's ship_ci) names its PLAYBOOK §15 tier and fails past its
// wall-time bound. Tier 3 work (browser E2E, full suites) is CI's. Raising a bound is a loosening
// whose change states why.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export interface Tier {
  readonly name: string;
  readonly scope: string;
  readonly boundSeconds: number;
}

export const tiers = {
  // Checks scoped to the changed files and the packages they affect.
  static: {
    name: "Tier 1",
    scope: "format, lint, generated code, unused patches, typecheck of the affected packages",
    boundSeconds: 60,
  },
  // knip walks the whole workspace graph (21-85 s on the CI hosts), and the tests beside the
  // changed files include the server's stateful suites (SQLite, git, processes).
  heavy: {
    name: "Tier 2",
    scope: "Tier 1 checks plus knip's workspace passes and the tests beside the changed files",
    boundSeconds: 180,
  },
} as const satisfies Record<string, Tier>;

export const selectTier = (steps: { readonly knip: boolean; readonly tests: boolean }): Tier =>
  steps.knip || steps.tests ? tiers.heavy : tiers.static;

export const tierLine = (tier: Tier) =>
  `check:changed tier: ${tier.name} (${tier.scope}), bound ${tier.boundSeconds}s wall time`;

export const boundVerdict = (tier: Tier, elapsedSeconds: number) => {
  const elapsed = `${elapsedSeconds.toFixed(1)}s`;
  return elapsedSeconds > tier.boundSeconds
    ? {
        ok: false,
        line:
          `  FAIL  ${tier.name} bound exceeded: the run took ${elapsed}, over its ${tier.boundSeconds}s bound. ` +
          "Find the slow step in the times above and make it faster, or split the change.",
      }
    : {
        ok: true,
        line: `  ${tier.name} within bound: ${elapsed} of ${tier.boundSeconds}s`,
      };
};

// Astro's typecheck rewrites its declarations in the checkout until that write moves out of it.
// Drift in these alone leaves the pass uncached; drift in any other checked input fails the run.
const knownToolOutputs = /^apps\/marketing\/\.astro\//;

export const changedInputs = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file))
    .toSorted();

export const driftVerdict = (changed: ReadonlyArray<string>) => {
  const named = (files: ReadonlyArray<string>) =>
    files.slice(0, 10).join(", ") + (files.length > 10 ? `, and ${files.length - 10} more` : "");
  const unexpected = changed.filter((file) => !knownToolOutputs.test(file));
  if (unexpected.length > 0 || changed.length === 0) {
    return {
      ok: false,
      line:
        `  FAIL  checked inputs changed during the run: ${named(unexpected) || "the input key"}. ` +
        "A check wrote into a file check:changed reads, or the tree was edited while it ran. " +
        "Move that output out of the checked inputs, or rerun on an unchanged tree.",
    };
  }
  return {
    ok: true,
    line: `  pass not cached: known tool outputs changed during the run: ${named(changed)}`,
  };
};

// The run's verdict: the steps, its tier bound, and whether its inputs held still. `changed` is
// undefined when the steps failed (the inputs are not rechecked) or the input key held.
export const runVerdict = (input: {
  readonly tier: Tier;
  readonly passed: boolean;
  readonly elapsedSeconds: number;
  readonly changed: ReadonlyArray<string> | undefined;
}) => {
  const bound = boundVerdict(input.tier, input.elapsedSeconds);
  const drift = input.changed && driftVerdict(input.changed);
  return {
    ok: input.passed && bound.ok && drift?.ok !== false,
    cache: input.passed && bound.ok && drift === undefined,
    lines: [bound.line, ...(drift ? [drift.line] : [])],
  };
};

export const typecheckBreakdownSeconds = 30;

const ansi = /\u001b\[[0-9;]*m/g;

// Vite+ prints only the stage total. Its cache records each task's duration, and a cached rerun
// with -v prints it per task, so the breakdown costs one replay, not a second typecheck.
export const parseTaskSeconds = (verbose: string) => {
  const tasks: Array<{ readonly name: string; readonly dir: string; readonly seconds: number }> =
    [];
  let current: { name: string; dir: string } | undefined;
  for (const line of verbose.replace(ansi, "").split("\n")) {
    const task = /^\s*\[\d+\]\s+(\S+?)#typecheck:\s+~?\/?(\S*)\$/.exec(line);
    if (task) {
      current = { name: task[1]!, dir: task[2]! };
      continue;
    }
    // Vite+ prints "732ms", "2.18s", or with minutes "1m 5.2s".
    const saved = /Cache hit .*?- (?:(\d+)m\s*)?([\d.]+)(ms|s) saved/.exec(line);
    if (current && saved) {
      const value = Number(saved[2]) / (saved[3] === "ms" ? 1000 : 1);
      tasks.push({ ...current, seconds: Number(saved[1] ?? 0) * 60 + value });
      current = undefined;
    }
  }
  return tasks;
};

// Packages the run replayed from cache took no time in it.
export const parseCacheHitDirs = (output: string) =>
  new Set(
    output
      .replace(ansi, "")
      .split("\n")
      .flatMap((line) => {
        const hit = /^~?\/?(\S*)\$ .*cache hit/.exec(line);
        return hit ? [hit[1]!] : [];
      }),
  );

export const formatBreakdown = (
  tasks: ReturnType<typeof parseTaskSeconds>,
  cacheHitDirs: ReadonlySet<string>,
) => {
  const ran = tasks.filter((task) => !cacheHitDirs.has(task.dir));
  const lines = ran
    .toSorted((a, b) => b.seconds - a.seconds)
    .map((task) => `  ${task.seconds.toFixed(1).padStart(6)}s  ${task.name}`);
  const replayed = tasks.length - ran.length;
  return [
    `typecheck per-package wall time (over ${typecheckBreakdownSeconds}s; slowest first):`,
    ...lines,
    ...(replayed > 0 ? [`  ${replayed} packages replayed from cache`] : []),
  ].join("\n");
};

// Runs the typecheck; when it passes after more than 30 s, appends the per-package breakdown.
export const withTypecheckBreakdown = Effect.fn("checkChanged.withTypecheckBreakdown")(function* <
  R,
>(
  vp: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>,
  args: ReadonlyArray<string>,
) {
  const started = yield* Clock.currentTimeMillis;
  const result = yield* vp(args);
  const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
  if (seconds <= typecheckBreakdownSeconds) return result;
  if (!result.ok) {
    return {
      ...result,
      output: `${result.output}\ntypecheck per-package wall time skipped: the typecheck failed`,
    };
  }
  const replay = yield* vp(["run", "-v", ...args.slice(1)]);
  const tasks = parseTaskSeconds(replay.output);
  const breakdown =
    tasks.length > 0
      ? formatBreakdown(tasks, parseCacheHitDirs(result.output))
      : "typecheck per-package wall time unavailable: the cached replay listed no task times";
  return { ...result, output: `${result.output.trimEnd()}\n${breakdown}` };
});
