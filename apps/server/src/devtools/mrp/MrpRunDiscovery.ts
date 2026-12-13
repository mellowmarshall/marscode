// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Filesystem discovery and status of training runs (`metrics.jsonl`) under configured roots.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { MRP_POLL_INTERVAL_MAX_MS, MRP_POLL_INTERVAL_MIN_MS } from "@t3tools/contracts";

import { parseMetricsRow } from "./MrpMetricsTailer.ts";
import {
  MRP_KEY_METRICS,
  type MrpRunEntry,
  type MrpRunStatus,
  type MrpRunSummary,
} from "./MrpTypes.ts";

const METRICS_FILE = "metrics.jsonl";
const MAX_DEPTH = 2;
const MAX_ABS_DEPTH = 4;
const MAX_ENTRIES_PER_DIR = 2000;
const MAX_DIRS_VISITED = 4000;
const MAX_RUNS = 500;
const MAX_ROOTS = 32;
const DISCOVERY_CACHE_TTL_MS = 1000;
const LIVE_WINDOW_MS = 90_000;
const MONITOR_FRESH_MS = 10 * 60_000;
const TAIL_PROBE_BYTES = 64 * 1024;
const MAX_SIDECAR_BYTES = 256 * 1024;
const SKIP_DIR_NAMES = new Set(["node_modules", "__pycache__", "wandb", "checkpoints"]);
const SAFE_OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

export interface MrpRootConfig {
  readonly runRoots: ReadonlyArray<string>;
  readonly pollIntervalMs: number;
}

export interface ResolvedMrpRoots {
  readonly configuredRoots: ReadonlyArray<string>;
  readonly envRoots: ReadonlyArray<string>;
}

export function clampPollIntervalMs(value: number): number {
  if (!Number.isFinite(value)) return 1000;
  return Math.min(MRP_POLL_INTERVAL_MAX_MS, Math.max(MRP_POLL_INTERVAL_MIN_MS, Math.round(value)));
}

function normalizeRootInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const expanded =
    trimmed === "~"
      ? NodeOS.homedir()
      : trimmed.startsWith("~/")
        ? NodePath.join(NodeOS.homedir(), trimmed.slice(2))
        : trimmed;
  if (!NodePath.isAbsolute(expanded)) return null;
  const resolved = NodePath.resolve(expanded);
  return resolved === NodePath.parse(resolved).root ? null : resolved;
}

function dedupe(values: ReadonlyArray<string>): Array<string> {
  return [...new Set(values)];
}

export function resolveMrpRoots(
  config: Pick<MrpRootConfig, "runRoots">,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedMrpRoots {
  const configuredRoots = dedupe(
    config.runRoots.map(normalizeRootInput).filter((v): v is string => v !== null),
  ).slice(0, MAX_ROOTS);
  const envRaw = env.MRP_RUNS_ROOT ?? "";
  const envRoots = dedupe(
    envRaw
      .split(NodePath.delimiter)
      .map(normalizeRootInput)
      .filter((v): v is string => v !== null),
  ).slice(0, MAX_ROOTS);
  return { configuredRoots, envRoots };
}

async function realDirectory(path: string): Promise<string | null> {
  try {
    const real = await NodeFS.promises.realpath(path);
    const stat = await NodeFS.promises.stat(real);
    return stat.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${NodePath.sep}`);
}

async function metricsFileIn(dir: string, rootReal: string): Promise<string | null> {
  const candidate = NodePath.join(dir, METRICS_FILE);
  try {
    const lst = await NodeFS.promises.lstat(candidate);
    if (!lst.isFile()) return null;
    const real = await NodeFS.promises.realpath(candidate);
    return isInside(real, rootReal) ? real : null;
  } catch {
    return null;
  }
}

function slugify(value: string): string {
  const slug = value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
  return slug || "run";
}

function makeRunId(metricsRealPath: string, relLabel: string): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(metricsRealPath)
    .digest("base64url")
    .slice(0, 12);
  return `${slugify(relLabel)}-${hash}`;
}

async function listChildDirs(dir: string): Promise<Array<string>> {
  try {
    const entries = await NodeFS.promises.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIR_NAMES.has(e.name))
      .map((e) => e.name)
      .toSorted()
      .slice(0, MAX_ENTRIES_PER_DIR);
  } catch {
    return [];
  }
}

function buildEntry(rootReal: string, dir: string, metricsPath: string): MrpRunEntry {
  const rel = NodePath.relative(rootReal, dir);
  const parts = rel ? rel.split(NodePath.sep) : [];
  const name = parts.length > 0 ? parts[parts.length - 1]! : NodePath.basename(dir);
  const groupParts = parts.slice(0, -1).filter((p) => p !== "runs");
  const group = groupParts.length > 0 ? groupParts.join("/") : null;
  const label = parts.length > 0 ? parts.join(".") : NodePath.basename(dir);
  return {
    runId: makeRunId(metricsPath, label),
    name,
    group,
    root: rootReal,
    runDir: dir,
    metricsPath,
  };
}

/**
 * Discovers `metrics.jsonl` at depth 0..2 (`runs` skips logical depth, capped by `MAX_ABS_DEPTH` and `MAX_DIRS_VISITED`).
 * Never follows symlinked directories or files; silently skips missing roots.
 */
export async function discoverRuns(roots: ReadonlyArray<string>): Promise<Array<MrpRunEntry>> {
  const out: Array<MrpRunEntry> = [];
  const seenIds = new Set<string>();
  let visited = 0;
  for (const root of roots) {
    if (out.length >= MAX_RUNS || visited >= MAX_DIRS_VISITED) break;
    const rootReal = await realDirectory(root);
    if (rootReal === null) continue;
    const queue: Array<{ dir: string; depth: number; absDepth: number }> = [
      { dir: rootReal, depth: 0, absDepth: 0 },
    ];
    while (queue.length > 0 && out.length < MAX_RUNS && visited < MAX_DIRS_VISITED) {
      const { dir, depth, absDepth } = queue.shift()!;
      visited += 1;
      const metricsPath = await metricsFileIn(dir, rootReal);
      if (metricsPath !== null) {
        const entry = buildEntry(rootReal, dir, metricsPath);
        if (!seenIds.has(entry.runId)) {
          seenIds.add(entry.runId);
          out.push(entry);
        }
        continue;
      }
      if (depth >= MAX_DEPTH || absDepth >= MAX_ABS_DEPTH) continue;
      for (const child of await listChildDirs(dir)) {
        queue.push({
          dir: NodePath.join(dir, child),
          depth: child === "runs" ? depth : depth + 1,
          absDepth: absDepth + 1,
        });
      }
    }
  }
  return out;
}

async function readSmallJson(path: string): Promise<{ value: unknown; mtimeMs: number } | null> {
  let handle: NodeFS.promises.FileHandle | null = null;
  try {
    handle = await NodeFS.promises.open(path, SAFE_OPEN_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SIDECAR_BYTES) return null;
    const buf = Buffer.allocUnsafe(stat.size);
    const { bytesRead } = await handle.read(buf, 0, stat.size, 0);
    return {
      value: JSON.parse(buf.toString("utf8", 0, bytesRead)) as unknown,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readLastRow(metricsPath: string, size: number) {
  if (size <= 0) return null;
  let handle: NodeFS.promises.FileHandle | null = null;
  try {
    handle = await NodeFS.promises.open(metricsPath, SAFE_OPEN_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return null;
    const len = Math.min(TAIL_PROBE_BYTES, stat.size);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await handle.read(buf, 0, len, stat.size - len);
    const lines = buf.toString("utf8", 0, bytesRead).split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const point = parseMetricsRow(lines[i] ?? "", -1);
      if (point) return point;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function stringField(rec: Record<string, unknown>, keys: ReadonlyArray<string>): string | null {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v) return v.toLowerCase();
  }
  return null;
}

function numberField(rec: Record<string, unknown>, keys: ReadonlyArray<string>): number | null {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

const COMPLETED_STATES = new Set([
  "completed",
  "complete",
  "done",
  "finished",
  "succeeded",
  "success",
  "stopped",
  "failed",
  "crashed",
]);
const ACTIVE_STATES = new Set(["running", "active", "live", "training", "started"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function deriveRunStatus(input: {
  readonly nowMs: number;
  readonly mtimeMs: number;
  readonly latestStep: number | null;
  readonly totalSteps: number | null;
  readonly monitorState: string | null;
  readonly monitorFresh: boolean;
  readonly manifestFinished: boolean;
}): MrpRunStatus {
  if (input.monitorState !== null && COMPLETED_STATES.has(input.monitorState)) return "completed";
  if (input.manifestFinished) return "completed";
  if (input.nowMs - input.mtimeMs <= LIVE_WINDOW_MS) return "live";
  if (input.monitorFresh && input.monitorState !== null && ACTIVE_STATES.has(input.monitorState)) {
    return "live";
  }
  if (
    input.totalSteps !== null &&
    input.latestStep !== null &&
    input.latestStep >= input.totalSteps - 1
  ) {
    return "completed";
  }
  return "idle";
}

function pickKeyMetrics(metrics: Readonly<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of MRP_KEY_METRICS) {
    const v = metrics[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export async function inspectRun(
  entry: MrpRunEntry,
  nowMs = Date.now(),
): Promise<MrpRunSummary | null> {
  let stat: NodeFS.Stats;
  try {
    stat = await NodeFS.promises.stat(entry.metricsPath);
  } catch {
    return null;
  }
  const last = await readLastRow(entry.metricsPath, stat.size);
  const monitor = await readSmallJson(NodePath.join(entry.runDir, "monitor_state.json"));
  const manifest = await readSmallJson(NodePath.join(entry.runDir, "run_manifest.json"));
  const monitorRec = asRecord(monitor?.value);
  const manifestRec = asRecord(manifest?.value);
  const monitorState = monitorRec ? stringField(monitorRec, ["status", "state", "phase"]) : null;
  const manifestState = manifestRec ? stringField(manifestRec, ["status", "state"]) : null;
  const manifestFinished =
    (manifestState !== null && COMPLETED_STATES.has(manifestState)) ||
    (manifestRec !== null &&
      ["finished_at", "completed_at", "ended_at", "end_time"].some(
        (k) => manifestRec[k] !== undefined && manifestRec[k] !== null,
      ));
  const totalSteps =
    (manifestRec
      ? numberField(manifestRec, ["total_steps", "max_steps", "num_steps", "steps"])
      : null) ?? (monitorRec ? numberField(monitorRec, ["total_steps", "max_steps"]) : null);
  const latestStep = last?.step ?? null;
  const status = deriveRunStatus({
    nowMs,
    mtimeMs: stat.mtimeMs,
    latestStep,
    totalSteps,
    monitorState,
    monitorFresh: monitor !== null && nowMs - monitor.mtimeMs <= MONITOR_FRESH_MS,
    manifestFinished,
  });
  return {
    runId: entry.runId,
    name: entry.name,
    group: entry.group,
    status,
    updatedAtMs: Math.round(stat.mtimeMs),
    sizeBytes: stat.size,
    latestStep,
    latestMetrics: last ? pickKeyMetrics(last.metrics) : {},
    totalSteps,
  };
}

async function listRunSummaries(
  entries: ReadonlyArray<MrpRunEntry>,
): Promise<Array<MrpRunSummary>> {
  const nowMs = Date.now();
  const summaries = await Promise.all(entries.map((e) => inspectRun(e, nowMs)));
  return summaries
    .filter((s): s is MrpRunSummary => s !== null)
    .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs);
}

interface DiscoveryCacheEntry {
  readonly expiresAtMs: number;
  readonly entries: ReadonlyArray<MrpRunEntry>;
  readonly summaries: ReadonlyArray<MrpRunSummary>;
}

const discoveryCache = new Map<string, DiscoveryCacheEntry>();
const discoveryInFlight = new Map<string, Promise<DiscoveryCacheEntry>>();

function rootsCacheKey(roots: ReadonlyArray<string>): string {
  return [...roots].toSorted().join("\0");
}

async function scanRootsCached(roots: ReadonlyArray<string>): Promise<DiscoveryCacheEntry> {
  const key = rootsCacheKey(roots);
  const now = Date.now();
  const hit = discoveryCache.get(key);
  if (hit && hit.expiresAtMs > now) return hit;
  const active = discoveryInFlight.get(key);
  if (active) return active;
  const promise = (async () => {
    const entries = await discoverRuns(roots);
    const summaries = await listRunSummaries(entries);
    const entry: DiscoveryCacheEntry = {
      expiresAtMs: Date.now() + DISCOVERY_CACHE_TTL_MS,
      entries,
      summaries,
    };
    if (discoveryCache.size >= 32) discoveryCache.clear();
    discoveryCache.set(key, entry);
    return entry;
  })().finally(() => {
    discoveryInFlight.delete(key);
  });
  discoveryInFlight.set(key, promise);
  return promise;
}

/** Shared short-TTL run discovery so concurrent SSE streams and HTTP calls reuse one walk. */
export async function listRunSummariesCached(
  roots: ReadonlyArray<string>,
): Promise<ReadonlyArray<MrpRunSummary>> {
  return (await scanRootsCached(roots)).summaries;
}

export async function findRunById(
  roots: ReadonlyArray<string>,
  runId: string,
): Promise<MrpRunEntry | null> {
  const cached = (await scanRootsCached(roots)).entries.find((e) => e.runId === runId);
  if (cached) return cached;
  const fresh = await discoverRuns(roots);
  return fresh.find((e) => e.runId === runId) ?? null;
}
