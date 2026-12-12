// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Incremental directory-mtime and JSONL byte-offset caches for @t3tools/playbook statsStore.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseJsonlRecords } from "./statsParse.ts";
import type { ReviewStatRecord } from "./statsTypes.ts";

const DIR_CACHE_SETTLE_MS = 60_000;
const SHIP_JOB_EMPTY_SETTLE_MS = 24 * 3_600_000;
const JSONL_CACHE_MIN_BYTES = 4_096;
const JSONL_CACHE_SETTLE_MS = 1_000;

interface RepoChallengeDirCache {
  readonly ino: number;
  readonly mtimeMs: number;
  readonly records: ReadonlyArray<ReviewStatRecord>;
}

const repoChallengeDirCache = new Map<string, RepoChallengeDirCache>();

interface ShipJobEntryCache {
  readonly mtimeMs: number;
  readonly record: ReviewStatRecord | null;
  readonly settled: boolean;
}

interface ShipJobsRootCache {
  readonly ino: number;
  readonly mtimeMs: number;
  readonly jobNames: ReadonlyArray<string>;
  readonly jobs: Map<string, ShipJobEntryCache>;
}

const shipJobsRootCache = new Map<string, ShipJobsRootCache>();

interface JsonlCacheEntry {
  readonly ino: number;
  readonly mtimeMs: number;
  readonly size: number;
  readonly records: ReadonlyArray<ReviewStatRecord>;
}

const jsonlCache = new Map<string, JsonlCacheEntry>();

export function listDirEntries(dir: string): ReadonlyArray<NodeFS.Dirent> {
  try {
    return NodeFS.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function readRepoChallengeRecordsCached(
  repoPath: string,
  repoName: string,
  nowMs: number,
  readChallengeFile: (
    fullPath: string,
    repoDir: string,
    fileName: string,
  ) => ReviewStatRecord | null,
): ReadonlyArray<ReviewStatRecord> {
  let st: NodeFS.Stats;
  try {
    st = NodeFS.statSync(repoPath);
  } catch {
    repoChallengeDirCache.delete(repoPath);
    return [];
  }
  const cached = repoChallengeDirCache.get(repoPath);
  if (
    cached &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    nowMs - st.mtimeMs >= DIR_CACHE_SETTLE_MS
  ) {
    return cached.records;
  }
  const records: ReviewStatRecord[] = [];
  for (const file of listDirEntries(repoPath)) {
    if (!file.name.endsWith(".challenge.json")) continue;
    const rec = readChallengeFile(NodePath.join(repoPath, file.name), repoName, file.name);
    if (rec) records.push(rec);
  }
  if (nowMs - st.mtimeMs >= DIR_CACHE_SETTLE_MS) {
    repoChallengeDirCache.set(repoPath, { ino: st.ino, mtimeMs: st.mtimeMs, records });
  } else {
    repoChallengeDirCache.delete(repoPath);
  }
  return records;
}

export function readShipJobsDirRecordsCached(
  shipJobsDir: string,
  nowMs: number,
  readShipJob: (jobDir: string, jobId: string) => ReviewStatRecord | null,
): ReadonlyArray<ReviewStatRecord> {
  let rootSt: NodeFS.Stats;
  try {
    rootSt = NodeFS.statSync(shipJobsDir);
  } catch {
    shipJobsRootCache.delete(shipJobsDir);
    return [];
  }
  const prev = shipJobsRootCache.get(shipJobsDir);
  const rootUnchanged =
    prev !== undefined &&
    prev.ino === rootSt.ino &&
    prev.mtimeMs === rootSt.mtimeMs &&
    nowMs - rootSt.mtimeMs >= DIR_CACHE_SETTLE_MS;

  const jobNames = rootUnchanged
    ? prev.jobNames
    : listDirEntries(shipJobsDir)
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
  const prevJobs = prev?.jobs ?? new Map<string, ShipJobEntryCache>();
  const nextJobs = new Map<string, ShipJobEntryCache>();
  const out: ReviewStatRecord[] = [];

  for (const jobName of jobNames) {
    const cached = prevJobs.get(jobName);
    if (cached?.settled) {
      nextJobs.set(jobName, cached);
      if (cached.record) out.push(cached.record);
      continue;
    }
    const jobDir = NodePath.join(shipJobsDir, jobName);
    let dirSt: NodeFS.Stats;
    try {
      dirSt = NodeFS.statSync(jobDir);
    } catch {
      continue;
    }
    const rec =
      cached && cached.mtimeMs === dirSt.mtimeMs && nowMs - dirSt.mtimeMs >= DIR_CACHE_SETTLE_MS
        ? cached.record
        : readShipJob(jobDir, jobName);
    const settled =
      nowMs - dirSt.mtimeMs >= DIR_CACHE_SETTLE_MS &&
      (rec !== null || nowMs - dirSt.mtimeMs >= SHIP_JOB_EMPTY_SETTLE_MS);
    nextJobs.set(jobName, { mtimeMs: dirSt.mtimeMs, record: rec, settled });
    if (rec) out.push(rec);
  }

  shipJobsRootCache.set(shipJobsDir, {
    ino: rootSt.ino,
    mtimeMs: rootSt.mtimeMs,
    jobNames,
    jobs: nextJobs,
  });
  return out;
}

export function readReviewStatsJsonlCached(path: string): ReadonlyArray<ReviewStatRecord> {
  let st: NodeFS.Stats;
  try {
    st = NodeFS.statSync(path);
  } catch {
    jsonlCache.delete(path);
    return [];
  }
  const canCache =
    st.size >= JSONL_CACHE_MIN_BYTES || Math.abs(Date.now() - st.mtimeMs) >= JSONL_CACHE_SETTLE_MS;
  const prev = jsonlCache.get(path);
  if (
    canCache &&
    prev &&
    prev.ino === st.ino &&
    prev.size === st.size &&
    prev.mtimeMs === st.mtimeMs
  ) {
    return prev.records;
  }
  const incremental = canCache && prev && prev.ino === st.ino && st.size > prev.size;
  const from = incremental ? prev.size : 0;
  let parsed: ReadonlyArray<ReviewStatRecord>;
  try {
    if (from > 0) {
      const fd = NodeFS.openSync(path, "r");
      try {
        const buf = Buffer.alloc(st.size - from);
        NodeFS.readSync(fd, buf, 0, buf.length, from);
        parsed = parseJsonlRecords(buf.toString("utf8"));
      } finally {
        NodeFS.closeSync(fd);
      }
    } else {
      parsed = parseJsonlRecords(NodeFS.readFileSync(path, "utf8"));
    }
  } catch {
    return prev?.records ?? [];
  }
  const records = incremental && prev ? [...prev.records, ...parsed] : parsed;
  if (canCache) {
    jsonlCache.set(path, { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, records });
  } else {
    jsonlCache.delete(path);
  }
  return records;
}
