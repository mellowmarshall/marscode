// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Review-stats files on disk: challenge records, ship-queue job reviews, review-stats.jsonl.
/**
 * Review verdicts on disk: challenge records, ship-queue job reviews, review-stats.jsonl.
 * Every reader (`playbook stats`, the server's Review Stats) and writer uses this module.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { challengeRecordFromJson, parseStructuredReviewText } from "./statsParse.ts";
import {
  clearStatsStoreCacheMaps,
  isStatSettled,
  listDirEntries,
  readIncrementalJsonlCached,
  readRepoChallengeRecordsCached,
  readReviewStatsJsonlCached,
  readShipJobsDirRecordsCached,
  type IncrementalJsonlCacheEntry,
  type ShipJobReadResult,
} from "./statsStoreCache.ts";
import type { ReviewStatRecord, ReviewStatsPaths } from "./statsTypes.ts";

function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || NodeOS.homedir();
}

function expandHomePath(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return NodePath.join(home, raw.slice(2));
  return raw;
}

function defaultStateHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_STATE_HOME?.trim() || NodePath.join(homeDir(env), ".local", "state");
}

export function defaultPlaybookStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return NodePath.join(defaultStateHome(env), "playbook");
}

export function defaultShipJobsDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = homeDir(env);
  const envRoot = env.SHIP_QUEUE_ROOT?.trim();
  if (envRoot) return NodePath.join(expandHomePath(envRoot, home), "jobs");
  const jsonPath = NodePath.join(home, ".local", "lib", "marscode", "host-guards.json");
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(jsonPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const raw =
        (typeof rec.queueRoot === "string" && rec.queueRoot.trim()) ||
        (typeof rec.queue_root === "string" && rec.queue_root.trim()) ||
        "";
      if (raw) return NodePath.join(expandHomePath(raw, home), "jobs");
    }
  } catch {
    // fall through to legacy host-guards.conf
  }
  for (const p of [
    NodePath.join(home, ".local", "lib", "host-guards.conf"),
    NodePath.join(home, ".local", "lib", "host-guards", "host-guards.conf"),
  ]) {
    try {
      const m = /^queue_root=(.+)$/m.exec(NodeFS.readFileSync(p, "utf8"));
      if (m?.[1]?.trim()) return NodePath.join(expandHomePath(m[1].trim(), home), "jobs");
    } catch {
      continue;
    }
  }
  return NodePath.join(home, ".local", "share", "ship-queue", "jobs");
}

export function defaultReviewStatsJsonlPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.T3_REVIEW_STATS_JSONL?.trim();
  if (override) return override;
  return NodePath.join(defaultStateHome(env), "devtools", "review-stats.jsonl");
}

const FILE_RECORD_SETTLE_MS = 1_000;

interface FileCacheEntry {
  readonly sig: string;
  readonly record: ReviewStatRecord | null;
}

const fileRecordCache = new Map<string, FileCacheEntry>();

interface ShipJobCacheEntry {
  readonly sig: string;
  readonly result: ShipJobReadResult;
}

const shipJobRecordCache = new Map<string, ShipJobCacheEntry>();

function statSig(st: NodeFS.Stats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function cachedRead(
  path: string,
  parse: (st: NodeFS.Stats) => ReviewStatRecord | null,
): ReviewStatRecord | null {
  try {
    const st = NodeFS.statSync(path);
    const sig = statSig(st);
    const nowMs = Date.now();
    const settled = isStatSettled(st, nowMs, FILE_RECORD_SETTLE_MS);
    const cached = fileRecordCache.get(path);
    if (cached && settled && cached.sig === sig) return cached.record;
    const record = parse(st);
    if (settled) {
      fileRecordCache.set(path, { sig, record });
    } else {
      fileRecordCache.delete(path);
    }
    return record;
  } catch {
    fileRecordCache.delete(path);
    return null;
  }
}

function readChallengeFile(fullPath: string, repoDir: string, fileName: string) {
  return cachedRead(fullPath, () => {
    try {
      return challengeRecordFromJson(
        JSON.parse(NodeFS.readFileSync(fullPath, "utf8")) as unknown,
        repoDir,
        fileName,
      );
    } catch {
      return null;
    }
  });
}

const TERMINAL_SHIP_JOB_STATUSES = new Set([
  "done",
  "merged",
  "failed",
  "cancelled",
  "canceled",
  "aborted",
  "rejected",
]);

function isTerminalShipJob(job: Readonly<Record<string, unknown>>): boolean {
  if (typeof job.merged_sha === "string" && job.merged_sha.trim().length > 0) return true;
  if (typeof job.completed_at === "string" && job.completed_at.trim().length > 0) return true;
  if (typeof job.ended_at === "string" && job.ended_at.trim().length > 0) return true;
  if (typeof job.finished_at === "string" && job.finished_at.trim().length > 0) return true;
  const status = typeof job.status === "string" ? job.status.trim().toLowerCase() : "";
  return TERMINAL_SHIP_JOB_STATUSES.has(status);
}

function readShipJob(jobDir: string, jobId: string): ShipJobReadResult {
  const reviewPath = NodePath.join(jobDir, "adversarial-review.md");
  const jobJsonPath = NodePath.join(jobDir, "job.json");
  let reviewSt: NodeFS.Stats;
  try {
    reviewSt = NodeFS.statSync(reviewPath);
  } catch {
    shipJobRecordCache.delete(jobDir);
    return { record: null, terminal: false };
  }
  const jobSt = NodeFS.statSync(jobJsonPath, { throwIfNoEntry: false }) ?? null;
  const nowMs = Date.now();
  const sig = `${statSig(reviewSt)}|${jobSt ? statSig(jobSt) : "missing"}`;
  const settled =
    isStatSettled(reviewSt, nowMs, FILE_RECORD_SETTLE_MS) &&
    (jobSt === null || isStatSettled(jobSt, nowMs, FILE_RECORD_SETTLE_MS));
  const cached = shipJobRecordCache.get(jobDir);
  if (cached && settled && cached.sig === sig) {
    return cached.result;
  }

  let text: string;
  try {
    text = NodeFS.readFileSync(reviewPath, "utf8").slice(0, 256 * 1024);
  } catch {
    shipJobRecordCache.delete(jobDir);
    return { record: null, terminal: false };
  }
  let job: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(jobJsonPath, "utf8"));
    if (parsed && typeof parsed === "object") job = parsed as Record<string, unknown>;
  } catch {
    // job.json is optional
  }
  const review = parseStructuredReviewText(text);
  const result: ShipJobReadResult = {
    terminal: isTerminalShipJob(job),
    record: {
      id: `ship:${jobId}`,
      source: "ship_queue_review",
      timestamp:
        typeof job.submitted_at === "string" && job.submitted_at
          ? job.submitted_at
          : new Date(reviewSt.mtimeMs).toISOString(),
      repo: String(job.repo ?? "unknown"),
      branch: String(job.branch ?? ""),
      commit:
        [job.head_sha, job.merged_sha, job.bootstrap_sha]
          .find((v): v is string => typeof v === "string" && v.trim().length > 0)
          ?.trim() ?? "",
      worktree: String(job.worktree ?? ""),
      threadId: String(job.thread_id ?? ""),
      reviewThreadId: String(job.review_thread_id ?? job.reviewThreadId ?? review.reviewThreadId),
      verdict: review.verdict,
      reviewer: review.reviewer,
      submitter: review.submitter,
      counts: review.counts,
      bypassDetected: false,
      playbookFriction: false,
      rejectedRisesCount: 0,
      fallbackUsed: false,
      durationS: null,
    },
  };
  if (settled) {
    shipJobRecordCache.set(jobDir, { sig, result });
  } else {
    shipJobRecordCache.delete(jobDir);
  }
  return result;
}

/** A queue repo (`owner_name`) and a challenge's repo (`name`) name the same repository. */
function sameRepo(queueRepo: string, challengeRepo: string): boolean {
  const q = queueRepo.toLowerCase();
  const c = challengeRepo.toLowerCase();
  return q === c || q.endsWith(`_${c}`) || q.endsWith(`/${c}`);
}

export interface OverrideDecision {
  readonly repo: string;
  readonly tip: string;
  readonly at: string;
  readonly job: string;
}

const overrideIndexCache = new Map<string, IncrementalJsonlCacheEntry<OverrideDecision>>();

function parseDecisions(text: string): ReadonlyArray<OverrideDecision> {
  const out: OverrideDecision[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof row.repo === "string" &&
        typeof row.tip === "string" &&
        /^[0-9a-f]{40,64}$/i.test(row.tip) &&
        typeof row.at === "string"
      ) {
        out.push({
          repo: row.repo,
          tip: row.tip.toLowerCase(),
          at: row.at,
          job: String(row.job ?? ""),
        });
      }
    } catch {
      // A torn line adds nothing.
    }
  }
  return out;
}

/**
 * Every override decision in the queue's index (`<queue root>/challenge-overrides.jsonl`, beside
 * the jobs directory). The file only grows, so after an append only the new bytes are read.
 */
export function readOverrideDecisions(shipJobsDir: string): ReadonlyArray<OverrideDecision> {
  const indexPath = NodePath.join(NodePath.dirname(shipJobsDir), "challenge-overrides.jsonl");
  return readIncrementalJsonlCached(overrideIndexCache, indexPath, parseDecisions);
}

/**
 * Every stored record by id: challenges, ship-queue job reviews, then the
 * JSONL. A `t3-review:` record (a delegated review thread) for a ship job's
 * review thread fills that job's unknown actors instead of standing alone.
 * EXTRA records (built by the caller, e.g. from live review threads) merge last.
 */
export function collectReviewRecords(
  paths: ReviewStatsPaths = {},
  extra: ReadonlyArray<ReviewStatRecord> = [],
): ReadonlyArray<ReviewStatRecord> {
  const nowMs = Date.now();
  const byId = new Map<string, ReviewStatRecord>();
  const pbDir = paths.playbookStateDir ?? defaultPlaybookStateDir();
  for (const repoEntry of listDirEntries(pbDir)) {
    if (!repoEntry.isDirectory()) continue;
    const repoPath = NodePath.join(pbDir, repoEntry.name);
    for (const rec of readRepoChallengeRecordsCached(
      repoPath,
      repoEntry.name,
      nowMs,
      readChallengeFile,
    )) {
      byId.set(rec.id, rec);
    }
  }
  const shipIdByReviewThread = new Map<string, string>();
  const shipJobsDir = paths.shipJobsDir ?? defaultShipJobsDir();
  // Each override decision credits one challenge: the newest of that repo and challenged tip
  // made before the decision. A later challenge of the same tip gets no credit.
  const challengesByTip = new Map<string, ReviewStatRecord[]>();
  for (const rec of byId.values()) {
    if (rec.source !== "playbook_challenge" || rec.commit.length < 7) continue;
    if (rec.verdict !== "challenged" && rec.verdict !== "rejected_budget") continue;
    const tip = rec.commit.toLowerCase();
    const group = challengesByTip.get(tip);
    if (group) group.push(rec);
    else challengesByTip.set(tip, [rec]);
  }
  for (const decision of readOverrideDecisions(shipJobsDir)) {
    let best: ReviewStatRecord | undefined;
    for (const rec of challengesByTip.get(decision.tip) ?? []) {
      if (!sameRepo(decision.repo, rec.repo) || rec.timestamp > decision.at) continue;
      if (!best || rec.timestamp > best.timestamp) best = rec;
    }
    if (best) {
      const current = byId.get(best.id) ?? best;
      byId.set(best.id, { ...current, overridden: true });
    }
  }
  for (const rec of readShipJobsDirRecordsCached(shipJobsDir, nowMs, readShipJob)) {
    byId.set(rec.id, rec);
    if (rec.reviewThreadId) shipIdByReviewThread.set(rec.reviewThreadId, rec.id);
  }
  const mergeOrInsert = (rec: ReviewStatRecord) => {
    const shipId = rec.reviewThreadId ? shipIdByReviewThread.get(rec.reviewThreadId) : undefined;
    const ship = rec.id.startsWith("t3-review:") && shipId ? byId.get(shipId) : undefined;
    if (ship) {
      byId.set(ship.id, {
        ...ship,
        reviewer:
          ship.reviewer.model === "unknown" || !ship.reviewer.effort ? rec.reviewer : ship.reviewer,
        submitter: ship.submitter.model === "unknown" ? rec.submitter : ship.submitter,
        durationS: ship.durationS ?? rec.durationS,
      });
      return;
    }
    if (!byId.has(rec.id)) byId.set(rec.id, rec);
  };
  for (const rec of readReviewStatsJsonlCached(paths.jsonlPath ?? defaultReviewStatsJsonlPath())) {
    if (rec.id.startsWith("t3-review:")) {
      mergeOrInsert(rec);
      continue;
    }
    if (rec.id.startsWith("challenge:")) {
      const existing = byId.get(rec.id);
      if (existing) {
        byId.set(rec.id, {
          ...existing,
          reviewer:
            existing.reviewer.model === "unknown"
              ? rec.reviewer
              : !existing.reviewer.effort && rec.reviewer.model === existing.reviewer.model
                ? rec.reviewer
                : existing.reviewer,
          submitter:
            existing.submitter.model === "unknown"
              ? rec.submitter
              : !existing.submitter.effort && rec.submitter.model === existing.submitter.model
                ? rec.submitter
                : existing.submitter,
          durationS: existing.durationS ?? rec.durationS,
        });
        continue;
      }
    }
    byId.set(rec.id, rec);
    if (rec.source === "ship_queue_review" && rec.reviewThreadId) {
      shipIdByReviewThread.set(rec.reviewThreadId, rec.id);
    }
  }
  for (const rec of extra) mergeOrInsert(rec);
  return [...byId.values()];
}

interface WrittenIdsCacheEntry {
  readonly sig: string;
  readonly ids: Set<string>;
}

const writtenIdsByPath = new Map<string, WrittenIdsCacheEntry>();
let writeGeneration = 0;

/** Clears all disk-backed statsStore caches so an explicit refresh re-reads live disk state. */
export function clearReviewStatsDiskCaches(): void {
  fileRecordCache.clear();
  shipJobRecordCache.clear();
  overrideIndexCache.clear();
  writtenIdsByPath.clear();
  clearStatsStoreCacheMaps();
}

/** Bumped on every append, so a reader's cache knows its snapshot is stale. */
export const reviewStatsWriteGeneration = () => writeGeneration;

function writtenIds(jsonlPath: string): Set<string> {
  const st = NodeFS.statSync(jsonlPath, { throwIfNoEntry: false }) ?? null;
  if (!st || !st.isFile()) {
    writtenIdsByPath.delete(jsonlPath);
    return new Set();
  }
  const sig = statSig(st);
  const cached = writtenIdsByPath.get(jsonlPath);
  if (cached && cached.sig === sig && isStatSettled(st, Date.now(), FILE_RECORD_SETTLE_MS)) {
    return cached.ids;
  }
  const ids = new Set(readReviewStatsJsonlCached(jsonlPath).map((r) => r.id));
  writtenIdsByPath.set(jsonlPath, { sig, ids });
  return ids;
}

/** Append RECORD once (by id); false when it was already written or the write failed. */
export function appendReviewStatRecord(
  record: ReviewStatRecord,
  jsonlPath: string = defaultReviewStatsJsonlPath(),
): boolean {
  try {
    const seen = writtenIds(jsonlPath);
    if (seen.has(record.id)) return false;
    NodeFS.mkdirSync(NodePath.dirname(jsonlPath), { recursive: true, mode: 0o755 });
    const line = JSON.stringify({
      id: record.id,
      source: record.source,
      timestamp: record.timestamp,
      repo: record.repo,
      branch: record.branch,
      commit: record.commit,
      worktree: record.worktree,
      thread_id: record.threadId,
      review_thread_id: record.reviewThreadId,
      verdict: record.verdict,
      reviewer: record.reviewer,
      submitter: record.submitter,
      counts: record.counts,
      bypass_detected: record.bypassDetected,
      playbook_friction: record.playbookFriction,
      rejected_rises_count: record.rejectedRisesCount,
      fallback_used: record.fallbackUsed,
      duration_s: record.durationS,
    });
    NodeFS.appendFileSync(jsonlPath, `${line}\n`, { mode: 0o600 });
    seen.add(record.id);
    const updatedSt = NodeFS.statSync(jsonlPath, { throwIfNoEntry: false }) ?? null;
    if (updatedSt) {
      writtenIdsByPath.set(jsonlPath, { sig: statSig(updatedSt), ids: seen });
    } else {
      writtenIdsByPath.delete(jsonlPath);
    }
    writeGeneration += 1;
    return true;
  } catch {
    writtenIdsByPath.delete(jsonlPath);
    return false;
  }
}
