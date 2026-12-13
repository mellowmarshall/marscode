/** React hooks for MRP run discovery and one run's live metric stream with pause buffering. */
import { msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { m } from "~/i18n/messages";
import type { DevtoolsFetchResult } from "../../devtools/devtoolsClient";
import { appendCapped } from "./mrpChartMath";
import type { MrpClient } from "./mrpClient";
import type {
  MrpMetricPoint,
  MrpMetricsAppendEvent,
  MrpRunMetricsResponse,
  MrpRunSummary,
  MrpRunsResponse,
} from "./mrpTypes";

export interface MrpRunsState {
  readonly runs: ReadonlyArray<MrpRunSummary>;
  readonly defaultRunId: string | null;
  readonly configuredRoots: ReadonlyArray<string>;
  readonly envRoots: ReadonlyArray<string>;
  readonly loading: boolean;
  readonly error: string | null;
}

const INITIAL_RUNS: MrpRunsState = {
  runs: [],
  defaultRunId: null,
  configuredRoots: [],
  envRoots: [],
  loading: true,
  error: null,
};

function resolveStickyRunId(
  current: string | null,
  runs: ReadonlyArray<MrpRunSummary>,
): string | null {
  if (current !== null && runs.some((r) => r.runId === current)) return current;
  return runs.find((r) => r.status === "live")?.runId ?? runs[0]?.runId ?? null;
}

interface KeyedRuns {
  readonly owner: MrpClient | null;
  readonly value: MrpRunsState;
}

function withRunsResult(
  prev: KeyedRuns,
  client: MrpClient,
  res: DevtoolsFetchResult<MrpRunsResponse>,
): KeyedRuns {
  const base = prev.owner === client ? prev.value : INITIAL_RUNS;
  if (res.ok && res.data && Array.isArray(res.data.runs)) {
    return {
      owner: client,
      value: {
        runs: res.data.runs,
        defaultRunId: resolveStickyRunId(base.defaultRunId, res.data.runs),
        configuredRoots: res.data.configuredRoots,
        envRoots: res.data.envRoots,
        loading: false,
        error: null,
      },
    };
  }
  return {
    owner: client,
    value: {
      ...base,
      loading: false,
      error: res.error ?? m(msg("Unable to load training runs")),
    },
  };
}

const EMPTY_RECHECK_MS = 30_000;

/**
 * Loads the run list and follows `/mrp/events` run changes. With `liveWhen`, no SSE stream opens
 * until it accepts the listed runs; the list is re-fetched every 30s instead.
 */
export function useMrpRuns(
  client: MrpClient | null,
  options: { readonly liveWhen?: (runs: ReadonlyArray<MrpRunSummary>) => boolean } = {},
) {
  const [state, setState] = useState<KeyedRuns>({ owner: client, value: INITIAL_RUNS });
  const value = state.owner === client ? state.value : INITIAL_RUNS;
  const live = options.liveWhen ? options.liveWhen(value.runs) : true;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the run list from the external `/mrp/runs` endpoint (re-checking while quiet)
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    const load = () =>
      void client.fetchRuns(controller.signal).then((res) => {
        if (!controller.signal.aborted) setState((prev) => withRunsResult(prev, client, res));
      });
    load();
    const timer = live ? null : setInterval(load, EMPTY_RECHECK_MS);
    return () => {
      controller.abort();
      if (timer !== null) clearInterval(timer);
    };
  }, [client, live]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external `/mrp/events` SSE run changes
  useEffect(() => {
    if (!client || !live) return;
    const unsubscribe = client.subscribeRunsEvents({
      onRuns: (runs) => {
        setState((prev) => {
          const base = prev.owner === client ? prev.value : INITIAL_RUNS;
          return {
            owner: client,
            value: {
              ...base,
              runs,
              defaultRunId: resolveStickyRunId(base.defaultRunId, runs),
              loading: false,
              error: null,
            },
          };
        });
      },
    });
    return unsubscribe;
  }, [client, live]);

  const refresh = () => {
    if (!client) return;
    void client.fetchRuns().then((res) => setState((prev) => withRunsResult(prev, client, res)));
  };
  return { ...value, refresh };
}

export interface MrpRunView {
  readonly runId: string;
  readonly run: MrpRunSummary | null;
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly metricKeys: ReadonlyArray<string>;
  readonly totalRows: number;
  readonly downsampled: boolean;
  readonly missing: boolean;
  readonly resets: number;
}

function emptyView(runId: string): MrpRunView {
  return {
    runId,
    run: null,
    points: [],
    metricKeys: [],
    totalRows: 0,
    downsampled: false,
    missing: false,
    resets: 0,
  };
}

function applySnapshot(prev: MrpRunView, snap: MrpRunMetricsResponse, reset: boolean): MrpRunView {
  return {
    runId: prev.runId,
    run: snap.run,
    points: snap.points,
    metricKeys: snap.metricKeys,
    totalRows: snap.totalRows,
    downsampled: snap.downsampled,
    missing: false,
    resets: prev.resets + (reset ? 1 : 0),
  };
}

function applyAppend(prev: MrpRunView, event: MrpMetricsAppendEvent): MrpRunView {
  return {
    ...prev,
    run: event.run,
    points: appendCapped(prev.points, event.points),
    metricKeys: event.metricKeys,
    totalRows: event.totalRows,
    missing: false,
  };
}

type PendingUpdate =
  | { readonly kind: "snapshot"; readonly snap: MrpRunMetricsResponse; readonly reset: boolean }
  | { readonly kind: "append"; readonly event: MrpMetricsAppendEvent };

interface PendingBuffer {
  runId: string | null;
  count: number;
  snapshot: { readonly snap: MrpRunMetricsResponse; readonly reset: boolean } | null;
  appendedPoints: ReadonlyArray<MrpMetricPoint>;
  lastAppend: MrpMetricsAppendEvent | null;
}

function emptyPendingBuffer(runId: string | null): PendingBuffer {
  return { runId, count: 0, snapshot: null, appendedPoints: [], lastAppend: null };
}

function enqueuePending(buf: PendingBuffer, update: PendingUpdate): void {
  buf.count += 1;
  if (update.kind === "snapshot") {
    buf.snapshot = { snap: update.snap, reset: update.reset };
    buf.appendedPoints = [];
    buf.lastAppend = null;
    return;
  }
  buf.appendedPoints = appendCapped(buf.appendedPoints, update.event.points);
  buf.lastAppend = update.event;
}

function applyUpdate(prev: MrpRunView, update: PendingUpdate): MrpRunView {
  return update.kind === "snapshot"
    ? applySnapshot(prev, update.snap, update.reset)
    : applyAppend(prev, update.event);
}

function flushPendingBuffer(prev: MrpRunView, buf: PendingBuffer): MrpRunView {
  let next = prev;
  if (buf.snapshot) {
    next = applySnapshot(next, buf.snapshot.snap, buf.snapshot.reset);
  }
  if (buf.lastAppend) {
    next = applyAppend(next, { ...buf.lastAppend, points: buf.appendedPoints });
  }
  return next;
}

/**
 * Subscribes to one run's SSE stream. While paused, updates coalesce into a bounded buffer
 * and the view stays frozen; resuming applies the buffered state cleanly.
 */
export function useMrpRunStream(client: MrpClient | null, runId: string | null) {
  const [view, setView] = useState<MrpRunView | null>(null);
  const [liveFor, setLiveFor] = useState<string | null>(null);
  const [paused, setPausedState] = useState(false);
  const pausedRef = useRef(false);
  const initializedRunIdRef = useRef<string | null>(null);
  const pendingRef = useRef<PendingBuffer>(emptyPendingBuffer(null));
  const [pending, setPending] = useState<{ runId: string | null; count: number }>({
    runId: null,
    count: 0,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the external `/mrp/events?runId=` SSE stream for the selected run
  useEffect(() => {
    if (!client || !runId) return;
    initializedRunIdRef.current = null;
    pendingRef.current = emptyPendingBuffer(runId);
    const apply = (update: PendingUpdate) => {
      // Always render the first snapshot for a newly selected run even if paused so switching runs never shows a blank screen.
      const isInitialSnapshot =
        update.kind === "snapshot" && !update.reset && initializedRunIdRef.current !== runId;
      if (pausedRef.current && !isInitialSnapshot) {
        const buf = pendingRef.current;
        enqueuePending(buf, update);
        setPending({ runId, count: buf.count });
        return;
      }
      if (update.kind === "snapshot") initializedRunIdRef.current = runId;
      setView((prev) =>
        applyUpdate(prev && prev.runId === runId ? prev : emptyView(runId), update),
      );
    };
    const unsubscribe = client.subscribeRunEvents(runId, {
      onSnapshot: (snap, reset) => apply({ kind: "snapshot", snap, reset }),
      onAppend: (event) => apply({ kind: "append", event }),
      onMissing: () =>
        setView((prev) =>
          prev && prev.runId === runId
            ? { ...prev, missing: true }
            : { ...emptyView(runId), missing: true },
        ),
      onConnectionChange: (live) => setLiveFor(live ? runId : null),
    });
    return () => {
      unsubscribe();
      setLiveFor(null);
    };
  }, [client, runId]);

  const setPaused = (next: boolean) => {
    pausedRef.current = next;
    setPausedState(next);
    if (next) return;
    const queued = pendingRef.current;
    pendingRef.current = emptyPendingBuffer(queued.runId);
    setPending({ runId: queued.runId, count: 0 });
    if (queued.count === 0 || queued.runId === null) return;
    const queuedRunId = queued.runId;
    setView((prev) =>
      flushPendingBuffer(
        prev && prev.runId === queuedRunId ? prev : emptyView(queuedRunId),
        queued,
      ),
    );
  };

  const reload = () => {
    if (!client || !runId) return;
    void client.fetchRunMetrics(runId).then((res) => {
      if (!res.ok || !res.data || pausedRef.current) return;
      const snap = res.data;
      setView((prev) =>
        applySnapshot(prev && prev.runId === runId ? prev : emptyView(runId), snap, false),
      );
    });
  };

  return {
    reload,
    view: view && view.runId === runId ? view : null,
    live: runId !== null && liveFor === runId,
    paused,
    setPaused,
    pendingCount: pending.runId === runId ? pending.count : 0,
  };
}
