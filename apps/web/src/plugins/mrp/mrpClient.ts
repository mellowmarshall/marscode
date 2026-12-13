/** MRP training-run client: JSON fetchers and EventSource subscriptions over a pluggable transport. */
import type { EnvironmentId } from "@t3tools/contracts";

import {
  buildDevtoolsStreamUrl,
  fetchDevtoolsJson,
  refreshDevtoolsStreamAccess,
  resolveDevtoolsStreamAccessAsync,
  type DevtoolsFetchResult,
} from "../../devtools/devtoolsClient";
import type {
  MrpMetricsAppendEvent,
  MrpRunMetricsResponse,
  MrpRunSummary,
  MrpRunsResponse,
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

export interface MrpClient {
  readonly fetchRuns: (signal?: AbortSignal) => Promise<DevtoolsFetchResult<MrpRunsResponse>>;
  readonly fetchRunMetrics: (
    runId: string,
    options?: { readonly maxPoints?: number; readonly signal?: AbortSignal },
  ) => Promise<DevtoolsFetchResult<MrpRunMetricsResponse>>;
  readonly subscribeRunEvents: (runId: string, handlers: MrpRunEventHandlers) => () => void;
  readonly subscribeRunsEvents: (handlers: MrpRunsEventHandlers) => () => void;
}

function parseData<T>(ev: Event): T | null {
  try {
    const parsed = JSON.parse((ev as MessageEvent<string>).data) as T;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Opens `/mrp/events`, wires named SSE events, and reconnects with backoff until unsubscribed. */
function openMrpEventSource(
  transport: MrpTransport,
  query: Readonly<Record<string, string>>,
  wire: (es: EventSource) => void,
  onConnectionChange?: (live: boolean) => void,
): () => void {
  let closed = false;
  let es: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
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
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    es?.close();
    es = null;
  };
}

export function createMrpClient(transport: MrpTransport): MrpClient {
  return {
    fetchRuns: (signal) => transport.fetchJson<MrpRunsResponse>("/mrp/runs", { signal }),
    fetchRunMetrics: (runId, options = {}) =>
      transport.fetchJson<MrpRunMetricsResponse>(`/mrp/runs/${encodeURIComponent(runId)}/metrics`, {
        query: { maxPoints: String(options.maxPoints ?? 1500) },
        signal: options.signal,
      }),
    subscribeRunEvents: (runId, handlers) =>
      openMrpEventSource(
        transport,
        { runId },
        (es) => {
          es.addEventListener("snapshot", (ev) => {
            const data = parseData<MrpRunMetricsResponse>(ev);
            if (data) handlers.onSnapshot(data, false);
          });
          es.addEventListener("run_reset", (ev) => {
            const data = parseData<MrpRunMetricsResponse>(ev);
            if (data) handlers.onSnapshot(data, true);
          });
          es.addEventListener("metrics_append", (ev) => {
            const data = parseData<MrpMetricsAppendEvent>(ev);
            if (data) handlers.onAppend(data);
          });
          es.addEventListener("run_missing", () => handlers.onMissing?.());
        },
        handlers.onConnectionChange,
      ),
    subscribeRunsEvents: (handlers) =>
      openMrpEventSource(
        transport,
        {},
        (es) => {
          es.addEventListener("runs_changed", (ev) => {
            const data = parseData<{ readonly runs: ReadonlyArray<MrpRunSummary> }>(ev);
            if (data && Array.isArray(data.runs)) handlers.onRuns(data.runs);
          });
        },
        handlers.onConnectionChange,
      ),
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

const environmentClients = new Map<EnvironmentId, MrpClient>();

/** Returns a stable MRP client bound to one environment's devtools auth. */
export function environmentMrpClient(environmentId: EnvironmentId): MrpClient {
  let client = environmentClients.get(environmentId);
  if (!client) {
    client = createMrpClient(environmentTransport(environmentId));
    environmentClients.set(environmentId, client);
  }
  return client;
}
