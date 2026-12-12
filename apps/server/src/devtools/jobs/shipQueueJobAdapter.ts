// oxlint-disable effecttsgo/global-date -- Pure Ship Queue job record adaptation and log-fact extraction.
import { stripJobSummaryCmdline } from "./managedJobHelpers.ts";
import { shipJobLogSignature, statShipJobLog } from "./shipQueueJobLogFile.ts";
import { readShipJobLogInfo } from "./shipQueueLogParser.ts";
import { postMergeSyncReason, readShipJobLogTail } from "./shipQueueLogTail.ts";
import {
  sanitizeJobText,
  type JobCernoVerdict,
  type JobDetail,
  type JobPidStats,
  type JobSummary,
  type TrackedJobState,
} from "./types.ts";

const JOB_KEY_EPOCH_RE = /^(\d{9,11})-j/;
const MARKER_AT_RE = /\bat=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[+-]\d{2}:?\d{2}|Z))/;

function mapShipState(raw: Record<string, unknown>): TrackedJobState {
  const s = String(raw.state ?? raw.display_state ?? "").toLowerCase();
  if (s === "done" || s === "merged") return "done";
  if (s === "cancelled") return "cancelled";
  if (s === "failed" || s.includes("fail")) return "failed";
  if (s === "queued" || s === "pending") return "queued";
  if (
    s.includes("wait") ||
    s.includes("parked") ||
    s.includes("needs-root") ||
    Boolean((raw.parked as { for?: unknown } | undefined)?.for)
  ) {
    return "waiting";
  }
  return "running";
}

function mapShipPhaseLabel(
  raw: Record<string, unknown>,
  state: TrackedJobState,
  stage: string,
): string {
  const waitingFor =
    typeof raw.waiting_for === "string" ? raw.waiting_for.trim().toLowerCase() : "";
  if (state === "waiting" && waitingFor === "challenge") {
    return "On hold";
  }
  const marker = String(raw.last_marker ?? "").trim();
  const syncExit = raw.sync_exit;
  const hasSync =
    (typeof syncExit === "number" && Number.isFinite(syncExit)) ||
    (typeof syncExit === "string" && syncExit.trim() !== "");
  const deployExit = raw.deploy_exit;
  const hasDeployExit =
    (typeof deployExit === "number" && Number.isFinite(deployExit)) ||
    (typeof deployExit === "string" && deployExit.trim() !== "");
  const rawState = String(raw.state ?? "").toLowerCase();
  const rawDisplay = String(raw.display_state ?? "").toLowerCase();
  const effectiveStage = (stage || String(raw.stage ?? "")).trim().toLowerCase();
  const activeDeployPhase =
    !hasDeployExit &&
    (effectiveStage === "deploy" ||
      effectiveStage === "deploying" ||
      /^DEPLOY_(?:APPROVAL|APPROVED|PHASE_EXIT)\b/i.test(marker) ||
      (!hasSync && /^POST_MERGE\b/i.test(marker)) ||
      rawState === "deploy" ||
      rawState === "deploying" ||
      rawDisplay === "deploy" ||
      rawDisplay === "deploying");
  if (state === "running" && activeDeployPhase) {
    return "Deploying";
  }
  return "Shipping";
}

function resolveShipStartedAt(raw: Record<string, unknown>): string {
  const sub = typeof raw.submitted_at === "string" ? raw.submitted_at : "";
  if (sub && Number.isFinite(Date.parse(sub))) return sub;
  const key = typeof raw.key === "string" ? raw.key : "";
  const m = JOB_KEY_EPOCH_RE.exec(key);
  if (m?.[1]) {
    const sec = Number(m[1]);
    if (Number.isFinite(sec) && sec > 0) return new Date(sec * 1000).toISOString();
  }
  return new Date().toISOString();
}

function resolveShipEndedAt(raw: Record<string, unknown>): string | undefined {
  const marker = typeof raw.last_marker === "string" ? MARKER_AT_RE.exec(raw.last_marker)?.[1] : "";
  for (const candidate of [raw.ended_at, marker]) {
    if (typeof candidate !== "string" || !candidate) continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return undefined;
}

export function shipSummaryId(raw: Record<string, unknown>): string {
  const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
  return `ship:${rawId || `${String(raw.repo ?? "repo")}:${String(raw.branch ?? "job")}`}`;
}

export function isLiveShipState(state: TrackedJobState): boolean {
  return state === "queued" || state === "running" || state === "waiting";
}

function hasFailedSync(raw: Record<string, unknown>): boolean {
  if (raw.sync_exit === undefined || raw.sync_exit === null) return false;
  if (String(raw.sync_exit).trim() === "") return false;
  const exit = Number(raw.sync_exit);
  return Number.isFinite(exit) && exit !== 0;
}

export interface ShipJobLogFacts {
  readonly stage: string;
  readonly hasPostMerge: boolean;
  readonly syncReason?: string | undefined;
  readonly signature: string;
}

const NO_LOG_FACTS: ShipJobLogFacts = { stage: "", hasPostMerge: false, signature: "" };

/**
 * Reads the log only for a job whose summary needs it (a live job's stage, a merged job's missing
 * sync, a failed sync's reason), with one verified stat shared by every reader.
 */
export function readShipJobLogFacts(
  raw: Record<string, unknown>,
  jobsRootDir: string,
): ShipJobLogFacts {
  const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
  const state = mapShipState(raw);
  const live = isLiveShipState(state);
  const failedAfterMergeWithoutSync =
    state === "failed" &&
    (raw.merge_exit === 0 || raw.merge_exit === "0") &&
    (raw.sync_exit === undefined || raw.sync_exit === null || String(raw.sync_exit).trim() === "");
  const syncFailed = hasFailedSync(raw);
  if (!rawId || !(live || failedAfterMergeWithoutSync || syncFailed)) return NO_LOG_FACTS;
  const log = statShipJobLog(jobsRootDir, rawId);
  const liveCiLog = live ? statShipJobLog(jobsRootDir, rawId, "ci-live.log") : null;
  const info =
    live || failedAfterMergeWithoutSync
      ? readShipJobLogInfo(log)
      : { stage: "", hasPostMerge: false };
  const tail = syncFailed ? readShipJobLogTail(log) : null;
  const liveSig = liveCiLog ? shipJobLogSignature(liveCiLog) : "";
  return {
    ...info,
    syncReason: tail ? postMergeSyncReason(tail) : undefined,
    signature: live ? `${shipJobLogSignature(log)}|${liveSig}` : "",
  };
}

export function adaptShipQueueJob(
  raw: Record<string, unknown>,
  hostname: string,
  revision: number,
  logFacts: ShipJobLogFacts = NO_LOG_FACTS,
): JobSummary | null {
  const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
  const id = shipSummaryId(raw);
  const state = mapShipState(raw);
  const live = isLiveShipState(state);
  const stage = live
    ? logFacts.stage || String(raw.stage ?? "").trim()
    : String(raw.stage ?? "").trim();
  const repo = typeof raw.repo === "string" ? raw.repo.trim() : undefined;
  const branch = typeof raw.branch === "string" ? raw.branch.trim() : undefined;
  const title =
    sanitizeJobText(typeof raw.title === "string" ? raw.title : undefined, 160) ||
    branch ||
    (rawId ? `Ship #${rawId}` : "Ship job");
  const routeHost =
    raw.route &&
    typeof raw.route === "object" &&
    typeof (raw.route as { host?: unknown }).host === "string"
      ? String((raw.route as { host: string }).host).trim()
      : undefined;
  const syncReason = logFacts.syncReason;
  const endedAt = live ? undefined : resolveShipEndedAt(raw);
  const enrichedShipJob: Record<string, unknown> =
    stage || logFacts.hasPostMerge || syncReason
      ? {
          ...raw,
          ...(stage ? { stage } : {}),
          ...(logFacts.hasPostMerge ? { post_merge: true } : {}),
          ...(syncReason ? { sync_reason: syncReason } : {}),
        }
      : raw;

  return {
    id,
    revision,
    source: "ship-queue",
    kind: "ship",
    title,
    ...(branch ? { subtitle: branch } : {}),
    phaseLabel: mapShipPhaseLabel(enrichedShipJob, state, stage),
    state,
    binding: {
      ...(typeof raw.thread_id === "string" && raw.thread_id.trim()
        ? { threadId: raw.thread_id.trim() }
        : {}),
      ...(repo ? { repo, project: repo } : {}),
      ...(branch ? { branch } : {}),
      ...(typeof raw.worktree === "string" && raw.worktree.trim()
        ? { worktreePath: raw.worktree.trim() }
        : {}),
      host: routeHost || hostname,
    },
    timing: {
      startedAt: resolveShipStartedAt(raw),
      ...(endedAt ? { endedAt } : {}),
    },
    cancellable: live && /^[0-9]{1,16}$/.test(rawId),
    shipJob: enrichedShipJob,
  };
}

export interface LiveShipCernoAttachment {
  readonly cerno: JobCernoVerdict;
  readonly anomaly?: string | undefined;
  readonly pidStats: JobPidStats;
}

/** Attaches live `cerno` supervision state onto a live `ship:<id>` summary without creating a duplicate job row. */
export function attachShipJobCernoSummary(
  summary: JobSummary,
  attached: LiveShipCernoAttachment | undefined,
  includeCmdline: boolean,
): JobSummary {
  if (!attached || !isLiveShipState(summary.state)) return summary;
  const enriched: JobSummary = {
    ...summary,
    cerno: attached.cerno,
    ...(attached.anomaly ? { anomaly: attached.anomaly } : {}),
    pidStats: attached.pidStats,
  };
  return includeCmdline ? enriched : stripJobSummaryCmdline(enriched);
}

/** Attaches live `cerno` verdict and PID stats onto a live `ship:<id>` detail payload. */
export function attachShipJobCernoDetail(
  detail: JobDetail,
  summary: JobSummary,
  attached: LiveShipCernoAttachment | undefined,
): JobDetail {
  if (!attached || !isLiveShipState(summary.state)) return detail;
  return { ...detail, cerno: attached.cerno, pidStats: attached.pidStats };
}
