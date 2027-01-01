import type * as NodeSqlite from "node:sqlite";
import {
  UsageBucket,
  UsageSummary,
  USAGE_CONTRACT_VERSION,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";
import { readRecentUsage } from "./usageRecent.ts";
import type { usageViewKey } from "./usageDaily.ts";

type ViewKey = ReturnType<typeof usageViewKey>;

export type Digest = (value: string) => string;
export type SavedDay = { day: string; signature: string; payload: string };

const decodeBuckets = Schema.decodeUnknownSync(Schema.Array(UsageBucket));
const decodeSummary = Schema.decodeUnknownSync(UsageSummary);

function unpack(payload: string, digest: Digest) {
  const split = payload.indexOf("\n");
  const raw = payload.slice(split + 1);
  return split > 0 && digest(raw) === payload.slice(0, split)
    ? (JSON.parse(raw) as unknown)
    : undefined;
}

export function pack(value: unknown, digest: Digest) {
  const raw = JSON.stringify(value);
  return digest(raw) + "\n" + raw;
}

export class UsageDailyStore {
  private readonly db: NodeSqlite.DatabaseSync;
  constructor(db: NodeSqlite.DatabaseSync) {
    this.db = db;
  }

  prune() {
    this.db.exec(
      "DELETE FROM usage_baselines; DELETE FROM usage_daily_views; DELETE FROM usage_daily; DELETE FROM usage_recent",
    );
  }

  #remember(key: ViewKey, started: number, payload: string, now: number | null) {
    if (!key.baseline) return;
    this.db
      .prepare(
        `INSERT INTO usage_baselines(slot,key,started_ms,payload) VALUES(?,?,?,?)
       ON CONFLICT(slot) DO UPDATE SET key=excluded.key,started_ms=excluded.started_ms,payload=excluded.payload
       WHERE usage_baselines.started_ms <= excluded.started_ms OR usage_baselines.started_ms > ?`,
      )
      .run(key.baseline.slot, key.baseline.key, started, payload, now);
  }

  #preview(
    key: ViewKey,
    recent: boolean,
    decode: (raw: unknown) => UsageSummary | undefined,
    digest: Digest,
  ) {
    const read = (payload: unknown) => {
      if (typeof payload !== "string") return;
      try {
        const raw = unpack(payload, digest);
        if (raw !== undefined) return { summary: decode(raw) };
      } catch {
        return;
      }
    };
    if (key.baseline) {
      const row = this.db
        .prepare("SELECT payload FROM usage_baselines WHERE slot=? AND key=?")
        .get(key.baseline.slot, key.baseline.key);
      const saved = read(row?.payload);
      if (saved) return saved.summary;
    }
    const lookup = recent
      ? this.db.prepare("SELECT started_ms,payload FROM usage_recent WHERE slot=1 AND key=?")
      : this.db.prepare("SELECT started_ms,payload FROM usage_daily_views WHERE key=?");
    for (const candidate of [key.exact, key.legacy]) {
      if (candidate === undefined) continue;
      const row = lookup.get(candidate);
      if (typeof row?.payload !== "string" || typeof row.started_ms !== "number") continue;
      const saved = read(row.payload);
      if (!saved) continue;
      if (!saved.summary) return;
      try {
        this.#remember(key, row.started_ms, row.payload, null);
      } catch {
        return saved.summary;
      }
      return saved.summary;
    }
    return;
  }

  readRecent(key: ViewKey, input: UsageSummaryInput, digest: Digest) {
    try {
      return this.#preview(key, true, (raw) => readRecentUsage(raw, input), digest);
    } catch {
      return undefined;
    }
  }

  saveRecent(key: ViewKey, started: number, payload: unknown, digest: Digest, now: number) {
    const packed = pack(payload, digest);
    this.#transaction(() => {
      this.#remember(key, started, packed, now);
      this.db
        .prepare(`INSERT INTO usage_recent(slot,key,started_ms,payload) VALUES(1,?,?,?)
        ON CONFLICT(slot) DO UPDATE SET key=excluded.key,started_ms=excluded.started_ms,payload=excluded.payload
        WHERE usage_recent.started_ms <= excluded.started_ms OR usage_recent.started_ms > ?`)
        .run(key.exact, started, packed, now);
    });
  }

  load(scope: string, since: string, until: string) {
    try {
      const rows = this.db
        .prepare(
          "SELECT day, signature, payload FROM usage_daily WHERE scope = ? AND day BETWEEN ? AND ?",
        )
        .all(scope, since, until) as SavedDay[];
      return new Map(rows.map((row) => [row.day, row]));
    } catch {
      return new Map<string, SavedDay>();
    }
  }

  readBuckets(row: SavedDay, digest: Digest) {
    try {
      const result = decodeBuckets(unpack(row.payload, digest));
      return result.every((bucket) => bucket.day === row.day) ? result : undefined;
    } catch {
      return undefined;
    }
  }

  readView(
    key: ViewKey,
    input: UsageSummaryInput,
    digest: Digest,
    now: number,
    ratesDigest: string | undefined,
    fetchedAt: string | null,
  ): UsageSummary | undefined {
    try {
      if (input.provisional) {
        return this.#preview(
          key,
          false,
          (raw) => this.#decodeView(raw, input, now, ratesDigest, fetchedAt),
          digest,
        );
      }
      const row = this.db
        .prepare("SELECT payload FROM usage_daily_views WHERE key = ?")
        .get(key.exact);
      if (typeof row?.payload !== "string") return undefined;
      return this.#decodeView(unpack(row.payload, digest), input, now, ratesDigest, fetchedAt);
    } catch {
      return undefined;
    }
  }

  #decodeView(
    raw: unknown,
    input: UsageSummaryInput,
    now: number,
    ratesDigest: string | undefined,
    fetchedAt: string | null,
  ) {
    const summary = decodeSummary(raw);
    if (
      summary.contractVersion !== USAGE_CONTRACT_VERSION ||
      summary.timeZone !== input.timeZone ||
      summary.sinceDay !== input.sinceDay ||
      summary.untilDay > input.untilDay ||
      summary.buckets.length === 0 ||
      (!input.includeHistoricalTotals &&
        summary.buckets.some((bucket) => bucket.periodStart !== undefined)) ||
      summary.sources.length === 0
    )
      return undefined;
    const elapsed = now - Date.parse(summary.readAt);
    if (input.provisional !== true) {
      if (
        ratesDigest === undefined ||
        summary.pricing.fetchedAt !== fetchedAt ||
        typeof raw !== "object" ||
        raw === null ||
        !("ratesDigest" in raw) ||
        raw.ratesDigest !== ratesDigest
      )
        return undefined;
      const ttl = Math.min(60_000, input.maxStaleMs ?? 0);
      return ttl > 0 && elapsed >= 0 && elapsed <= ttl && summary.untilDay === input.untilDay
        ? summary
        : undefined;
    }
    const { revision: _revision, ...saved } = summary;
    const providers = new Set(summary.buckets.map((bucket) => bucket.provider));
    const sources = summary.sources.map((source) =>
      source.status !== "missing" && providers.has(source.fingerprint.provider)
        ? { ...source, refreshing: true as const }
        : source,
    );
    if (!sources.some((source) => source.refreshing)) return undefined;
    return {
      ...saved,
      untilDay: input.untilDay,
      sources,
    };
  }

  save(
    scope: string,
    key: ViewKey,
    startedMs: number,
    days: readonly SavedDay[],
    summary: UsageSummary,
    digest: Digest,
    ratesDigest: string | undefined,
  ) {
    const payload = pack({ ...summary, ratesDigest }, digest);
    this.#transaction(() => {
      const written = this.db
        .prepare(
          `INSERT INTO usage_daily_views(key,scope,started_ms,payload) VALUES(?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET started_ms=excluded.started_ms,payload=excluded.payload,scope=excluded.scope
         WHERE excluded.started_ms >= usage_daily_views.started_ms OR usage_daily_views.started_ms > ?`,
        )
        .run(key.exact, scope, startedMs, payload, Date.parse(summary.readAt));
      if (written.changes) {
        this.#remember(key, startedMs, payload, Date.parse(summary.readAt));
        const kept = new Set(
          summary.buckets.filter((bucket) => !bucket.periodStart).map((bucket) => bucket.day),
        );
        const prior = this.db
          .prepare("SELECT day FROM usage_daily WHERE scope = ? AND day BETWEEN ? AND ?")
          .all(scope, summary.sinceDay, summary.untilDay);
        const remove = this.db.prepare("DELETE FROM usage_daily WHERE scope = ? AND day = ?");
        for (const { day } of prior) {
          if (typeof day === "string" && !kept.has(day as UsageBucket["day"]))
            remove.run(scope, day);
        }
        const upsert = this.db.prepare(
          `INSERT INTO usage_daily(scope,day,signature,payload) VALUES(?,?,?,?)
           ON CONFLICT(scope,day) DO UPDATE SET signature=excluded.signature,payload=excluded.payload`,
        );
        for (const row of days) upsert.run(scope, row.day, row.signature, row.payload);
        const evicted = this.db
          .prepare(
            `DELETE FROM usage_daily_views WHERE key IN
              (SELECT key FROM usage_daily_views ORDER BY started_ms DESC, rowid DESC LIMIT -1 OFFSET 12)
             RETURNING scope`,
          )
          .all();
        for (const row of evicted) {
          if (typeof row.scope !== "string") continue;
          this.db
            .prepare(
              `DELETE FROM usage_daily WHERE scope = ?
               AND NOT EXISTS (SELECT 1 FROM usage_daily_views WHERE scope = ?)`,
            )
            .run(row.scope, row.scope);
        }
      }
    });
  }

  #transaction(write: () => void) {
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch {
      return;
    }
    try {
      write();
      this.db.exec("COMMIT");
    } catch {
      try {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
      } catch {
        return;
      }
    }
  }
}
