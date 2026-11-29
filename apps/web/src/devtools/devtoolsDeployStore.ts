/**
 * Shared, ref-counted per-environment store for Ship Queue post-merge deploy prompts (`/ship-queue/deploys`).
 * Zero polling when idle; polls every 3s only while a deploy run is actively executing.
 */
import { useSyncExternalStore } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

import {
  fetchDevtoolsJson,
  hasConnectedEnvironment,
  subscribeEnvironmentConnected,
} from "./devtoolsClient";
import type {
  ShipQueueDeployEnvTarget,
  ShipQueueDeployRepoSummary,
  ShipQueueDeploysPayload,
} from "./devtoolsShipQueueTypes";
import { ensureCapabilities } from "./devtoolsStreams";

export interface SharedShipQueueDeploysSnapshot {
  readonly payload: ShipQueueDeploysPayload | null;
  readonly error: string | null;
}

const EMPTY_DEPLOYS: SharedShipQueueDeploysSnapshot = {
  payload: null,
  error: null,
};

const EMPTY_SUBSCRIBE = () => () => {};
const EMPTY_GET = () => EMPTY_DEPLOYS;

const STALE_REVALIDATE_MS = 10_000;
const RUNNING_POLL_MS = 3_000;

interface DeploysEntry {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => SharedShipQueueDeploysSnapshot;
  snapshot: SharedShipQueueDeploysSnapshot;
  listeners: Set<() => void>;
  inFlight: AbortController | null;
  lastFetchedMs: number;
  fetchSeq: number;
  pollTimer: ReturnType<typeof setInterval> | null;
  unsubConnect: (() => void) | null;
}

const entries = new Map<EnvironmentId, DeploysEntry>();

function emit(entry: DeploysEntry): void {
  for (const listener of entry.listeners) {
    listener();
  }
}

function stopPoll(entry: DeploysEntry): void {
  if (entry.pollTimer !== null) {
    clearInterval(entry.pollTimer);
    entry.pollTimer = null;
  }
}

function syncRunningPoll(environmentId: EnvironmentId, entry: DeploysEntry): void {
  const hasRunning =
    entry.listeners.size > 0 &&
    (entry.snapshot.payload?.repos.some((r) => r.activeRun?.status === "running") ?? false);
  if (!hasRunning) {
    stopPoll(entry);
    return;
  }
  if (entry.pollTimer !== null) return;
  entry.pollTimer = setInterval(() => {
    if (entry.listeners.size === 0) {
      stopPoll(entry);
      return;
    }
    fetchDeploys(environmentId, true, false);
  }, RUNNING_POLL_MS);
}

function fetchDeploys(environmentId: EnvironmentId, force: boolean, allowStale: boolean): void {
  const entry = entries.get(environmentId);
  if (!entry) return;
  if (!hasConnectedEnvironment(environmentId)) return;
  const now = Date.now();
  if (!force && allowStale && now - entry.lastFetchedMs < STALE_REVALIDATE_MS) return;
  if (entry.inFlight) {
    if (!force) return;
    entry.inFlight.abort();
    entry.inFlight = null;
  }

  const seq = ++entry.fetchSeq;
  const ctrl = new AbortController();
  entry.inFlight = ctrl;

  void ensureCapabilities(environmentId)
    .then(async (caps) => {
      if (ctrl.signal.aborted || entry.fetchSeq !== seq) return;
      if (caps.unsupported || caps.capabilities?.tools.shipQueue === false) {
        entry.inFlight = null;
        entry.lastFetchedMs = Date.now();
        return;
      }
      const res = await fetchDevtoolsJson<ShipQueueDeploysPayload>(
        environmentId,
        "/ship-queue/deploys",
        { signal: ctrl.signal },
      );
      if (ctrl.signal.aborted || entry.fetchSeq !== seq) return;
      entry.inFlight = null;
      entry.lastFetchedMs = Date.now();
      if (res.ok && res.data && Array.isArray(res.data.repos)) {
        entry.snapshot = { payload: res.data, error: null };
      } else if (!res.ok) {
        entry.snapshot = {
          ...entry.snapshot,
          error: res.error ?? m(msg("Unable to load deploy prompts")),
        };
      }
      syncRunningPoll(environmentId, entry);
      emit(entry);
    })
    .catch(() => {
      if (entry.fetchSeq !== seq) return;
      entry.inFlight = null;
      entry.lastFetchedMs = Date.now();
    });
}

function startEntry(environmentId: EnvironmentId, entry: DeploysEntry): void {
  if (!entry.unsubConnect) {
    entry.unsubConnect = subscribeEnvironmentConnected(environmentId, () => {
      if (entry.listeners.size > 0) fetchDeploys(environmentId, true, false);
    });
  }
  fetchDeploys(environmentId, false, true);
}

function teardownIfUnused(entry: DeploysEntry): void {
  if (entry.listeners.size > 0) return;
  entry.inFlight?.abort();
  entry.inFlight = null;
  stopPoll(entry);
  entry.unsubConnect?.();
  entry.unsubConnect = null;
}

function getOrCreateEntry(environmentId: EnvironmentId): DeploysEntry {
  let entry = entries.get(environmentId);
  if (!entry) {
    const created: DeploysEntry = {
      subscribe: (listener) => {
        const wasEmpty = created.listeners.size === 0;
        created.listeners.add(listener);
        if (wasEmpty) startEntry(environmentId, created);
        else fetchDeploys(environmentId, false, true);
        return () => {
          created.listeners.delete(listener);
          teardownIfUnused(created);
        };
      },
      getSnapshot: () => created.snapshot,
      snapshot: EMPTY_DEPLOYS,
      listeners: new Set(),
      inFlight: null,
      lastFetchedMs: 0,
      fetchSeq: 0,
      pollTimer: null,
      unsubConnect: null,
    };
    entries.set(environmentId, created);
    entry = created;
  }
  return entry;
}

export function useSharedShipQueueDeploys(
  environmentId: EnvironmentId | null,
  active = true,
): SharedShipQueueDeploysSnapshot {
  const entry = environmentId && active ? getOrCreateEntry(environmentId) : null;
  return useSyncExternalStore(
    entry ? entry.subscribe : EMPTY_SUBSCRIBE,
    entry ? entry.getSnapshot : EMPTY_GET,
    EMPTY_GET,
  );
}

export function refreshSharedShipQueueDeploys(environmentId: EnvironmentId): void {
  const entry = entries.get(environmentId);
  if (!entry || entry.listeners.size === 0) return;
  fetchDeploys(environmentId, true, false);
}

export async function triggerShipQueueDeployAction(
  environmentId: EnvironmentId,
  input: {
    readonly repo: string;
    readonly env: ShipQueueDeployEnvTarget;
    readonly sha?: string | undefined;
    readonly threadId?: string | undefined;
  },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const res = await fetchDevtoolsJson<{ readonly ok?: boolean; readonly error?: string }>(
    environmentId,
    "/ship-queue/deploys/trigger",
    {
      method: "POST",
      body: {
        repo: input.repo,
        env: input.env,
        ...(input.sha ? { sha: input.sha } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      },
    },
  );
  refreshSharedShipQueueDeploys(environmentId);
  if (!res.ok || res.data?.ok === false) {
    return {
      ok: false,
      error: res.data?.error ?? res.error ?? m(msg("Failed to start deploy")),
    };
  }
  return { ok: true };
}

export async function dismissShipQueueDeployAction(
  environmentId: EnvironmentId,
  input: { readonly repo: string; readonly promptId?: string | undefined },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const res = await fetchDevtoolsJson<{ readonly ok?: boolean; readonly error?: string }>(
    environmentId,
    "/ship-queue/deploys/dismiss",
    {
      method: "POST",
      body: {
        repo: input.repo,
        ...(input.promptId ? { promptId: input.promptId } : {}),
      },
    },
  );
  refreshSharedShipQueueDeploys(environmentId);
  if (!res.ok || res.data?.ok === false) {
    return {
      ok: false,
      error: res.data?.error ?? res.error ?? m(msg("Failed to dismiss deploy prompt")),
    };
  }
  return { ok: true };
}

function repoSlugsMatch(repoA: string, repoB: string | null | undefined): boolean {
  const a = repoA.trim().toLowerCase();
  const b = (repoB ?? "").trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

export function selectDeployEntriesForThread(input: {
  readonly repos: ReadonlyArray<ShipQueueDeployRepoSummary>;
  readonly threadId: string;
  readonly repoSlug?: string | null | undefined;
}): ReadonlyArray<ShipQueueDeployRepoSummary> {
  return input.repos.filter((entry) => {
    const prompt = entry.prompt;
    const runningForThread =
      entry.activeRun?.status === "running" && entry.activeRun.threadId === input.threadId;
    if (runningForThread) return true;
    if (!prompt) return false;
    if (prompt.threadIds.length > 0) {
      return prompt.threadIds.includes(input.threadId);
    }
    return repoSlugsMatch(entry.repo, input.repoSlug);
  });
}

export function __resetShipQueueDeploysStoreForTest(): void {
  for (const entry of entries.values()) {
    entry.inFlight?.abort();
    stopPoll(entry);
    entry.unsubConnect?.();
  }
  entries.clear();
}
