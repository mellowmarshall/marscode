import {
  UsageDay,
  type UsageBucket,
  type UsageSource,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { canonicalUsageModelAlias } from "@t3tools/playbook/modelIdentity";
import * as DateTime from "effect/DateTime";
import { keepsUsageRecord, makeUsageDayFormatter } from "./usageAggregation.ts";

const calendarDay = UsageDay.check(
  Schema.makeFilter((value) => {
    const day = DateTime.make(value + "T00:00:00Z");
    return Option.isSome(day) && DateTime.formatIsoDate(day.value) === value;
  }),
);
const count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      lastComputedDate: calendarDay,
      firstSessionDate: Schema.String,
      totalSessions: count,
      dailyModelTokens: Schema.Array(
        Schema.Struct({
          date: calendarDay,
          tokensByModel: Schema.Record(Schema.String, count),
        }),
      ),
      modelUsage: Schema.Record(
        Schema.String,
        Schema.Struct({
          inputTokens: count,
          outputTokens: count,
          cacheReadInputTokens: count,
          cacheCreationInputTokens: count,
        }),
      ),
    }),
  ),
);

function claudeHistoricalUsage(
  raw: string,
  input: UsageSummaryInput,
  source: UsageSource,
  earliestClaude: number,
  aliases: ReadonlyMap<string, string>,
  path: string,
) {
  const decoded = decode(raw);
  if (Option.isNone(decoded)) return;
  const stats = decoded.value;
  const end = stats.lastComputedDate;
  const start = stats.dailyModelTokens.map((entry) => entry.date).sort()[0];
  const first = makeUsageDayFormatter(input.timeZone)(Date.parse(stats.firstSessionDate));
  if (
    !start ||
    start < input.sinceDay ||
    end > input.untilDay ||
    start > end ||
    !first ||
    first < input.sinceDay ||
    first > input.untilDay ||
    Date.parse(stats.firstSessionDate) >= Date.parse(end) + 36 * 3600000 ||
    !(earliestClaude >= Date.parse(end) + 36 * 3600000)
  )
    return;
  const byModel = new Map<string, number>();
  for (const entry of stats.dailyModelTokens) {
    if (entry.date > end) return;
    for (const [model, tokens] of Object.entries(entry.tokensByModel)) {
      byModel.set(model, (byModel.get(model) ?? 0) + tokens);
    }
  }
  const buckets: UsageBucket[] = [];
  let processed = 0;
  for (const [model, usage] of Object.entries(stats.modelUsage)) {
    if (
      !model.trim() ||
      model.trim() !== model ||
      usage.inputTokens + usage.outputTokens !== (byModel.get(model) ?? 0)
    )
      return;
    byModel.delete(model);
    if (!keepsUsageRecord(input.modelFilter, { provider: "claude", model })) continue;
    const tokens =
      usage.inputTokens +
      usage.outputTokens +
      usage.cacheReadInputTokens +
      usage.cacheCreationInputTokens;
    if (!tokens) continue;
    processed += tokens;
    buckets.push({
      provider: "claude",
      model: aliases.get(model) ?? canonicalUsageModelAlias(model) ?? model,
      sourcePath: path,
      day: end,
      periodStart: start,
      totals: {
        uncachedInputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cacheReadInputTokens,
        cacheCreationTokens: usage.cacheCreationInputTokens,
        reasoningTokens: 0,
      },
      records: 1,
      sessions: 0,
      costUsd: 0,
      cacheSavingsUsd: 0,
      costSource: "unpriced",
      unpricedRecords: 1,
      unpricedTokens: tokens,
    });
  }
  if (!Number.isSafeInteger(processed) || !processed || byModel.size) return;
  const historic: UsageSource = {
    fingerprint: {
      hostId: source.fingerprint.hostId,
      provider: "claude",
      volumeId: source.fingerprint.volumeId,
      resolvedHomePath: path,
      ...(source.fingerprint.physicalSourceId
        ? { physicalSourceId: source.fingerprint.physicalSourceId + ":stats-cache.json" }
        : {}),
    },
    status: "partial",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: 0,
    distinctSessions: input.modelFilter === undefined ? stats.totalSessions : 0,
    message: `Includes ${processed.toLocaleString("en-US")} Claude tokens from ${start} through ${end}. The saved totals have no daily cache breakdown or price and are excluded from the chart and cost estimate.`,
  };
  return { source: historic, buckets };
}

export const readClaudeHistory = Effect.fn("UsageService.readClaudeHistory")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  homeDir: string,
  input: UsageSummaryInput,
  sources: readonly UsageSource[],
  aliases: ReadonlyMap<string, string>,
  records: number | readonly UsageBucket[],
) {
  const claude = sources.filter((s) => s.fingerprint.provider === "claude");
  if (
    !claude.some((s) => s.status === "ok") ||
    claude.some(
      (s) =>
        (s.status !== "ok" && s.status !== "missing") ||
        (typeof records === "number" && s.refreshing),
    )
  )
    return;

  const home = path.join(homeDir, ".claude");
  const defaultDir = path.join(home, "projects");
  const projectDir = yield* fileSystem
    .realPath(defaultDir)
    .pipe(Effect.orElseSucceed(() => path.resolve(defaultDir)));
  const source = claude.find(
    (s) => s.status === "ok" && s.fingerprint.resolvedHomePath === projectDir,
  );
  if (!source) return;
  const resolvedHome = yield* fileSystem.realPath(home).pipe(Effect.orElseSucceed(() => home));
  const statsPath = path.join(resolvedHome, "stats-cache.json");
  const raw = yield* fileSystem.stat(statsPath).pipe(
    Effect.filterOrFail((stat) => stat.type === "File" && stat.size <= 8n * 1024n * 1024n),
    Effect.flatMap(() => fileSystem.readFileString(statsPath)),
    Effect.option,
  );
  if (Option.isNone(raw)) return;
  let earliest = Infinity;
  if (typeof records === "number") earliest = records;
  else {
    for (const bucket of records) {
      if (bucket.provider === "claude")
        earliest = Math.min(earliest, Date.parse(bucket.day) - 14 * 3600000);
    }
  }
  return claudeHistoricalUsage(raw.value, input, source, earliest, aliases, statsPath);
});
