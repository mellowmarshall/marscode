/**
 * Shared client-side SWR & in-flight deduplication caches for Guard Audit, Policy Exceptions,
 * and Security Modal Stats. Eliminates duplicate `/guards/audit?limit=200` requests between
 * FleetConsoleBody's badge hook and FleetGuardAuditTab and enables 0 ms tab switches.
 */
import { useEffect, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { fetchDevtoolsJson } from "./devtoolsClient";
import {
  deriveFallbackAuditStats,
  type GuardAuditEntry,
  type GuardAuditPayload,
  type GuardAuditStats,
  type GuardExceptionsPayload,
} from "./guardAuditTypes";
import type { SecurityModalRollupPayload } from "./SecurityModalStatsSection";

const AUDIT_FRESH_TTL_MS = 15_000;

export interface GuardAuditCacheSnapshot {
  readonly entries: ReadonlyArray<GuardAuditEntry>;
  readonly stats: GuardAuditStats;
  readonly fetchedAtMs: number;
  readonly nonce: string;
}

const auditSnapshots = new Map<EnvironmentId, GuardAuditCacheSnapshot>();
const auditReqSeq = new Map<EnvironmentId, number>();
const auditInFlight = new Map<
  EnvironmentId,
  {
    readonly nonce: string;
    readonly forced: boolean;
    readonly seq: number;
    readonly promise: Promise<{
      readonly ok: boolean;
      readonly snapshot: GuardAuditCacheSnapshot | null;
      readonly error?: string;
    }>;
  }
>();
const auditListeners = new Map<EnvironmentId, Set<(snap: GuardAuditCacheSnapshot) => void>>();

const exceptionsCache = new Map<EnvironmentId, GuardExceptionsPayload>();
const modalRollupCache = new Map<string, SecurityModalRollupPayload>();

function nextAuditSeq(environmentId: EnvironmentId): number {
  const next = (auditReqSeq.get(environmentId) ?? 0) + 1;
  auditReqSeq.set(environmentId, next);
  return next;
}

export function readGuardAuditCache(environmentId: EnvironmentId): GuardAuditCacheSnapshot | null {
  return auditSnapshots.get(environmentId) ?? null;
}

export function invalidateGuardAuditCache(
  environmentId: EnvironmentId,
  options?: { readonly refetch?: boolean },
): void {
  nextAuditSeq(environmentId);
  auditSnapshots.delete(environmentId);
  auditInFlight.delete(environmentId);
  if (options?.refetch) {
    const listeners = auditListeners.get(environmentId);
    if (listeners && listeners.size > 0) {
      void loadGuardAuditShared(environmentId, { force: true });
    }
  }
}

export function subscribeGuardAuditCache(
  environmentId: EnvironmentId,
  listener: (snap: GuardAuditCacheSnapshot) => void,
): () => void {
  let set = auditListeners.get(environmentId);
  if (!set) {
    set = new Set();
    auditListeners.set(environmentId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) auditListeners.delete(environmentId);
  };
}

function notifyAuditListeners(
  environmentId: EnvironmentId,
  snapshot: GuardAuditCacheSnapshot,
): void {
  const set = auditListeners.get(environmentId);
  if (!set) return;
  for (const fn of set) fn(snapshot);
}

export function loadGuardAuditShared(
  environmentId: EnvironmentId,
  options: { readonly nonce?: string | number; readonly force?: boolean } = {},
): Promise<{
  readonly ok: boolean;
  readonly snapshot: GuardAuditCacheSnapshot | null;
  readonly error?: string;
}> {
  const nonce = String(options.nonce ?? 0);
  const force = options.force === true;
  const cached = auditSnapshots.get(environmentId);
  if (
    !force &&
    cached &&
    cached.nonce === nonce &&
    Date.now() - cached.fetchedAtMs < AUDIT_FRESH_TTL_MS
  ) {
    return Promise.resolve({ ok: true, snapshot: cached });
  }
  const existing = auditInFlight.get(environmentId);
  if (existing && existing.nonce === nonce && (!force || existing.forced)) {
    return existing.promise;
  }

  const seq = nextAuditSeq(environmentId);
  const isBypass = force || (nonce !== "0" && nonce !== "0:0");
  const query = isBypass ? { limit: "200", _r: String(seq) } : { limit: "200" };
  const promise = fetchDevtoolsJson<GuardAuditPayload>(environmentId, "/guards/audit", {
    query,
  })
    .then((res) => {
      if (res.ok && res.data) {
        const entries = Array.isArray(res.data.entries) ? res.data.entries : [];
        const stats = res.data.stats ?? deriveFallbackAuditStats(entries, 0);
        const snapshot: GuardAuditCacheSnapshot = {
          entries,
          stats,
          fetchedAtMs: Date.now(),
          nonce,
        };
        if (auditReqSeq.get(environmentId) === seq) {
          auditSnapshots.set(environmentId, snapshot);
          notifyAuditListeners(environmentId, snapshot);
          return { ok: true, snapshot };
        }
        return { ok: true, snapshot: auditSnapshots.get(environmentId) ?? snapshot };
      }
      return {
        ok: false,
        snapshot: auditSnapshots.get(environmentId) ?? null,
        ...(res.error ? { error: res.error } : {}),
      };
    })
    .catch((err: unknown) => ({
      ok: false,
      snapshot: auditSnapshots.get(environmentId) ?? null,
      ...(err instanceof Error && err.message ? { error: err.message } : {}),
    }))
    .finally(() => {
      if (auditInFlight.get(environmentId)?.promise === promise) {
        auditInFlight.delete(environmentId);
      }
    });

  auditInFlight.set(environmentId, { nonce, forced: force, seq, promise });
  return promise;
}

export function readGuardExceptionsCache(
  environmentId: EnvironmentId,
): GuardExceptionsPayload | null {
  return exceptionsCache.get(environmentId) ?? null;
}

export function writeGuardExceptionsCache(
  environmentId: EnvironmentId,
  payload: GuardExceptionsPayload,
): void {
  exceptionsCache.set(environmentId, payload);
}

export function readSecurityModalRollupCache(key: string): SecurityModalRollupPayload | null {
  return modalRollupCache.get(key) ?? null;
}

export function writeSecurityModalRollupCache(
  key: string,
  payload: SecurityModalRollupPayload,
): void {
  if (modalRollupCache.size >= 24 && !modalRollupCache.has(key)) {
    const oldest = modalRollupCache.keys().next().value;
    if (oldest !== undefined) modalRollupCache.delete(oldest);
  }
  modalRollupCache.set(key, payload);
}

export function useGuardAuditSummary(
  environmentId: EnvironmentId | null,
  refreshNonce: number,
): readonly [GuardAuditStats | null, (stats: GuardAuditStats) => void] {
  const [state, setState] = useState<{
    readonly envId: EnvironmentId;
    readonly stats: GuardAuditStats;
  } | null>(() => {
    if (!environmentId) return null;
    const cached = readGuardAuditCache(environmentId);
    return cached ? { envId: environmentId, stats: cached.stats } : null;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads and shares lightweight guard audit summary for Fleet Console tab badge and Guard Audit tab
  useEffect(() => {
    if (!environmentId) return;
    let active = true;
    const unsubscribe = subscribeGuardAuditCache(environmentId, (snap) => {
      if (active) setState({ envId: environmentId, stats: snap.stats });
    });
    void loadGuardAuditShared(environmentId, {
      nonce: refreshNonce,
      force: refreshNonce > 0,
    }).then((res) => {
      if (active && res.ok && res.snapshot) {
        setState({ envId: environmentId, stats: res.snapshot.stats });
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [environmentId, refreshNonce]);
  const cachedStats = environmentId ? (readGuardAuditCache(environmentId)?.stats ?? null) : null;
  const stats = (state && state.envId === environmentId ? state.stats : null) ?? cachedStats;
  const setStats = (next: GuardAuditStats) => {
    if (environmentId) setState({ envId: environmentId, stats: next });
  };
  return [stats, setStats] as const;
}

export function _resetGuardAuditCachesForTests(): void {
  auditSnapshots.clear();
  auditReqSeq.clear();
  auditInFlight.clear();
  exceptionsCache.clear();
  modalRollupCache.clear();
}
