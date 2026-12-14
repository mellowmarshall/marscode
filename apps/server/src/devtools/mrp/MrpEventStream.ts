// oxlint-disable effecttsgo/global-timers -- SSE byte streams for live MRP run metrics and run-list changes.
import {
  collectMetricKeys,
  readAppendedRows,
  readMetricsSnapshot,
  watchMetricsFile,
  type MetricsTailState,
} from "./MrpMetricsTailer.ts";
import { inspectRun, listRunSummariesCached } from "./MrpRunDiscovery.ts";
import type { MrpRunEntry, MrpRunMetricsResponse, MrpRunSummary, MrpSseEvent } from "./MrpTypes.ts";

const APPEND_BATCH_POINTS = 1000;
const MAX_BACKLOG_FRAMES = 256;
const RUNS_MIN_INTERVAL_MS = 2000;

interface SseSink {
  readonly send: (event: MrpSseEvent) => void;
  readonly signal: AbortSignal;
  readonly finish: () => void;
}

/**
 * Wraps a ReadableStream controller with bounded buffering. When a slow client lets
 * the backlog exceed `MAX_BACKLOG_FRAMES`, frames are dropped and `onOverflow` runs once
 * the client drains so the producer can resend a full snapshot.
 */
function makeSseStream(
  outer: AbortSignal,
  run: (sink: SseSink, overflow: { onDrain: (() => void) | null }) => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const inner = new AbortController();
  const overflow: { onDrain: (() => void) | null } = { onDrain: null };
  let overflowed = false;
  let closeController: (() => void) | null = null;

  const finish = () => {
    if (!inner.signal.aborted) inner.abort();
    outer.removeEventListener("abort", finish);
    closeController?.();
    closeController = null;
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        closeController = () => {
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        if (outer.aborted) {
          finish();
          return;
        }
        outer.addEventListener("abort", finish, { once: true });
        const send = (event: MrpSseEvent) => {
          if (inner.signal.aborted) return;
          if ((controller.desiredSize ?? 0) <= -MAX_BACKLOG_FRAMES) {
            overflowed = true;
            return;
          }
          try {
            controller.enqueue(
              encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
            );
          } catch {
            finish();
          }
        };
        run({ send, signal: inner.signal, finish }, overflow);
      },
      pull(controller) {
        if (!overflowed || (controller.desiredSize ?? 0) <= 0) return;
        overflowed = false;
        overflow.onDrain?.();
      },
      cancel() {
        finish();
      },
    },
    new CountQueuingStrategy({ highWaterMark: 16 }),
  );
}

async function buildSnapshot(
  entry: MrpRunEntry,
  maxPoints: number,
): Promise<{
  response: MrpRunMetricsResponse;
  state: MetricsTailState;
  keys: Array<string>;
} | null> {
  const run = await inspectRun(entry);
  if (run === null) return null;
  const snap = await readMetricsSnapshot(entry.metricsPath, maxPoints);
  return {
    response: {
      run,
      metricKeys: snap.metricKeys,
      points: snap.points,
      totalRows: snap.totalRows,
      downsampled: snap.downsampled,
    },
    state: snap.state,
    keys: [...snap.metricKeys],
  };
}

export async function buildRunMetricsResponse(
  entry: MrpRunEntry,
  maxPoints: number,
): Promise<MrpRunMetricsResponse | null> {
  return (await buildSnapshot(entry, maxPoints))?.response ?? null;
}

/** Live SSE stream for one run: `snapshot`, then `metrics_append` / `run_reset` as the file changes. */
export function createMrpRunEventStream(
  outer: AbortSignal,
  options: {
    readonly entry: MrpRunEntry;
    readonly pollIntervalMs: number;
    readonly maxPoints: number;
  },
): ReadableStream<Uint8Array> {
  const { entry, pollIntervalMs, maxPoints } = options;
  return makeSseStream(outer, (sink, overflow) => {
    let state: MetricsTailState | null = null;
    let keys: Array<string> = [];
    let totalRows = 0;
    let running = false;
    let again = false;
    let missingSent = false;

    const sendSnapshot = async (type: "snapshot" | "run_reset") => {
      const snap = await buildSnapshot(entry, maxPoints);
      if (sink.signal.aborted) return;
      if (snap === null) {
        if (!missingSent) sink.send({ type: "run_missing", runId: entry.runId });
        missingSent = true;
        state = null;
        return;
      }
      missingSent = false;
      state = snap.state;
      keys = snap.keys;
      totalRows = snap.response.totalRows;
      sink.send({ type, ...snap.response });
    };

    const step = async () => {
      if (state === null) {
        await sendSnapshot("run_reset");
        return;
      }
      const res = await readAppendedRows(entry.metricsPath, state);
      if (sink.signal.aborted) return;
      if (res.missing) {
        if (!missingSent) sink.send({ type: "run_missing", runId: entry.runId });
        missingSent = true;
        state = null;
        return;
      }
      if (res.reset) {
        await sendSnapshot("run_reset");
        return;
      }
      if (res.points.length === 0) return;
      collectMetricKeys(res.points, keys);
      totalRows += res.points.length;
      const run: MrpRunSummary | null = await inspectRun(entry);
      if (sink.signal.aborted || run === null) return;
      for (let i = 0; i < res.points.length; i += APPEND_BATCH_POINTS) {
        sink.send({
          type: "metrics_append",
          run,
          points: res.points.slice(i, i + APPEND_BATCH_POINTS),
          metricKeys: keys,
          totalRows,
        });
      }
    };

    const tick = () => {
      if (sink.signal.aborted) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      void step()
        .catch(() => undefined)
        .finally(() => {
          running = false;
          if (again && !sink.signal.aborted) {
            again = false;
            tick();
          }
        });
    };

    overflow.onDrain = () => {
      state = null;
      tick();
    };

    running = true;
    void sendSnapshot("snapshot")
      .catch(() => undefined)
      .finally(() => {
        running = false;
        if (sink.signal.aborted) return;
        watchMetricsFile(entry.metricsPath, {
          pollIntervalMs,
          signal: sink.signal,
          onChange: tick,
        });
        again = false;
        // Rows written between the snapshot read and the watcher start get no file event.
        tick();
      });
  });
}

/** SSE stream of `runs_changed` snapshots whenever discovered runs appear, vanish, or update. */
export function createMrpRunsEventStream(
  outer: AbortSignal,
  options: {
    readonly getRoots: () => Promise<ReadonlyArray<string>>;
    readonly workspace?: string | null;
    readonly pollIntervalMs: number;
  },
): ReadableStream<Uint8Array> {
  const intervalMs = Math.max(RUNS_MIN_INTERVAL_MS, options.pollIntervalMs);
  return makeSseStream(outer, (sink, overflow) => {
    let lastSerialized = "";
    let running = false;
    const tick = () => {
      if (sink.signal.aborted || running) return;
      running = true;
      void options
        .getRoots()
        .then((roots) => listRunSummariesCached(roots, options.workspace ?? null))
        .then((runs) => {
          const serialized = JSON.stringify(runs);
          if (serialized === lastSerialized || sink.signal.aborted) return;
          lastSerialized = serialized;
          sink.send({ type: "runs_changed", runs });
        })
        .catch(() => undefined)
        .finally(() => {
          running = false;
        });
    };
    overflow.onDrain = () => {
      lastSerialized = "";
      tick();
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    sink.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  });
}
