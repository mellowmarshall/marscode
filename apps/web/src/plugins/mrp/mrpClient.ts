/** MRP training-run client: JSON fetchers and EventSource subscriptions over a pluggable transport. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import {
  buildDevtoolsStreamUrl,
  fetchDevtoolsJson,
  refreshDevtoolsStreamAccess,
  resolveDevtoolsStreamAccessAsync,
  type DevtoolsFetchResult,
} from "../../devtools/devtoolsClient";
import { appendCapped } from "./mrpChartMath";
import type {
  MrpMetricsAppendEvent,
  MrpRunCardsResponse,
  MrpRunMetricsResponse,
  MrpRunSummary,
  MrpRunsResponse,
  MrpWorkspaceCardsResponse,
} from "./mrpTypes";

const MAX_BACKOFF_MS = 30_000;
const INITIAL_BACKOFF_MS = 1_500;

export interface MrpTransport {
  readonly fetchJson: <T>(
    subPath: string,
    options: {
      readonly query?: Readonly<Record<string, string>> | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<DevtoolsFetchResult<T>>;
  readonly resolveStream: (
    subPath: string,
    query: Readonly<Record<string, string>>,
  ) => Promise<{ readonly url: string; readonly withCredentials: boolean } | null>;
  readonly refreshStreamAccess: () => void;
}

export interface MrpRunEventHandlers {
  readonly onSnapshot: (snapshot: MrpRunMetricsResponse, reset: boolean) => void;
  readonly onAppend: (event: MrpMetricsAppendEvent) => void;
  readonly onMissing?: (() => void) | undefined;
  readonly onConnectionChange?: ((live: boolean) => void) | undefined;
}

export interface MrpRunsEventHandlers {
  readonly onRuns: (runs: ReadonlyArray<MrpRunSummary>) => void;
  readonly onConnectionChange?: ((live: boolean) => void) | undefined;
}

/** One client per environment and thread workspace; every request carries that `workspace`. */
export interface MrpClient {
  readonly workspace: string | null;
  readonly fetchRuns: (signal?: AbortSignal) => Promise<DevtoolsFetchResult<MrpRunsResponse>>;
  readonly fetchRunMetrics: (
    runId: string,
    options?: { readonly maxPoints?: number; readonly signal?: AbortSignal },
  ) => Promise<DevtoolsFetchResult<MrpRunMetricsResponse>>;
  readonly fetchRunCards: (
    runId: string,
    signal?: AbortSignal,
  ) => Promise<DevtoolsFetchResult<MrpRunCardsResponse>>;
  readonly fetchWorkspaceCards: (
    signal?: AbortSignal,
  ) => Promise<DevtoolsFetchResult<MrpWorkspaceCardsResponse>>;
  readonly subscribeRunEvents: (runId: string, handlers: MrpRunEventHandlers) => () => void;
  readonly subscribeRunsEvents: (handlers: MrpRunsEventHandlers) => () => void;
  /** Open subscriptions across the shared runs stream and every per-run stream. */
  readonly activeSubscriptions: () => number;
}

function parseData<T>(ev: Event): T | null {
  try {
    const parsed = JSON.parse((ev as MessageEvent<string>).data) as T;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isPluginDisabledProbe(res: DevtoolsFetchResult<unknown>): boolean {
  if (res.status !== 404) return false;
  const dataCode =
    res.data && typeof res.data === "object" && "code" in res.data
      ? (res.data as { readonly code?: unknown }).code
      : undefined;
  return dataCode === "plugin_disabled";
}

function openMrpEventSource(
  transport: MrpTransport,
  query: Readonly<Record<string, string>>,
  wire: (es: EventSource) => void,
  onConnectionChange?: (live: boolean) => void,
  onStreamError?: (signal: AbortSignal) => Promise<"stop" | "retry">,
): () => void {
  let closed = false;
  let es: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let probeCtrl: AbortController | null = null;
  let backoffMs = INITIAL_BACKOFF_MS;

  const scheduleRetry = () => {
    if (closed || retryTimer !== null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      backoffMs = Math.min(MAX_BACKOFF_MS, Math.round(backoffMs * 1.8));
      connect();
    }, backoffMs);
  };

  const connect = () => {
    if (closed) return;
    void transport
      .resolveStream("/mrp/events", query)
      .then((target) => {
        if (closed) return;
        if (!target) {
          onConnectionChange?.(false);
          transport.refreshStreamAccess();
          scheduleRetry();
          return;
        }
        const source = new EventSource(target.url, { withCredentials: target.withCredentials });
        es = source;
        source.onopen = () => {
          if (closed || es !== source) return;
          backoffMs = INITIAL_BACKOFF_MS;
          onConnectionChange?.(true);
        };
        source.onerror = () => {
          if (closed || es !== source) return;
          source.close();
          es = null;
          onConnectionChange?.(false);
          if (onStreamError) {
            probeCtrl?.abort();
            const ctrl = new AbortController();
            probeCtrl = ctrl;
            void onStreamError(ctrl.signal)
              .then((action) => {
                if (closed || ctrl.signal.aborted) return;
                if (action === "stop") return;
                if (!target.withCredentials) transport.refreshStreamAccess();
                scheduleRetry();
              })
              .catch(() => {
                if (closed || ctrl.signal.aborted) return;
                if (!target.withCredentials) transport.refreshStreamAccess();
                scheduleRetry();
              });
            return;
          }
          if (!target.withCredentials) transport.refreshStreamAccess();
          scheduleRetry();
        };
        wire(source);
      })
      .catch(() => {
        if (closed) return;
        onConnectionChange?.(false);
        transport.refreshStreamAccess();
        scheduleRetry();
      });
  };

  connect();
  return () => {
    closed = true;
    probeCtrl?.abort();
    probeCtrl = null;
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    es?.close();
    es = null;
  };
}

interface RunChannel {
  readonly subscribers: Set<MrpRunEventHandlers>;
  close: () => void;
  snapshot: MrpRunMetricsResponse | null;
  missing: boolean;
  live: boolean;
}

function accumulateAppend(
  snapshot: MrpRunMetricsResponse | null,
  event: MrpMetricsAppendEvent,
): MrpRunMetricsResponse | null {
  if (snapshot === null) return null;
  return {
    ...snapshot,
    run: event.run,
    points: appendCapped(snapshot.points, event.points),
    metricKeys: event.metricKeys,
    totalRows: event.totalRows,
  };
}

export function createMrpClient(
  transport: MrpTransport,
  workspace: string | null = null,
): MrpClient {
  const scope: Readonly<Record<string, string>> = workspace ? { workspace } : {};
  const runPath = (runId: string, leaf: string) => `/mrp/runs/${encodeURIComponent(runId)}/${leaf}`;
  // Reference-count the runs SSE stream per client so the thread rail and panel share one stream.
  const runsSubscribers = new Set<MrpRunsEventHandlers>();
  let closeSharedRuns: (() => void) | null = null;
  let lastSharedRuns: ReadonlyArray<MrpRunSummary> | null = null;
  let sharedRunsLive = false;

  const subscribeRunsEvents = (handlers: MrpRunsEventHandlers): (() => void) => {
    runsSubscribers.add(handlers);
    if (lastSharedRuns !== null) handlers.onRuns(lastSharedRuns);
    if (closeSharedRuns !== null) {
      handlers.onConnectionChange?.(sharedRunsLive);
    } else {
      closeSharedRuns = openMrpEventSource(
        transport,
        scope,
        (es) => {
          es.addEventListener("runs_changed", (ev) => {
            const data = parseData<{ readonly runs: ReadonlyArray<MrpRunSummary> }>(ev);
            if (!data || !Array.isArray(data.runs)) return;
            lastSharedRuns = data.runs;
            for (const sub of runsSubscribers) sub.onRuns(data.runs);
          });
        },
        (live) => {
          sharedRunsLive = live;
          for (const sub of runsSubscribers) sub.onConnectionChange?.(live);
        },
        async (signal) => {
          const probe = await transport.fetchJson<MrpRunsResponse>("/mrp/runs", {
            query: scope,
            signal,
          });
          if (signal.aborted || runsSubscribers.size === 0) return "stop";
          if (probe.status === 403 || probe.status === 404) {
            lastSharedRuns = null;
            return "stop";
          }
          return "retry";
        },
      );
    }
    return () => {
      runsSubscribers.delete(handlers);
      if (runsSubscribers.size === 0) {
        closeSharedRuns?.();
        closeSharedRuns = null;
        lastSharedRuns = null;
        sharedRunsLive = false;
      }
    };
  };

  // Reference-count each run's SSE stream so inline timeline widgets and the panel share one stream.
  const runChannels = new Map<string, RunChannel>();

  const subscribeRunEvents = (runId: string, handlers: MrpRunEventHandlers): (() => void) => {
    let channel = runChannels.get(runId);
    if (channel) {
      if (channel.snapshot) handlers.onSnapshot(channel.snapshot, false);
      else if (channel.missing) handlers.onMissing?.();
      handlers.onConnectionChange?.(channel.live);
    } else {
      const created: RunChannel = {
        subscribers: new Set(),
        close: () => undefined,
        snapshot: null,
        missing: false,
        live: false,
      };
      channel = created;
      runChannels.set(runId, created);
      const onSnapshot = (snap: MrpRunMetricsResponse, reset: boolean) => {
        created.snapshot = snap;
        created.missing = false;
        for (const sub of created.subscribers) sub.onSnapshot(snap, reset);
      };
      created.close = openMrpEventSource(
        transport,
        { ...scope, runId },
        (es) => {
          es.addEventListener("snapshot", (ev) => {
            const data = parseData<MrpRunMetricsResponse>(ev);
            if (data) onSnapshot(data, false);
          });
          es.addEventListener("run_reset", (ev) => {
            const data = parseData<MrpRunMetricsResponse>(ev);
            if (data) onSnapshot(data, true);
          });
          es.addEventListener("metrics_append", (ev) => {
            const data = parseData<MrpMetricsAppendEvent>(ev);
            if (!data) return;
            created.snapshot = accumulateAppend(created.snapshot, data);
            created.missing = false;
            for (const sub of created.subscribers) sub.onAppend(data);
          });
          es.addEventListener("run_missing", () => {
            created.missing = true;
            for (const sub of created.subscribers) sub.onMissing?.();
          });
        },
        (live) => {
          created.live = live;
          for (const sub of created.subscribers) sub.onConnectionChange?.(live);
        },
        async (signal) => {
          const probe = await transport.fetchJson<MrpRunMetricsResponse>(
            runPath(runId, "metrics"),
            { query: { ...scope, maxPoints: "1" }, signal },
          );
          if (signal.aborted || runChannels.get(runId) !== created) return "stop";
          if (probe.status === 404) {
            created.snapshot = null;
            if (!isPluginDisabledProbe(probe)) {
              if (!created.missing) {
                created.missing = true;
                for (const sub of created.subscribers) sub.onMissing?.();
              }
            }
            return "stop";
          }
          if (probe.status === 403) {
            created.snapshot = null;
            return "stop";
          }
          return "retry";
        },
      );
    }
    const active = channel;
    active.subscribers.add(handlers);
    return () => {
      active.subscribers.delete(handlers);
      if (active.subscribers.size > 0 || runChannels.get(runId) !== active) return;
      active.close();
      runChannels.delete(runId);
    };
  };

  return {
    workspace,
    fetchRuns: (signal) =>
      transport.fetchJson<MrpRunsResponse>("/mrp/runs", { query: scope, signal }),
    fetchRunMetrics: (runId, options = {}) =>
      transport.fetchJson<MrpRunMetricsResponse>(runPath(runId, "metrics"), {
        query: { ...scope, maxPoints: String(options.maxPoints ?? 1500) },
        signal: options.signal,
      }),
    fetchRunCards: (runId, signal) =>
      transport.fetchJson<MrpRunCardsResponse>(runPath(runId, "cards"), { query: scope, signal }),
    fetchWorkspaceCards: (signal) =>
      transport.fetchJson<MrpWorkspaceCardsResponse>("/mrp/cards", { query: scope, signal }),
    subscribeRunEvents,
    subscribeRunsEvents,
    activeSubscriptions: () => {
      let count = runsSubscribers.size;
      for (const channel of runChannels.values()) count += channel.subscribers.size;
      return count;
    },
  };
}

function environmentTransport(environmentId: EnvironmentId): MrpTransport {
  return {
    fetchJson: (subPath, options) => fetchDevtoolsJson(environmentId, subPath, options),
    resolveStream: async (subPath, query) => {
      const access = await resolveDevtoolsStreamAccessAsync(environmentId);
      if (!access) return null;
      return {
        url: buildDevtoolsStreamUrl(access, subPath, query),
        withCredentials: access.credentials,
      };
    },
    refreshStreamAccess: () => refreshDevtoolsStreamAccess(environmentId),
  };
}

const environmentClients = new Map<string, MrpClient>();
const MAX_CACHED_CLIENTS = 64;

function evictIdleClients(): void {
  for (const [key, cached] of environmentClients) {
    if (cached.activeSubscriptions() === 0) environmentClients.delete(key);
  }
}

/** Returns a stable MRP client bound to one environment's devtools auth and optional thread workspace. */
export function environmentMrpClient(
  environmentId: EnvironmentId,
  workspace: string | null = null,
): MrpClient {
  const key = `${environmentId}\0${workspace ?? ""}`;
  let client = environmentClients.get(key);
  if (!client) {
    if (environmentClients.size >= MAX_CACHED_CLIENTS) evictIdleClients();
    client = createMrpClient(environmentTransport(environmentId), workspace);
    environmentClients.set(key, client);
  }
  return client;
}
