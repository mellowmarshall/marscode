/**
 * Shared, ref-counted per-environment cache for Ship Queue dependency holds (`/approvals/pending`).
 * Keeps thread approvals, sidebar indicators, and Ship Queue rows in lockstep without per-thread polling.
 */
import { useSyncExternalStore } from "react";
import type { EnvironmentId } from "@t3tools/contracts";

import {
  fetchDevtoolsJson,
  hasConnectedEnvironment,
  subscribeEnvironmentConnected,
} from "./devtoolsClient";
import type {
  ShipQueueDepRepoSummary,
  ShipQueueDepsPayload,
  ShipQueueJob,
} from "./devtoolsShipQueueTypes";
import { ensureCapabilities } from "./devtoolsStreams";

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
const ACTIVE_DEP_ATTEMPT_STATES = new Set([
  "preparing",
  "ready",
  "failed",
  "merging",
  "cancelling",
]);

export function sanitizeDepDisplayText(raw: string | null | undefined, maxLen = 280): string {
  if (!raw) return "";
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function expandDepHolds(
  depsRepos: ReadonlyArray<ShipQueueDepRepoSummary>,
): ReadonlyArray<ShipQueueDepRepoSummary> {
  return depsRepos.flatMap((h) =>
    h.checkoutHolds && h.checkoutHolds.length > 0 ? h.checkoutHolds : [h],
  );
}

export function findActionableDepHoldForJob(
  job: Pick<ShipQueueJob, "repo" | "worktree" | "state" | "display_state" | "waiting_for">,
  depsRepos: ReadonlyArray<ShipQueueDepRepoSummary>,
): ShipQueueDepRepoSummary | null {
  const rawState = (job.state ?? job.display_state ?? "").toLowerCase();
  if (
    !/^(queued|pending|running|active|waiting|ci|pushed|parked|needs-root|deploy)/.test(rawState)
  ) {
    return null;
  }
  const waitingFor = job.waiting_for?.trim().toLowerCase();
  if (waitingFor && waitingFor !== "dependencies") return null;
  const jobRepo = (job.repo ?? "").trim().toLowerCase();
  if (!jobRepo) return null;
  for (const hold of expandDepHolds(depsRepos)) {
    if (hold.holding !== true) continue;
    if (hold.attemptStatus && ACTIVE_DEP_ATTEMPT_STATES.has(hold.attemptStatus)) continue;
    const target = hold.repo.trim().toLowerCase();
    if (!target) continue;
    const repoMatches =
      jobRepo === target ||
      jobRepo.replaceAll("/", "_") === target.replaceAll("/", "_") ||
      jobRepo.endsWith(`/${target}`);
    if (!repoMatches) continue;
    if (hold.reportScope === "checkout" && hold.checkoutPath && job.worktree) {
      if (job.worktree.replace(/\/+$/, "") !== hold.checkoutPath.replace(/\/+$/, "")) continue;
    }
    return hold;
  }
  return null;
}

export interface SharedShipQueueDepsSnapshot {
  readonly payload: ShipQueueDepsPayload | null;
  readonly error: string | null;
  readonly scanningRepos: Readonly<Record<string, string | null>>;
  readonly decidingRepos: Readonly<Record<string, string | null>>;
}

const EMPTY_DEPS: SharedShipQueueDepsSnapshot = {
  payload: null,
  error: null,
  scanningRepos: {},
  decidingRepos: {},
};

const EMPTY_SUBSCRIBE = () => () => {};
const EMPTY_GET = () => EMPTY_DEPS;

const STALE_REVALIDATE_MS = 15_000;
const SCAN_POLL_MS = 5_000;
// A scan runs a Renovate lookup that can take up to 30 minutes; keep polling past that.
const MAX_SCAN_POLL_TICKS = 420;

interface DepsEntry {
  readonly subscribe: (listener: () => void) => () => void;
  readonly subscribePassive: (listener: () => void) => () => void;
  readonly getSnapshot: () => SharedShipQueueDepsSnapshot;
  snapshot: SharedShipQueueDepsSnapshot;
  listeners: Set<() => void>;
  passiveListeners: Set<() => void>;
  inFlight: AbortController | null;
  lastFetchedMs: number;
  fetchSeq: number;
  scanTimer: ReturnType<typeof setInterval> | null;
  scanTicks: number;
  unsubConnect: (() => void) | null;
}

const entries = new Map<EnvironmentId, DepsEntry>();

export function depScanKey(hold: {
  readonly reportId?: string | null;
  readonly status: string;
  readonly scannedAt?: number | null;
  readonly error?: string | null;
}): string {
  return `${hold.reportId ?? ""}:${hold.status}:${hold.scannedAt ?? ""}:${hold.error ?? ""}`;
}

function getOrCreateEntry(environmentId: EnvironmentId): DepsEntry {
  let entry = entries.get(environmentId);
  if (!entry) {
    const created: DepsEntry = {
      subscribe: (listener) => {
        const wasEmpty = created.listeners.size === 0;
        created.listeners.add(listener);
        if (wasEmpty) startEntry(environmentId, created);
        else fetchDeps(environmentId, false, true);
        return () => {
          created.listeners.delete(listener);
          teardownIfUnused(created);
        };
      },
      subscribePassive: (listener) => {
        created.passiveListeners.add(listener);
        return () => {
          created.passiveListeners.delete(listener);
        };
      },
      getSnapshot: () => created.snapshot,
      snapshot: EMPTY_DEPS,
      listeners: new Set(),
      passiveListeners: new Set(),
      inFlight: null,
      lastFetchedMs: 0,
      fetchSeq: 0,
      scanTimer: null,
      scanTicks: 0,
      unsubConnect: null,
    };
    entries.set(environmentId, created);
    entry = created;
  }
  return entry;
}

function emit(entry: DepsEntry): void {
  for (const listener of entry.listeners) {
    listener();
  }
  for (const listener of entry.passiveListeners) {
    listener();
  }
}

function stopScanPoll(entry: DepsEntry): void {
  if (entry.scanTimer !== null) {
    clearInterval(entry.scanTimer);
    entry.scanTimer = null;
  }
  entry.scanTicks = 0;
}

function pruneResolvedRepoKeys(
  tracked: Readonly<Record<string, string | null>>,
  payload: ShipQueueDepsPayload | null,
): Readonly<Record<string, string | null>> {
  const keys = Object.keys(tracked);
  if (keys.length === 0) return tracked;
  const holds = expandDepHolds(payload?.repos ?? []);
  let changed = false;
  const next: Record<string, string | null> = {};
  for (const repo of keys) {
    const prevKey = tracked[repo] ?? null;
    const stillMatches = holds.some(
      (r) => r.repo === repo && r.holding === true && depScanKey(r) === prevKey,
    );
    if (!stillMatches) {
      changed = true;
      continue;
    }
    next[repo] = prevKey;
  }
  return changed ? next : tracked;
}

function fetchDeps(environmentId: EnvironmentId, force: boolean, skipIfInFlight = false): void {
  const entry = getOrCreateEntry(environmentId);
  if (!hasConnectedEnvironment(environmentId)) return;
  const now = Date.now();
  if (entry.inFlight && (!force || skipIfInFlight)) return;
  if (!force && entry.lastFetchedMs > 0 && now - entry.lastFetchedMs < STALE_REVALIDATE_MS) {
    return;
  }

  entry.inFlight?.abort();
  const controller = new AbortController();
  entry.inFlight = controller;
  const seq = ++entry.fetchSeq;

  void ensureCapabilities(environmentId).then((caps) => {
    if (controller.signal.aborted || entry.fetchSeq !== seq) return;
    if (caps.unsupported || caps.capabilities?.tools.shipQueue === false) {
      entry.inFlight = null;
      entry.lastFetchedMs = Date.now();
      return;
    }
    const query = force ? { _r: String(seq) } : undefined;
    void fetchDevtoolsJson<{ readonly deps?: ShipQueueDepsPayload }>(
      environmentId,
      "/approvals/pending",
      {
        ...(query ? { query } : {}),
        signal: controller.signal,
      },
    ).then((res) => {
      if (controller.signal.aborted || entry.fetchSeq !== seq) return;
      entry.inFlight = null;
      entry.lastFetchedMs = Date.now();
      const depsPayload = res.data?.deps;
      if (res.ok && depsPayload) {
        const nextScanning = pruneResolvedRepoKeys(entry.snapshot.scanningRepos, depsPayload);
        const nextDeciding = pruneResolvedRepoKeys(entry.snapshot.decidingRepos, depsPayload);
        if (Object.keys(nextScanning).length === 0 && Object.keys(nextDeciding).length === 0) {
          stopScanPoll(entry);
        }
        entry.snapshot = {
          payload: depsPayload,
          error: null,
          scanningRepos: nextScanning,
          decidingRepos: nextDeciding,
        };
        emit(entry);
      } else if (!res.ok && res.status !== 404 && res.error) {
        entry.snapshot = {
          ...entry.snapshot,
          error: res.error,
        };
        emit(entry);
      }
    });
  });
}

function ensureScanPoll(environmentId: EnvironmentId, entry: DepsEntry): void {
  if (entry.listeners.size === 0 || entry.scanTimer !== null) return;
  if (
    Object.keys(entry.snapshot.scanningRepos).length === 0 &&
    Object.keys(entry.snapshot.decidingRepos).length === 0
  ) {
    return;
  }
  entry.scanTicks = 0;
  entry.scanTimer = setInterval(() => {
    entry.scanTicks += 1;
    // Skip tick if a forced fetch is still in flight so >5s responses are not aborted (L3).
    fetchDeps(environmentId, true, true);
    if (entry.scanTicks >= MAX_SCAN_POLL_TICKS) {
      stopScanPoll(entry);
      entry.snapshot = {
        ...entry.snapshot,
        scanningRepos: {},
        decidingRepos: {},
      };
      emit(entry);
    }
  }, SCAN_POLL_MS);
}

function startEntry(environmentId: EnvironmentId, entry: DepsEntry): void {
  if (!entry.unsubConnect) {
    entry.unsubConnect = subscribeEnvironmentConnected(environmentId, () => {
      fetchDeps(environmentId, true, false);
    });
  }
  ensureScanPoll(environmentId, entry);
  fetchDeps(environmentId, false, true);
}

function teardownIfUnused(entry: DepsEntry): void {
  if (entry.listeners.size > 0) return;
  entry.inFlight?.abort();
  entry.inFlight = null;
  stopScanPoll(entry);
  entry.unsubConnect?.();
  entry.unsubConnect = null;
  if (entry.snapshot !== EMPTY_DEPS) {
    entry.snapshot = EMPTY_DEPS;
    entry.lastFetchedMs = 0;
    emit(entry);
  }
}

export function refreshSharedShipQueueDeps(environmentId: EnvironmentId): void {
  const entry = entries.get(environmentId);
  if (!entry || entry.listeners.size === 0) return;
  fetchDeps(environmentId, true, false);
}

export function markRepoDepsScanning(
  environmentId: EnvironmentId,
  repo: string,
  prevReportKey: string,
): void {
  const entry = getOrCreateEntry(environmentId);
  entry.snapshot = {
    ...entry.snapshot,
    scanningRepos: { ...entry.snapshot.scanningRepos, [repo]: prevReportKey },
  };
  emit(entry);
  ensureScanPoll(environmentId, entry);
  if (entry.listeners.size > 0) {
    fetchDeps(environmentId, true, false);
  }
}

export function markRepoDepsDeciding(
  environmentId: EnvironmentId,
  repo: string,
  prevReportKey: string,
): void {
  const entry = getOrCreateEntry(environmentId);
  entry.snapshot = {
    ...entry.snapshot,
    decidingRepos: { ...entry.snapshot.decidingRepos, [repo]: prevReportKey },
  };
  emit(entry);
  ensureScanPoll(environmentId, entry);
  if (entry.listeners.size > 0) {
    fetchDeps(environmentId, true, false);
  }
}

export function useSharedShipQueueDeps(
  environmentId: EnvironmentId | null,
  enabled = true,
): SharedShipQueueDepsSnapshot {
  const entry = enabled && environmentId ? getOrCreateEntry(environmentId) : null;
  return useSyncExternalStore(
    entry ? entry.subscribe : EMPTY_SUBSCRIBE,
    entry ? entry.getSnapshot : EMPTY_GET,
    EMPTY_GET,
  );
}
