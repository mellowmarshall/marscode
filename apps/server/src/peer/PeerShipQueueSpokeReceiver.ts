// oxlint-disable effecttsgo/node-builtin-import -- Controller-side helpers serving spoke-scoped ship-queue jobs, approvals, and redacted log tails.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import {
  hasPendingChallengeResume,
  isParkedOnChallenge,
  withoutHoldInstruction,
} from "@t3tools/ship-queue/challengeGate";
import {
  cancelRequested,
  isEnded,
  isJobId,
  jobDir,
  jobReviewPath,
  listJobIds,
  MIN_JOB_ID,
  readJob,
} from "@t3tools/ship-queue/jobStore";
import type { JobRecord } from "@t3tools/ship-queue/types";

import type { GuardGrantBroker } from "../devtools/GuardGrantBroker.ts";
import {
  listPendingRequestsForPeerSession,
  resolveRequestForPeerSession,
} from "../devtools/GuardGrantBrokerService.ts";
import type { GuardResolveInput } from "../devtools/GuardRequestResolver.ts";
import { statShipJobLog } from "../devtools/jobs/shipQueueJobLogFile.ts";
import { readShipJobLogTail } from "../devtools/jobs/shipQueueLogTail.ts";

const MAX_SPOKE_TRACKED_IDS = 64;
const MAX_SPOKE_RECENT_SCAN = 100;
const MAX_ENDED_JOB_CACHE = 512;
const NEW_ID_LOOKAHEAD = 3;
const MAX_SPOKE_CHALLENGE_EXCERPT_CHARS = 2_000;
const RESERVED_SUBMIT_THREADS = new Set([
  "ship-queue-system",
  "system-override",
  "thread:system-approvals",
]);

export function isValidRemoteSubmitThreadId(threadId: string, safeThreadIdRe: RegExp): boolean {
  const trimmed = threadId.trim();
  if (!trimmed) return true;
  if (!safeThreadIdRe.test(trimmed)) return false;
  if (RESERVED_SUBMIT_THREADS.has(trimmed)) return false;
  return !trimmed.startsWith("thread:system-approvals:");
}

export function formatUnboundRemoteWarning(
  hasVerifiedThread: boolean,
  bindError?: string | undefined,
): string {
  const why = !hasVerifiedThread
    ? "remote submit did not include a verified thread id"
    : bindError
      ? `controller guard broker bind failed (${bindError})`
      : "controller guard broker binding is unavailable";
  return `ship-queue: warning: ${why}; if the job changes protected files or triggers deploy approval it will fail with reason=unbound on the controller\n`;
}

export interface SpokeShipQueueJobSnapshot {
  readonly id: string;
  readonly repo: string;
  readonly branch: string;
  readonly title: string;
  readonly state: JobRecord["state"];
  readonly threadId: string;
  readonly waitingFor?: JobRecord["waiting_for"] | undefined;
  readonly waitingSince?: string | undefined;
  readonly challengedTip?: string | undefined;
  readonly pr?: number | undefined;
  readonly reason?: string | undefined;
  readonly challengeExcerpt?: string | undefined;
  readonly challengeActionPending?: boolean | undefined;
}

export interface PeerShipQueueSpokeStateResult {
  readonly jobs: ReadonlyArray<SpokeShipQueueJobSnapshot>;
  readonly pendingApprovals: ReadonlyArray<PendingGuardRequest>;
}

export interface PeerShipQueueApprovalDecideResult {
  readonly httpStatus: number;
  readonly found: boolean;
  readonly ok: boolean;
  readonly error?: string | undefined;
}

export interface PeerShipQueueLogResult {
  readonly httpStatus: number;
  readonly logState: "attached" | "no_output" | "unreadable";
  readonly logTail: ReadonlyArray<string>;
}

interface CachedEndedJob {
  readonly originSessionId: string | null;
  readonly snapshot: SpokeShipQueueJobSnapshot | null;
}

function buildJobSnapshot(root: string, job: JobRecord): SpokeShipQueueJobSnapshot | null {
  const threadId = job.thread_id?.trim() ?? "";
  if (!threadId) return null;
  let challengeExcerpt: string | undefined;
  let challengeActionPending = false;
  if (!isEnded(job) && isParkedOnChallenge(job)) {
    challengeActionPending =
      hasPendingChallengeResume(root, job.id) || cancelRequested(root, job.id);
    if (!challengeActionPending) {
      try {
        const cleaned = withoutHoldInstruction(
          NodeFS.readFileSync(jobReviewPath(root, job.id), "utf8"),
        ).trim();
        if (cleaned) {
          challengeExcerpt =
            cleaned.length > MAX_SPOKE_CHALLENGE_EXCERPT_CHARS
              ? `${cleaned.slice(0, MAX_SPOKE_CHALLENGE_EXCERPT_CHARS - 1).trimEnd()}…`
              : cleaned;
        }
      } catch {
        // review file not present yet
      }
    }
  }
  return {
    id: job.id,
    repo: job.repo,
    branch: job.branch,
    title: job.title,
    state: job.state,
    threadId,
    ...(job.waiting_for ? { waitingFor: job.waiting_for } : {}),
    ...(job.waiting_since ? { waitingSince: job.waiting_since } : {}),
    ...(job.challenged_tip ? { challengedTip: job.challenged_tip } : {}),
    ...(job.pr !== undefined ? { pr: job.pr } : {}),
    ...(job.reason ? { reason: job.reason } : {}),
    ...(challengeExcerpt ? { challengeExcerpt } : {}),
    ...(challengeActionPending ? { challengeActionPending: true } : {}),
  };
}

/**
 * Stateful, bounded controller reader for spoke ship-queue polling.
 * Avoids rescanning the full `jobs/` directory and re-reading immutable ended `job.json` files
 * on every 2s/30s spoke tick.
 */
export function createSpokeStateReader(root: string, broker?: GuardGrantBroker | undefined) {
  let initialized = false;
  let seenMaxId = MIN_JOB_ID - 1;
  const knownOpenIds = new Set<string>();
  const endedCache = new Map<string, CachedEndedJob>();

  const cacheEnded = (id: string, entry: CachedEndedJob) => {
    endedCache.delete(id);
    endedCache.set(id, entry);
    if (endedCache.size > MAX_ENDED_JOB_CACHE) {
      const oldest = endedCache.keys().next().value;
      if (oldest !== undefined) endedCache.delete(oldest);
    }
  };

  const inspectId = (id: string, session: string): SpokeShipQueueJobSnapshot | null => {
    const cached = endedCache.get(id);
    if (cached !== undefined) {
      knownOpenIds.delete(id);
      return cached.originSessionId === session ? cached.snapshot : null;
    }
    const job = readJob(root, id);
    if (!job) {
      if (!NodeFS.existsSync(jobDir(root, id))) knownOpenIds.delete(id);
      return null;
    }
    const ended = isEnded(job);
    const snapshot = buildJobSnapshot(root, job);
    if (ended) {
      knownOpenIds.delete(id);
      cacheEnded(id, {
        originSessionId: job.origin_session_id?.trim() || null,
        snapshot,
      });
    } else {
      knownOpenIds.add(id);
    }
    return job.origin_session_id === session ? snapshot : null;
  };

  const advanceSeenIds = (): string[] => {
    const found: string[] = [];
    let misses = 0;
    for (let n = seenMaxId + 1; misses < NEW_ID_LOOKAHEAD; n += 1) {
      const id = String(n);
      if (NodeFS.existsSync(jobDir(root, id))) {
        found.push(id);
        knownOpenIds.add(id);
        seenMaxId = n;
        misses = 0;
      } else {
        misses += 1;
      }
    }
    return found;
  };

  return function readSpokeState(input: {
    readonly originSessionId: string;
    readonly trackedJobIds?: ReadonlyArray<string> | undefined;
  }): PeerShipQueueSpokeStateResult {
    const session = input.originSessionId.trim();
    if (!session) return { jobs: [], pendingApprovals: [] };

    if (!initialized) {
      initialized = true;
      for (const id of listJobIds(root, { open: true })) {
        knownOpenIds.add(id);
      }
      const allIds = listJobIds(root);
      if (allIds.length > 0) {
        seenMaxId = Math.max(seenMaxId, Number(allIds[allIds.length - 1]));
      }
      for (const id of allIds.slice(-MAX_SPOKE_RECENT_SCAN)) {
        const job = readJob(root, id);
        if (!job) continue;
        if (isEnded(job)) {
          knownOpenIds.delete(id);
          cacheEnded(id, {
            originSessionId: job.origin_session_id?.trim() || null,
            snapshot: buildJobSnapshot(root, job),
          });
        } else {
          knownOpenIds.add(id);
        }
      }
    }

    const candidateIds = new Set<string>([...listJobIds(root, { open: true }), ...knownOpenIds]);
    for (const id of advanceSeenIds()) {
      candidateIds.add(id);
    }
    for (const id of (input.trackedJobIds ?? []).slice(0, MAX_SPOKE_TRACKED_IDS)) {
      if (isJobId(id)) candidateIds.add(id);
    }

    const jobs: SpokeShipQueueJobSnapshot[] = [];
    const included = new Set<string>();
    for (const id of candidateIds) {
      const snap = inspectId(id, session);
      if (snap) {
        jobs.push(snap);
        included.add(id);
      }
    }
    // Include recent cached ended jobs for this session (bounded to last 100 cache entries) so newly
    // started/reconnected spokes still observe recent completions without disk I/O.
    const recentCached = [...endedCache.entries()].slice(-MAX_SPOKE_RECENT_SCAN);
    for (const [id, entry] of recentCached) {
      if (included.has(id)) continue;
      if (entry.originSessionId === session && entry.snapshot) {
        jobs.push(entry.snapshot);
        included.add(id);
      }
    }

    const pendingApprovals = broker ? listPendingRequestsForPeerSession(broker, root, session) : [];
    return { jobs, pendingApprovals };
  };
}

export async function decideSpokeApprovalOnController(input: {
  readonly root: string;
  readonly broker?: GuardGrantBroker | undefined;
  readonly originSessionId: string;
  readonly requestId: string;
  readonly resolve: GuardResolveInput;
}): Promise<PeerShipQueueApprovalDecideResult> {
  if (!input.broker) {
    return { httpStatus: 503, found: false, ok: false, error: "Guard broker is unavailable" };
  }
  const res = resolveRequestForPeerSession(
    input.broker,
    input.root,
    input.originSessionId,
    input.requestId,
    input.resolve,
  );
  if ("forbidden" in res) {
    return {
      httpStatus: 403,
      found: false,
      ok: false,
      error: "Approval request does not belong to this peer link session",
    };
  }
  if (!res.found) {
    return {
      httpStatus: 200,
      found: false,
      ok: false,
      error: "Approval request is no longer pending",
    };
  }
  if (res.error) {
    return { httpStatus: 400, found: true, ok: false, error: res.error };
  }
  if (res.persisted) {
    const saved = await res.persisted;
    if (!saved) {
      return { httpStatus: 500, found: true, ok: false, error: "Failed to persist guard grant" };
    }
  }
  return { httpStatus: 200, found: true, ok: true };
}

export function readJobLogOnController(input: {
  readonly root: string;
  readonly jobId: string;
  readonly includeLive?: boolean | undefined;
}): PeerShipQueueLogResult {
  if (!isJobId(input.jobId)) {
    return { httpStatus: 400, logState: "unreadable", logTail: [] };
  }
  const jobsDir = NodePath.join(input.root, "jobs");
  const tail = readShipJobLogTail(statShipJobLog(jobsDir, input.jobId));
  const job = readJob(input.root, input.jobId);
  const live = input.includeLive !== false && (job === null || !isEnded(job));
  const liveTail = live
    ? readShipJobLogTail(statShipJobLog(jobsDir, input.jobId, "ci-live.log"))
    : null;
  const combined =
    liveTail && liveTail.length > 0
      ? [
          ...(tail ?? []),
          "--- live CI output ---",
          ...liveTail.map((l) => (l.startsWith("  ") ? l : `  ${l}`)),
        ]
      : tail;
  return {
    httpStatus: 200,
    logState: combined === null ? "unreadable" : combined.length > 0 ? "attached" : "no_output",
    logTail: combined ?? [],
  };
}
