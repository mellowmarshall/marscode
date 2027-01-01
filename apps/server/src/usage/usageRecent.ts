import {
  UsageSummary,
  UsageDay,
  UsageProviderKind,
  UsageCategoryCost,
  UsageTokenTotals,
  USAGE_CONTRACT_VERSION,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import * as Schema from "effect/Schema";

import { UsageAggregator, type AggregateOptions, type SavedMinute } from "./usageAggregation.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export function rollingBounds(input: UsageSummaryInput) {
  const start = Date.parse(input.sinceTime ?? "");
  const end = Date.parse(input.untilTime ?? "");
  if (
    input.resolution !== "hour" ||
    end - start !== day ||
    start % minute !== 0 ||
    input.sinceDay > input.untilDay
  )
    return;
  return { start, end };
}

export class RecentUsage {
  readonly #aggregate: UsageAggregator;
  readonly #start: number;
  readonly #end: number;
  readonly #owners = new Set<string>();
  readonly #sessions = new Map<number, Map<string, number>>();
  readonly #malformed = new Map<number, number[]>();
  constructor(options: AggregateOptions, end: number) {
    this.#start = end - day;
    this.#end = end;
    this.#aggregate = new UsageAggregator({
      ...options,
      resolution: "hour",
      sinceTimeMs: this.#start,
      untilTimeMs: end,
      bucketDurationMs: minute,
    });
  }
  noteMalformed(index: number, times: readonly number[]) {
    const saved = this.#malformed.get(index) ?? [];
    for (const time of times) {
      if (time >= this.#start && time < this.#end) saved.push(time);
    }
    this.#malformed.set(index, saved);
  }
  add(record: UsageRecord, dir: string, session: string, index: number, first: boolean) {
    const key = record.dedupeKey;
    if (!first) {
      if (key !== null && this.#owners.has(key)) this.#aggregate.add(record, dir, session);
      return;
    }
    if (record.timestampMs < this.#start || record.timestampMs >= this.#end) return;
    if (key !== null) this.#owners.add(key);
    this.#aggregate.add(record, dir, session);
    if (!session) return;
    let sessions = this.#sessions.get(index);
    if (!sessions) {
      sessions = new Map();
      this.#sessions.set(index, sessions);
    }
    sessions.set(session, Math.max(sessions.get(session) ?? 0, record.timestampMs));
  }
  finish(summary: UsageSummary) {
    const { revision: _revision, ...base } = summary;
    const minutes: SavedMinute[] = [];
    const sessionNumbers = new Map<string, string>();
    this.#aggregate.finish((entry) => {
      const sessionIds = entry.sessionIds.map((id) => {
        const number = sessionNumbers.get(id) ?? String(sessionNumbers.size);
        sessionNumbers.set(id, number);
        return number;
      });
      minutes.push({ ...entry, sessionIds });
    });
    return {
      end: this.#end,
      summary: { ...base, buckets: [] },
      minutes,
      malformed: summary.sources.map((_, i) => this.#malformed.get(i) ?? []),
      lastSeen: summary.sources.map((_, i) => [...(this.#sessions.get(i)?.values() ?? [])]),
    };
  }
}

const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    end: Schema.Number,
    summary: UsageSummary,
    minutes: Schema.Array(
      Schema.Struct({
        day: UsageDay,
        hourStart: Schema.String,
        provider: UsageProviderKind,
        model: Schema.String,
        sourcePath: Schema.String,
        totals: UsageTokenTotals,
        costUsd: Schema.Number,
        t3CostUsd: Schema.Number,
        cacheSavingsUsd: Schema.Number,
        pricedCachedInputTokens: Schema.Number,
        categoryCostUsd: Schema.NullOr(UsageCategoryCost),
        fastCostUsd: Schema.Number,
        ultrafastCostUsd: Schema.Number,
        speedPremiumUsd: Schema.Number,
        records: Schema.Number,
        unpricedRecords: Schema.Number,
        unpricedTokens: Schema.Number,
        providerReportedRecords: Schema.Number,
        sessionIds: Schema.Array(Schema.String),
      }),
    ),
    malformed: Schema.Array(Schema.Array(Schema.Number)),
    lastSeen: Schema.Array(Schema.Array(Schema.Number)),
  }),
);
export function readRecentUsage(
  value: unknown,
  input: UsageSummaryInput,
): UsageSummary | undefined {
  const bounds = rollingBounds(input);
  if (!bounds) return;
  const { summary, end, lastSeen, malformed, minutes } = decode(value);
  if (
    summary.contractVersion !== USAGE_CONTRACT_VERSION ||
    summary.timeZone !== input.timeZone ||
    end > bounds.end ||
    end <= bounds.start ||
    malformed.length !== summary.sources.length ||
    lastSeen.length !== summary.sources.length
  )
    return;
  const aggregate = new UsageAggregator({
    timeZone: input.timeZone,
    sinceDay: input.sinceDay,
    untilDay: input.untilDay,
    resolution: "hour",
    rates: new Map(),
    sinceTimeMs: bounds.start,
    untilTimeMs: bounds.end,
  });
  for (const entry of minutes) aggregate.addMinute(entry);
  const { buckets } = aggregate.finish();
  if (!buckets.length) return;
  const providers = new Set(buckets.map((bucket) => bucket.provider));
  const sources = summary.sources.map((source, i) => {
    const count = malformed[i]!.filter((time) => time >= bounds.start).length;
    return {
      ...source,
      ...(count
        ? {
            malformedRecords: count,
            status: source.status === "ok" ? ("partial" as const) : source.status,
            message: [source.message, formatMalformedUsageWarning(count)].filter(Boolean).join(" "),
          }
        : {}),
      distinctSessions: lastSeen[i]!.filter((time) => time >= bounds.start).length,
      ...(source.status !== "missing" && providers.has(source.fingerprint.provider)
        ? { refreshing: true as const }
        : {}),
    };
  });
  if (!sources.some((source) => source.refreshing)) return;
  return { ...summary, sinceDay: input.sinceDay, untilDay: input.untilDay, buckets, sources };
}
