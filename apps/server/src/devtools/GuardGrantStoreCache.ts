// oxlint-disable effecttsgo/global-date -- In-memory verified-bundle and recent-events cache for GuardGrantStore.
import type { ActiveGuardBundleGrant } from "@t3tools/guard-protocol/protocol";

import type { GuardGrantEventRecord } from "../persistence/GuardGrants.ts";

const BUNDLE_CACHE_TTL_MS = 15_000;
const EVENTS_CACHE_TTL_MS = 15_000;

interface CachedBundles {
  readonly expiresAtMs: number;
  readonly grants: ReadonlyArray<ActiveGuardBundleGrant>;
}

interface CachedEvents {
  readonly expiresAtMs: number;
  readonly limit: number;
  readonly events: ReadonlyArray<GuardGrantEventRecord>;
}

/**
 * Caches verified active bundle grants (bounded by the earliest grant's `expiresAt` and a 15s TTL)
 * and recent SQLite guard audit events, deduplicating concurrent reads and clearing immediately
 * whenever the store writes, uses, or revokes a grant or appends an event.
 */
export class GuardGrantStoreCache {
  private bundles: CachedBundles | null = null;
  private bundlesInFlight: Promise<ReadonlyArray<ActiveGuardBundleGrant>> | null = null;
  private bundlesGen = 0;

  private events: CachedEvents | null = null;
  private eventsInFlight: {
    readonly limit: number;
    readonly promise: Promise<ReadonlyArray<GuardGrantEventRecord>>;
  } | null = null;
  private eventsGen = 0;

  invalidateBundles(): void {
    this.bundlesGen += 1;
    this.bundles = null;
    this.bundlesInFlight = null;
  }

  invalidateEvents(): void {
    this.eventsGen += 1;
    this.events = null;
    this.eventsInFlight = null;
  }

  async getOrLoadBundles(
    load: (nowMs: number) => Promise<ReadonlyArray<ActiveGuardBundleGrant>>,
    options?: { readonly force?: boolean | undefined },
  ): Promise<ReadonlyArray<ActiveGuardBundleGrant>> {
    const nowMs = Date.now();
    if (options?.force) {
      this.invalidateBundles();
    } else {
      if (this.bundles && nowMs < this.bundles.expiresAtMs) {
        return this.bundles.grants;
      }
      if (this.bundlesInFlight) return this.bundlesInFlight;
    }
    const gen = this.bundlesGen;
    const promise = load(nowMs)
      .then((grants) => {
        if (this.bundlesGen === gen) {
          let expiresAtMs = nowMs + BUNDLE_CACHE_TTL_MS;
          for (const g of grants) {
            if (!g.expiresAt) continue;
            const exp = Date.parse(g.expiresAt);
            if (Number.isFinite(exp) && exp < expiresAtMs) expiresAtMs = exp;
          }
          this.bundles = { expiresAtMs, grants };
        }
        return grants;
      })
      .finally(() => {
        if (this.bundlesInFlight === promise) this.bundlesInFlight = null;
      });
    this.bundlesInFlight = promise;
    return promise;
  }

  async getOrLoadEvents(
    limit: number,
    load: (limit: number) => Promise<ReadonlyArray<GuardGrantEventRecord>>,
    options?: { readonly force?: boolean | undefined },
  ): Promise<ReadonlyArray<GuardGrantEventRecord>> {
    const nowMs = Date.now();
    if (options?.force) {
      this.invalidateEvents();
    } else {
      if (this.events && nowMs < this.events.expiresAtMs && this.events.limit >= limit) {
        return this.events.events.slice(0, limit);
      }
      if (this.eventsInFlight && this.eventsInFlight.limit >= limit) {
        return (await this.eventsInFlight.promise).slice(0, limit);
      }
    }
    const gen = this.eventsGen;
    const promise = load(limit)
      .then((events) => {
        const doneMs = Date.now();
        if (
          this.eventsGen === gen &&
          (this.events === null || doneMs >= this.events.expiresAtMs || limit >= this.events.limit)
        ) {
          this.events = { expiresAtMs: doneMs + EVENTS_CACHE_TTL_MS, limit, events };
        }
        return events;
      })
      .finally(() => {
        if (this.eventsInFlight?.promise === promise) this.eventsInFlight = null;
      });
    this.eventsInFlight = { limit, promise };
    return promise;
  }
}
