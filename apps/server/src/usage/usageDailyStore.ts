import type * as NodeSqlite from "node:sqlite";
import {
  UsageBucket,
  UsageSummary,
  USAGE_CONTRACT_VERSION,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";
import { readRecentUsage } from "./usageRecent.ts";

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
      "DELETE FROM usage_daily_views; DELETE FROM usage_daily; DELETE FROM usage_recent",
    );
  }

  readRecent(key: string, input: UsageSummaryInput, digest: Digest) {
    try {
      const row = this.db
        .prepare("SELECT payload FROM usage_recent WHERE slot=1 AND key=?")
        .get(key);
      if (typeof row?.payload !== "string") return undefined;
      return readRecentUsage(unpack(row.payload, digest), input);
    } catch {
      return undefined;
    }
  }

  saveRecent(key: string, started: number, payload: unknown, digest: Digest, now: number) {
    try {
      this.db
        .prepare(`INSERT INTO usage_recent(slot,key,started_ms,payload) VALUES(1,?,?,?)
        ON CONFLICT(slot) DO UPDATE SET key=excluded.key,started_ms=excluded.started_ms,payload=excluded.payload
        WHERE usage_recent.started_ms <= excluded.started_ms OR usage_recent.started_ms > ?`)
        .run(key, started, pack(payload, digest), now);
    } catch {
      return;
    }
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
    key: string,
    input: UsageSummaryInput,
    digest: Digest,
    now: number,
    ratesDigest: string | undefined,
    fetchedAt: string | null,
  ): UsageSummary | undefined {
    try {
      const row = this.db.prepare("SELECT payload FROM usage_daily_views WHERE key = ?").get(key);
      if (typeof row?.payload !== "string") return undefined;
      const raw = unpack(row.payload, digest);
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
    } catch {
      return undefined;
    }
  }

  save(
    scope: string,
    key: string,
    startedMs: number,
    days: readonly SavedDay[],
    summary: UsageSummary,
    digest: Digest,
    ratesDigest: string | undefined,
  ) {
    const payload = pack({ ...summary, ratesDigest }, digest);
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch {
      return;
    }
    try {
      const written = this.db
        .prepare(
          `INSERT INTO usage_daily_views(key,scope,started_ms,payload) VALUES(?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET started_ms=excluded.started_ms,payload=excluded.payload,scope=excluded.scope
         WHERE excluded.started_ms >= usage_daily_views.started_ms OR usage_daily_views.started_ms > ?`,
        )
        .run(key, scope, startedMs, payload, Date.parse(summary.readAt));
      if (written.changes) {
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
