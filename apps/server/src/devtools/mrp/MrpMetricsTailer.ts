// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Byte-offset JSONL tailer with fs.watch + bounded poll fallback for live training metrics.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { MrpMetricPoint } from "./MrpTypes.ts";

const NEWLINE = 0x0a;
const READ_CHUNK_BYTES = 1024 * 1024;
const MAX_FULL_READ_BYTES = 16 * 1024 * 1024;
const MAX_PARTIAL_LINE_BYTES = 1024 * 1024;
const MAX_METRICS_PER_ROW = 256;
const BOUNDARY_PROBE_BYTES = 64;
const STEP_KEYS = new Set(["step", "global_step"]);
const SAFE_OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

export function parseMetricsRow(line: string, index: number): MrpMetricPoint | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let row: unknown;
  try {
    row = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
  const rec = row as Record<string, unknown>;
  const rawStep = rec.step ?? rec.global_step;
  const step = typeof rawStep === "number" && Number.isFinite(rawStep) ? rawStep : index;
  const metrics: Record<string, number> = {};
  let count = 0;
  for (const [key, value] of Object.entries(rec)) {
    if (STEP_KEYS.has(key)) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    metrics[key] = value;
    count += 1;
    if (count >= MAX_METRICS_PER_ROW) break;
  }
  return { step, metrics };
}

export interface MetricsTailState {
  offset: number;
  ino: number;
  rowIndex: number;
  lastStep: number | null;
  probe: Buffer | null;
}

export function createTailState(): MetricsTailState {
  return { offset: 0, ino: -1, rowIndex: 0, lastStep: null, probe: null };
}

async function readProbe(
  handle: NodeFS.promises.FileHandle,
  offset: number,
  length = Math.min(BOUNDARY_PROBE_BYTES, offset),
): Promise<Buffer | null> {
  if (length <= 0) return null;
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buf, 0, length, offset - length);
  return bytesRead === length ? buf : null;
}

/** True when the bytes just before `state.offset` changed, i.e. the file was rewritten in place. */
async function rewrittenInPlace(
  handle: NodeFS.promises.FileHandle,
  state: MetricsTailState,
): Promise<boolean> {
  if (state.offset <= 0 || state.probe === null) return false;
  const current = await readProbe(handle, state.offset, state.probe.length);
  return current === null || !current.equals(state.probe);
}

export interface TailReadResult {
  readonly reset: boolean;
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly missing: boolean;
}

function parseCompleteLines(
  buf: Buffer,
  state: MetricsTailState,
  onPoint: (point: MrpMetricPoint) => void,
): number {
  let lineStart = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] !== NEWLINE) continue;
    const line = buf.toString("utf8", lineStart, i);
    lineStart = i + 1;
    const fallbackStep = state.lastStep !== null ? state.lastStep : state.rowIndex;
    const point = parseMetricsRow(line, fallbackStep);
    if (point) {
      state.lastStep = point.step;
      state.rowIndex += 1;
      onPoint(point);
    }
  }
  return lineStart;
}

async function openRegularFile(metricsPath: string): Promise<{
  readonly handle: NodeFS.promises.FileHandle;
  readonly stat: NodeFS.Stats;
} | null> {
  let handle: NodeFS.promises.FileHandle;
  try {
    handle = await NodeFS.promises.open(metricsPath, SAFE_OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close().catch(() => undefined);
      return null;
    }
    return { handle, stat };
  } catch {
    await handle.close().catch(() => undefined);
    return null;
  }
}

/**
 * Reads every complete line appended since `state.offset`. A trailing line without a
 * newline is left unread so the next call re-reads it once the writer finishes it.
 * Detects truncation/replacement (inode change, size shrink, or rewritten bytes before the
 * offset) and restarts from 0.
 */
export async function readAppendedRows(
  metricsPath: string,
  state: MetricsTailState,
  options: { readonly maxBytes?: number; readonly onPoint?: (point: MrpMetricPoint) => void } = {},
): Promise<TailReadResult> {
  const opened = await openRegularFile(metricsPath);
  if (opened === null) {
    return { reset: false, points: [], missing: true };
  }
  const { handle, stat } = opened;
  try {
    let reset = false;
    if (
      state.ino !== -1 &&
      (stat.ino !== state.ino ||
        stat.size < state.offset ||
        (await rewrittenInPlace(handle, state)))
    ) {
      reset = true;
      state.offset = 0;
      state.rowIndex = 0;
      state.lastStep = null;
      state.probe = null;
    }
    state.ino = stat.ino;
    const maxBytes = options.maxBytes ?? MAX_FULL_READ_BYTES;
    if (state.offset === 0 && stat.size > maxBytes) {
      state.offset = await alignToNextLine(handle, stat.size - maxBytes);
    }
    const points: Array<MrpMetricPoint> = [];
    const emit = options.onPoint ?? ((pt: MrpMetricPoint) => points.push(pt));
    while (state.offset < stat.size) {
      const want = Math.min(READ_CHUNK_BYTES, stat.size - state.offset);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(buf, 0, want, state.offset);
      if (bytesRead <= 0) break;
      const consumed = parseCompleteLines(buf.subarray(0, bytesRead), state, emit);
      if (consumed === 0) {
        // No newline in this window: a partial row is still being written.
        if (bytesRead >= MAX_PARTIAL_LINE_BYTES && bytesRead === want) {
          state.offset += bytesRead;
          continue;
        }
        break;
      }
      state.offset += consumed;
    }
    state.probe = await readProbe(handle, state.offset);
    return { reset, points, missing: false };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function alignToNextLine(handle: NodeFS.promises.FileHandle, from: number): Promise<number> {
  const probe = Buffer.allocUnsafe(64 * 1024);
  let pos = from;
  for (let tries = 0; tries < 32; tries += 1) {
    const { bytesRead } = await handle.read(probe, 0, probe.length, pos);
    if (bytesRead <= 0) return pos;
    const idx = probe.subarray(0, bytesRead).indexOf(NEWLINE);
    if (idx !== -1) return pos + idx + 1;
    pos += bytesRead;
  }
  return pos;
}

/** Collects metric keys in first-seen order across points. */
export function collectMetricKeys(
  points: ReadonlyArray<MrpMetricPoint>,
  into: Array<string> = [],
): Array<string> {
  const seen = new Set(into);
  for (const point of points) {
    for (const key of Object.keys(point.metrics)) {
      if (seen.has(key)) continue;
      seen.add(key);
      into.push(key);
    }
  }
  return into;
}

function pickPrimaryKey(points: ReadonlyArray<MrpMetricPoint>): string | null {
  for (const preferred of ["loss", "ce", "ce_step"]) {
    if (points.some((p) => preferred in p.metrics)) return preferred;
  }
  const first = points.find((p) => Object.keys(p.metrics).length > 0);
  return first ? (Object.keys(first.metrics)[0] ?? null) : null;
}

/**
 * Min/max bucket downsampling on the primary series. Always keeps the first and last
 * points and each bucket's extremes so spikes survive.
 */
export function downsamplePoints(
  points: ReadonlyArray<MrpMetricPoint>,
  maxPoints: number,
): ReadonlyArray<MrpMetricPoint> {
  const limit = Math.max(3, Math.floor(maxPoints));
  if (points.length <= limit) return points;
  const key = pickPrimaryKey(points);
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const inner = points.length - 2;
  const bucketCount = Math.max(1, Math.floor((limit - 2) / 2));
  const bucketSize = inner / bucketCount;
  const out: Array<MrpMetricPoint> = [first];
  for (let b = 0; b < bucketCount; b += 1) {
    const start = 1 + Math.floor(b * bucketSize);
    const end = Math.min(points.length - 1, 1 + Math.floor((b + 1) * bucketSize));
    if (end <= start) continue;
    let minIdx = start;
    let maxIdx = start;
    if (key !== null) {
      let minVal = Number.POSITIVE_INFINITY;
      let maxVal = Number.NEGATIVE_INFINITY;
      for (let i = start; i < end; i += 1) {
        const v = points[i]!.metrics[key];
        if (v === undefined) continue;
        if (v < minVal) {
          minVal = v;
          minIdx = i;
        }
        if (v > maxVal) {
          maxVal = v;
          maxIdx = i;
        }
      }
    } else {
      maxIdx = end - 1;
    }
    if (minIdx === maxIdx) {
      out.push(points[minIdx]!);
    } else {
      out.push(points[Math.min(minIdx, maxIdx)]!, points[Math.max(minIdx, maxIdx)]!);
    }
  }
  out.push(last);
  return out;
}

export interface MetricsSnapshot {
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly metricKeys: ReadonlyArray<string>;
  readonly totalRows: number;
  readonly downsampled: boolean;
  readonly state: MetricsTailState;
}

export async function readMetricsSnapshot(
  metricsPath: string,
  maxPoints: number,
): Promise<MetricsSnapshot> {
  const limit = Math.max(3, Math.floor(maxPoints));
  const compactAt = Math.max(limit * 2, 1000);
  const state = createTailState();
  let buffer: Array<MrpMetricPoint> = [];
  const metricKeys: Array<string> = [];
  const seenKeys = new Set<string>();
  let totalRows = 0;
  let compacted = false;

  await readAppendedRows(metricsPath, state, {
    onPoint: (point) => {
      totalRows += 1;
      for (const key of Object.keys(point.metrics)) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        metricKeys.push(key);
      }
      buffer.push(point);
      if (buffer.length >= compactAt) {
        buffer = [...downsamplePoints(buffer, limit)];
        compacted = true;
      }
    },
  });

  const bounded = downsamplePoints(buffer, limit);
  return {
    points: bounded,
    metricKeys,
    totalRows,
    downsampled: compacted || bounded.length !== totalRows,
    state,
  };
}

/**
 * Calls `onChange` (debounced) whenever the run directory reports a change, plus on a
 * bounded fallback interval. Every watcher and timer is released when `signal` aborts.
 */
export function watchMetricsFile(
  metricsPath: string,
  options: {
    readonly pollIntervalMs: number;
    readonly signal: AbortSignal;
    readonly onChange: () => void;
  },
): void {
  const { signal, onChange } = options;
  if (signal.aborted) return;
  let watcher: NodeFS.FSWatcher | null = null;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  const fileName = NodePath.basename(metricsPath);
  const fire = () => {
    if (signal.aborted || debounce !== null) return;
    debounce = setTimeout(() => {
      debounce = null;
      if (!signal.aborted) onChange();
    }, 50);
  };
  try {
    watcher = NodeFS.watch(NodePath.dirname(metricsPath), { persistent: false }, (_ev, name) => {
      if (name === null || name === fileName) fire();
    });
    watcher.on("error", () => {
      watcher?.close();
      watcher = null;
    });
  } catch {
    watcher = null;
  }
  const poll = setInterval(() => {
    if (!signal.aborted) onChange();
  }, options.pollIntervalMs);
  signal.addEventListener(
    "abort",
    () => {
      clearInterval(poll);
      if (debounce !== null) clearTimeout(debounce);
      debounce = null;
      try {
        watcher?.close();
      } catch {
        // already closed
      }
      watcher = null;
    },
    { once: true },
  );
}
