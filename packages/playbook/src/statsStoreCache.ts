// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Incremental directory-mtime and JSONL byte-offset caches for @t3tools/playbook statsStore.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseJsonlRecords } from "./statsParse.ts";
import type { ReviewStatRecord } from "./statsTypes.ts";

const DIR_CACHE_SETTLE_MS = 60_000;
const SHIP_JOB_EMPTY_SETTLE_MS = 24 * 3_600_000;
const JSONL_CACHE_SETTLE_MS = 1_000;
const TAIL_ANCHOR_BYTES = 64;

interface RepoChallengeDirCache {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly records: ReadonlyArray<ReviewStatRecord>;
}

const repoChallengeDirCache = new Map<string, RepoChallengeDirCache>();

export interface ShipJobReadResult {
  readonly record: ReviewStatRecord | null;
  readonly terminal: boolean;
}

interface ShipJobEntryCache {
  readonly mtimeMs: number;
  readonly record: ReviewStatRecord | null;
  readonly settled: boolean;
}

interface ShipJobsRootCache {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly jobNames: ReadonlyArray<string>;
  readonly jobs: Map<string, ShipJobEntryCache>;
}

const shipJobsRootCache = new Map<string, ShipJobsRootCache>();

export interface IncrementalJsonlCacheEntry<T> {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly completeOffset: number;
  readonly tailAnchor: Buffer;
  readonly completeRecords: ReadonlyArray<T>;
  readonly records: ReadonlyArray<T>;
}

const jsonlCache = new Map<string, IncrementalJsonlCacheEntry<ReviewStatRecord>>();

export function isStatSettled(st: NodeFS.Stats, nowMs: number, settleMs: number): boolean {
  return Math.abs(nowMs - st.mtimeMs) >= settleMs && Math.abs(nowMs - st.ctimeMs) >= settleMs;
}

function readExactRange(fd: number, start: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const n = NodeFS.readSync(fd, buf, offset, length - offset, start + offset);
    if (n <= 0) break;
    offset += n;
  }
  return offset === length ? buf : buf.subarray(0, offset);
}

function verifyTailAnchor(fd: number, completeOffset: number, anchor: Buffer): boolean {
  if (anchor.length === 0 || completeOffset < anchor.length) return false;
  const actual = readExactRange(fd, completeOffset - anchor.length, anchor.length);
  return actual.length === anchor.length && actual.equals(anchor);
}

export function readIncrementalJsonlCached<T>(
  cache: Map<string, IncrementalJsonlCacheEntry<T>>,
  path: string,
  parse: (text: string) => ReadonlyArray<T>,
): ReadonlyArray<T> {
  const nowMs = Date.now();
  const prev = cache.get(path);
  try {
    const st = NodeFS.statSync(path);
    if (
      prev &&
      isStatSettled(st, nowMs, JSONL_CACHE_SETTLE_MS) &&
      prev.dev === st.dev &&
      prev.ino === st.ino &&
      prev.size === st.size &&
      prev.mtimeMs === st.mtimeMs &&
      prev.ctimeMs === st.ctimeMs
    ) {
      return prev.records;
    }
  } catch {
    cache.delete(path);
    return [];
  }

  let fd: number | null = null;
  try {
    fd = NodeFS.openSync(path, "r");
    const openedStat = NodeFS.fstatSync(fd);
    if (!openedStat.isFile()) {
      cache.delete(path);
      return [];
    }
    const canTail =
      prev !== undefined &&
      prev.completeOffset > 0 &&
      prev.dev === openedStat.dev &&
      prev.ino === openedStat.ino &&
      openedStat.size > prev.completeOffset &&
      verifyTailAnchor(fd, prev.completeOffset, prev.tailAnchor);

    const from = canTail ? prev.completeOffset : 0;
    const chunk = readExactRange(fd, from, openedStat.size - from);
    const lastNl = chunk.lastIndexOf(0x0a);
    const completeLen = lastNl >= 0 ? lastNl + 1 : 0;
    const addedComplete =
      completeLen > 0 ? parse(chunk.subarray(0, completeLen).toString("utf8")) : [];
    const trailing =
      completeLen < chunk.length ? parse(chunk.subarray(completeLen).toString("utf8")) : [];

    let nextCompleteOffset: number;
    let nextCompleteRecords: ReadonlyArray<T>;
    let nextTailAnchor: Buffer;
    if (canTail && prev) {
      nextCompleteOffset = prev.completeOffset + completeLen;
      nextCompleteRecords =
        addedComplete.length > 0
          ? [...prev.completeRecords, ...addedComplete]
          : prev.completeRecords;
      if (completeLen >= TAIL_ANCHOR_BYTES) {
        nextTailAnchor = Buffer.from(chunk.subarray(completeLen - TAIL_ANCHOR_BYTES, completeLen));
      } else if (completeLen > 0) {
        const merged = Buffer.concat([prev.tailAnchor, chunk.subarray(0, completeLen)]);
        nextTailAnchor = Buffer.from(
          merged.subarray(Math.max(0, merged.length - TAIL_ANCHOR_BYTES)),
        );
      } else {
        nextTailAnchor = prev.tailAnchor;
      }
    } else {
      nextCompleteOffset = completeLen;
      nextCompleteRecords = addedComplete;
      nextTailAnchor =
        completeLen > 0
          ? Buffer.from(chunk.subarray(Math.max(0, completeLen - TAIL_ANCHOR_BYTES), completeLen))
          : Buffer.alloc(0);
    }

    const records =
      trailing.length > 0 ? [...nextCompleteRecords, ...trailing] : nextCompleteRecords;
    cache.set(path, {
      dev: openedStat.dev,
      ino: openedStat.ino,
      size: openedStat.size,
      mtimeMs: openedStat.mtimeMs,
      ctimeMs: openedStat.ctimeMs,
      completeOffset: nextCompleteOffset,
      tailAnchor: nextTailAnchor,
      completeRecords: nextCompleteRecords,
      records,
    });
    return records;
  } catch {
    cache.delete(path);
    return [];
  } finally {
    if (fd !== null) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

export function clearStatsStoreCacheMaps(): void {
  repoChallengeDirCache.clear();
  shipJobsRootCache.clear();
  jsonlCache.clear();
}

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
    cached.dev === st.dev &&
    cached.ino === st.ino &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    isStatSettled(st, nowMs, DIR_CACHE_SETTLE_MS)
  ) {
    return cached.records;
  }
  const records: ReviewStatRecord[] = [];
  for (const file of listDirEntries(repoPath)) {
    if (!file.name.endsWith(".challenge.json")) continue;
    const rec = readChallengeFile(NodePath.join(repoPath, file.name), repoName, file.name);
    if (rec) records.push(rec);
  }
  if (isStatSettled(st, nowMs, DIR_CACHE_SETTLE_MS)) {
    repoChallengeDirCache.set(repoPath, {
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      records,
    });
  } else {
    repoChallengeDirCache.delete(repoPath);
  }
  return records;
}

export function readShipJobsDirRecordsCached(
  shipJobsDir: string,
  nowMs: number,
  readShipJob: (jobDir: string, jobId: string) => ShipJobReadResult,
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
    prev.dev === rootSt.dev &&
    prev.ino === rootSt.ino &&
    prev.mtimeMs === rootSt.mtimeMs &&
    prev.ctimeMs === rootSt.ctimeMs &&
    isStatSettled(rootSt, nowMs, DIR_CACHE_SETTLE_MS);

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
    const { record: rec, terminal } = readShipJob(jobDir, jobName);
    const dirAgeMs = nowMs - dirSt.mtimeMs;
    const settled =
      dirAgeMs >= DIR_CACHE_SETTLE_MS &&
      ((rec !== null && terminal) || (rec === null && dirAgeMs >= SHIP_JOB_EMPTY_SETTLE_MS));
    nextJobs.set(jobName, { mtimeMs: dirSt.mtimeMs, record: rec, settled });
    if (rec) out.push(rec);
  }

  shipJobsRootCache.set(shipJobsDir, {
    dev: rootSt.dev,
    ino: rootSt.ino,
    mtimeMs: rootSt.mtimeMs,
    ctimeMs: rootSt.ctimeMs,
    jobNames,
    jobs: nextJobs,
  });
  return out;
}

export function readReviewStatsJsonlCached(path: string): ReadonlyArray<ReviewStatRecord> {
  return readIncrementalJsonlCached(jsonlCache, path, parseJsonlRecords);
}
