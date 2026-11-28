// check:changed's PLAYBOOK §14.3 breakdown of a slow typecheck. Vite+ prints only the stage total;
// its cache records each task's duration, and a cached rerun with -v prints it per task, so the
// breakdown costs one replay, not a second typecheck.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export const typecheckBreakdownSeconds = 30;

const ansi = /\u001b\[[0-9;]*m/g;

// A task with no recorded time (its cache entry was not written) keeps `seconds` undefined.
export const parseTaskSeconds = (verbose: string) => {
  const tasks: Array<{ name: string; dir: string; seconds: number | undefined }> = [];
  for (const line of verbose.replace(ansi, "").split("\n")) {
    const task = /^\s*\[\d+\]\s+(\S+?)#typecheck:\s+~?\/?(\S*)\$/.exec(line);
    if (task) {
      tasks.push({ name: task[1]!, dir: task[2]!, seconds: undefined });
      continue;
    }
    // Vite+ prints "732ms", "2.18s", or with minutes "1m 5.2s".
    const saved = /Cache hit .*?- (?:(\d+)m\s*)?([\d.]+)(ms|s) saved/.exec(line);
    const current = tasks.at(-1);
    if (current && current.seconds === undefined && saved) {
      const value = Number(saved[2]) / (saved[3] === "ms" ? 1000 : 1);
      current.seconds = Number(saved[1] ?? 0) * 60 + value;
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
  replaySeconds: number,
) => {
  const ran = tasks.filter((task) => !cacheHitDirs.has(task.dir));
  const timed = ran.flatMap((task) =>
    task.seconds === undefined ? [] : [{ name: task.name, seconds: task.seconds }],
  );
  const untimed = ran.filter((task) => task.seconds === undefined);
  const replayed = tasks.length - ran.length;
  return [
    `typecheck per-package wall time (over ${typecheckBreakdownSeconds}s; slowest first):`,
    ...timed
      .toSorted((a, b) => b.seconds - a.seconds)
      .map((task) => `  ${task.seconds.toFixed(1).padStart(6)}s  ${task.name}`),
    ...untimed.map((task) => `       ?   ${task.name}: not cached, no time recorded`),
    ...(replayed > 0 ? [`  ${replayed} packages replayed from cache`] : []),
    `  (reading these times took ${replaySeconds.toFixed(1)}s, counted in the step time)`,
  ].join("\n");
};

// Runs `vp run <runArgs>`; when it passes after more than 30 s, appends the per-package breakdown.
export const withTypecheckBreakdown = Effect.fn("checkChanged.withTypecheckBreakdown")(function* <
  R,
>(
  vp: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly ok: boolean; readonly output: string }, never, R>,
  runArgs: ReadonlyArray<string>,
) {
  const started = yield* Clock.currentTimeMillis;
  const result = yield* vp(["run", ...runArgs]);
  const finished = yield* Clock.currentTimeMillis;
  const seconds = (finished - started) / 1000;
  if (seconds <= typecheckBreakdownSeconds) return result;
  if (!result.ok) {
    return {
      ...result,
      output: `${result.output}\ntypecheck per-package wall time skipped: the typecheck failed`,
    };
  }
  const replay = yield* vp(["run", "-v", ...runArgs]);
  const replaySeconds = ((yield* Clock.currentTimeMillis) - finished) / 1000;
  const tasks = parseTaskSeconds(replay.output);
  const breakdown =
    tasks.length > 0
      ? formatBreakdown(tasks, parseCacheHitDirs(result.output), replaySeconds)
      : "typecheck per-package wall time unavailable: the cached replay listed no task times";
  return { ...result, output: `${result.output.trimEnd()}\n${breakdown}` };
});
