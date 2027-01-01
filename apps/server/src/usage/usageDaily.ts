import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import {
  keepsUsageRecord,
  makeUsageDayFormatter,
  UsageAggregator,
  type AggregateOptions,
} from "./usageAggregation.ts";
import { pack, type UsageDailyStore, type Digest, type SavedDay } from "./usageDailyStore.ts";
import { lookupRate } from "./usagePricing.ts";

export function usageViewKey(
  input: UsageSummaryInput,
  settings: ServerSettings,
  hostId: string,
  env: NodeJS.ProcessEnv,
  digest: Digest,
  recent = false,
) {
  const environment = Object.entries(env)
    .filter(
      ([name]) =>
        name.startsWith("T3CODE_USAGE_") ||
        name === "T3CODE_DESKTOP_HOST_SCOPE" ||
        name === "HOME" ||
        name === "USERPROFILE" ||
        /_(HOME|CONFIG_DIR|DATA_DIR|SESSION_DIR|AGENT_DIR|DB_PATH)$/.test(name),
    )
    .sort(([a], [b]) => a.localeCompare(b));
  const identity = [
    USAGE_CONTRACT_VERSION,
    hostId,
    input.timeZone,
    recent ? "past24h" : input.sinceDay,
    ...(!recent && input.includeHistoricalTotals ? ["historical"] : []),
    input.modelFilter,
    settings.usageHistoryRetentionDays,
  ];
  const exactKey = (entries: typeof environment) =>
    digest(
      JSON.stringify([
        ...identity,
        settings.providerInstances,
        settings.usagePriceOverrides,
        settings.usageModelAliases,
        entries,
      ]),
    );
  const exact = exactKey(environment);
  if (
    !recent &&
    (settings.usageHistoryRetentionDays !== "unlimited" || input.sinceDay !== "2024-01-01")
  )
    return { exact };
  const portable = environment.filter(([name]) => name !== "T3CODE_HOME");
  const providers = Object.entries(settings.providerInstances)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, instance]) => [
      id,
      instance.driver,
      instance.usageAccess,
      instance.config,
      instance.environment,
    ]);
  const slot = recent ? "recent" : input.includeHistoricalTotals ? "history" : "daily";
  return {
    exact,
    legacy: portable.length === environment.length ? undefined : exactKey(portable),
    baseline: {
      slot: input.modelFilter ? slot + "-filtered" : slot,
      key: digest(
        JSON.stringify([
          ...identity,
          providers,
          portable.filter(([name]) => name !== "VP_HOME" && name !== "ANDROID_HOME"),
        ]),
      ),
    },
  };
}

type Segment = { records: UsageRecord[]; source: string; session: string; t3: boolean };
type Day = { segments: Segment[]; prices: Map<string, unknown> };

const signatures = new WeakMap<UsageRecord, { records: readonly UsageRecord[]; digest: string }>();

function segmentDigest(records: UsageRecord[], digest: Digest) {
  const first = records[0]!;
  const previous = signatures.get(first);
  if (
    previous &&
    previous.records.length === records.length &&
    records.every((record, index) => record === previous.records[index])
  )
    return previous.digest;
  const value = digest(
    JSON.stringify(
      records.map((r) => [
        r.provider,
        r.model,
        r.rateModel,
        r.timestampMs,
        r.dedupeKey,
        r.speed,
        r.reportedCostUsd,
        r.cacheCreation1hTokens,
        r.modelCalls,
        r.totals.uncachedInputTokens,
        r.totals.cachedInputTokens,
        r.totals.cacheCreationTokens,
        r.totals.outputTokens,
        r.totals.reasoningTokens,
      ]),
    ),
  );
  signatures.set(first, { records, digest: value });
  return value;
}

export class DailyUsage {
  readonly #options: AggregateOptions;
  readonly #store: UsageDailyStore | undefined;
  readonly #digest: Digest;
  readonly #scope: string;
  readonly #dayOf: ReturnType<typeof makeUsageDayFormatter>;
  readonly #days = new Map<string, Day>();
  readonly #owners = new Map<string, Day | null>();
  readonly #changed: SavedDay[] = [];

  constructor(options: AggregateOptions, store: UsageDailyStore | undefined, digest: Digest) {
    this.#options = options;
    this.#store = store;
    this.#digest = digest;
    this.#scope = digest(
      JSON.stringify([
        1,
        USAGE_CONTRACT_VERSION,
        options.timeZone,
        options.modelFilter,
        [...(options.modelAliases ?? [])],
      ]),
    );
    this.#dayOf = makeUsageDayFormatter(options.timeZone);
  }

  #identifyPrice(group: Day, record: UsageRecord) {
    const options = this.#options;
    const key = JSON.stringify([record.provider, record.model, record.rateModel]);
    if (group.prices.has(key)) return;
    const model =
      options.modelAliases?.get(record.model) ??
      options.canonicalModel?.(record.model) ??
      record.model;
    const rateModel =
      model === record.model ? record.rateModel : options.rateModel?.(record.provider, model);
    group.prices.set(key, [
      model,
      rateModel,
      options.priceOverrides?.get(model.trim()),
      lookupRate(options.rates, model),
      rateModel === undefined ? null : lookupRate(options.rates, rateModel),
    ]);
  }

  add(record: UsageRecord, source: string, session: string) {
    if (!keepsUsageRecord(this.#options.modelFilter, record)) return false;
    const key = record.dedupeKey;
    let group = key === null ? undefined : this.#owners.get(key);
    const first = group === undefined;
    if (group === undefined) {
      const day = this.#dayOf(record.timestampMs);
      if (day === null || day < this.#options.sinceDay || day > this.#options.untilDay) {
        if (key !== null) this.#owners.set(key, null);
        return false;
      }
      group = this.#days.get(day);
      if (group === undefined) {
        group = { segments: [], prices: new Map() };
        this.#days.set(day, group);
      }
      if (key !== null) this.#owners.set(key, group);
    }
    if (group === null) return false;
    const t3 =
      this.#options.t3Sessions?.has(session) === true ||
      this.#options.t3ProviderSessions?.get(record.provider)?.has(session) === true;
    const last = group.segments.at(-1);
    const prior = last?.records.at(-1);
    if (
      last &&
      last.source === source &&
      last.session === session &&
      last.t3 === t3 &&
      last.records.length < 512
    ) {
      last.records.push(record);
    } else {
      group.segments.push({ records: [record], source, session, t3 });
    }
    if (
      prior?.model !== record.model ||
      prior.provider !== record.provider ||
      prior.rateModel !== record.rateModel
    ) {
      this.#identifyPrice(group, record);
    }
    return first;
  }

  #signature(group: Day) {
    return this.#digest(
      JSON.stringify([
        [...group.prices],
        group.segments.map(({ records, source, session, t3 }) => [
          source,
          session,
          t3,
          segmentDigest(records, this.#digest),
        ]),
      ]),
    );
  }

  async finish() {
    const saved = this.#store?.load(this.#scope, this.#options.sinceDay, this.#options.untilDay);
    const buckets: UsageBucket[] = [];
    const pending = new Map<string, string>();
    const agg = new UsageAggregator(this.#options);
    let work = 0;
    for (const [day, group] of this.#days) {
      for (const segment of group.segments) work += segment.records.length;
      if (work >= 2048) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        work = 0;
      }
      const signature = this.#signature(group);
      const row = saved?.get(day);
      const hit =
        row?.signature === signature ? this.#store?.readBuckets(row, this.#digest) : undefined;
      if (hit !== undefined) {
        for (const bucket of hit) buckets.push(bucket);
        continue;
      }
      pending.set(day, signature);
      for (const { records, source, session } of group.segments) {
        for (const record of records) agg.add(record, source, session);
      }
    }
    const calculated = new Map<string, UsageBucket[]>();
    for (const bucket of agg.finish().buckets) {
      let list = calculated.get(bucket.day);
      if (!list) calculated.set(bucket.day, (list = []));
      list.push(bucket);
      buckets.push(bucket);
    }
    for (const [day, signature] of pending) {
      this.#changed.push({
        day,
        signature,
        payload: pack(calculated.get(day) ?? [], this.#digest),
      });
    }
    buckets.sort((a, b) => a.day.localeCompare(b.day));
    return { buckets };
  }

  commit(
    summary: UsageSummary,
    key: ReturnType<typeof usageViewKey>,
    startedAtMs: number,
    ratesDigest: string | undefined,
  ) {
    this.#store?.save(
      this.#scope,
      key,
      startedAtMs,
      this.#changed,
      summary,
      this.#digest,
      ratesDigest,
    );
  }
}
