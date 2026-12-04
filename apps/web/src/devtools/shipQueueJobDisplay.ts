/** Display status, liveness, elapsed duration, and safe PR URL derivation for ship-queue jobs. */
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import { parseShipJobStartMs, resolveShipJobEndMs } from "./shipJobTiming";

const SAFE_GH_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export function exitNum(value: number | string | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** The job's GitHub `owner/name`: its `pr_repo`, else its queue `repo`, which the queue keys by `owner/name`. */
export function resolveShipJobGhRepo(job: ShipQueueJob): string | null {
  for (const candidate of [job.pr_repo, job.repo]) {
    const value = candidate?.trim();
    if (value && SAFE_GH_REPO_RE.test(value)) return value;
  }
  return null;
}

export function buildSafePrUrl(job: ShipQueueJob): string | null {
  const ghRepo = resolveShipJobGhRepo(job);
  if (!ghRepo) return null;
  const prNum = typeof job.pr === "number" ? job.pr : Number(job.pr);
  if (!Number.isInteger(prNum) || prNum <= 0) return null;
  return `https://github.com/${ghRepo}/pull/${prNum}`;
}

export function isShipQueueJobLive(job: ShipQueueJob): boolean {
  const raw = (job.state ?? job.display_state ?? "").toLowerCase();
  return /^(queued|pending|running|active|waiting|ci|pushed|parked|needs-root|deploy)/.test(raw);
}

function formatDurationSeconds(totalSeconds: number): string {
  const secs = Math.max(0, Math.floor(totalSeconds));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) {
    return `${mins}m ${String(remSecs).padStart(2, "0")}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, "0")}m`;
}

export function formatShipJobElapsed(job: ShipQueueJob, nowMs: number): string | null {
  const startMs = parseShipJobStartMs(job);
  if (startMs === null) return null;
  if (isShipQueueJobLive(job)) {
    return formatDurationSeconds((nowMs - startMs) / 1000);
  }
  const endMs = resolveShipJobEndMs(job);
  return endMs !== null && endMs >= startMs
    ? formatDurationSeconds((endMs - startMs) / 1000)
    : null;
}

export function resolveShipJobDisplayState(job: ShipQueueJob): string {
  const raw = (job.display_state ?? job.state ?? "unknown").trim();
  const lower = raw.toLowerCase();
  const stageLower = (job.stage ?? "").trim().toLowerCase();
  const syncExit = exitNum(job.sync_exit);
  const deployExit = exitNum(job.deploy_exit);
  if (isShipQueueJobLive(job)) {
    const waitingFor = (job.waiting_for ?? "").trim().toLowerCase();
    if (waitingFor === "challenge") {
      return "on hold";
    }
    const marker = (job.last_marker ?? "").trim();
    if (
      deployExit === null &&
      (stageLower === "deploy" ||
        stageLower === "deploying" ||
        /^DEPLOY_(?:APPROVAL|APPROVED|PHASE_EXIT)\b/i.test(marker) ||
        (syncExit === null && /^POST_MERGE\b/i.test(marker)) ||
        lower.startsWith("deploy"))
    ) {
      return "deploying";
    }
    if (stageLower === "deployed" || syncExit === 0 || deployExit === 0) {
      return "post-merge";
    }
  } else if (lower.startsWith("deploy")) {
    return "deploying";
  }
  return raw || "unknown";
}

export function shipQueueStatusVariant(
  status: string,
): "info" | "success" | "warning" | "error" | "secondary" | "outline" {
  const s = status.toLowerCase();
  if (/fail|error|refus|cancel/.test(s)) return "error";
  if (/done|merged|pass/.test(s)) return "success";
  if (/wait|queue|park|hold|root|approv/.test(s)) return "warning";
  if (/run|active|ci|merge|deploy|ship|push/.test(s)) return "info";
  return "outline";
}
