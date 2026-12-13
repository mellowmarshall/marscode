/** Metrics for one inline timeline run: shared SSE while live, one fetch when historical, nothing when collapsed. */
import { useEffect, useState } from "react";

import type { MrpClient } from "./mrpClient";
import type { MrpMetricPoint, MrpRunMetricsResponse, MrpRunSummary } from "./mrpTypes";
import { useMrpRunStream } from "./useMrpTraining";

const HISTORY_MAX_POINTS = 300;

export interface MrpInlineRunMetrics {
  readonly run: MrpRunSummary | null;
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly metricKeys: ReadonlyArray<string>;
  readonly loading: boolean;
}

const IDLE: MrpInlineRunMetrics = { run: null, points: [], metricKeys: [], loading: false };

interface KeyedSnapshot {
  readonly owner: MrpClient;
  readonly runId: string;
  readonly snapshot: MrpRunMetricsResponse | null;
}

export function useMrpInlineRunMetrics(
  client: MrpClient,
  runId: string | null,
  isLive: boolean,
  expanded: boolean,
): MrpInlineRunMetrics {
  const streamRunId = expanded && isLive ? runId : null;
  const fetchRunId = expanded && !isLive ? runId : null;
  const stream = useMrpRunStream(client, streamRunId);
  const [history, setHistory] = useState<KeyedSnapshot | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads a finished run's metrics once from the external `/mrp/runs/:id/metrics` endpoint
  useEffect(() => {
    if (fetchRunId === null) return;
    const controller = new AbortController();
    void client
      .fetchRunMetrics(fetchRunId, { maxPoints: HISTORY_MAX_POINTS, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setHistory({ owner: client, runId: fetchRunId, snapshot: res.ok ? res.data : null });
      });
    return () => controller.abort();
  }, [client, fetchRunId]);

  if (streamRunId !== null) {
    const view = stream.view;
    return view
      ? { run: view.run, points: view.points, metricKeys: view.metricKeys, loading: false }
      : { ...IDLE, loading: true };
  }
  if (fetchRunId !== null) {
    const current =
      history && history.owner === client && history.runId === fetchRunId ? history : null;
    if (current === null) return { ...IDLE, loading: true };
    const snap = current.snapshot;
    return snap
      ? { run: snap.run, points: snap.points, metricKeys: snap.metricKeys, loading: false }
      : IDLE;
  }
  return IDLE;
}
