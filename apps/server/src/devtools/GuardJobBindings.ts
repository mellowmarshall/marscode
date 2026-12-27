// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Broker-held job id -> verified submitter thread, persisted atomically (0600) across server restarts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isEnded, isJobId, readJob } from "@t3tools/ship-queue/jobStore";

import type { QueueWorkerTrust } from "./GuardQueueWorker.ts";
import { canonicalCwd } from "./GuardSocketPath.ts";

const MAX_JOB_BINDINGS = 1024;
const MAX_STATE_FILE_BYTES = 256 * 1024;
const BIND_WINDOW_MS = 120_000;
const JOB_BINDINGS_FILENAME = "job-bindings.json";

/** Reserved verified thread identifier for threadless system-submitted jobs (e.g. Renovate auto_deps). */
export const SYSTEM_JOB_THREAD_ID = "ship-queue-system";
/** A job still open after this long is stale; its binding goes so the table cannot fill for good. */
export const JOB_BINDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface JobBinding {
  readonly threadId: string;
  readonly worktree: string;
  readonly branch: string;
  readonly boundAtMs: number;
  readonly originEnvironmentId?: string | undefined;
  readonly originSessionId?: string | undefined;
}

export interface RemoteJobBindInput {
  readonly jobId: string;
  readonly threadId: string;
  readonly originEnvironmentId: string;
  readonly originSessionId: string;
  readonly worktree: string;
  readonly branch: string;
}

type BindResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

function isSafeOwnedFile(filePath: string): boolean {
  try {
    const st = NodeFS.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_STATE_FILE_BYTES) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Maps `jobId` to the submitter's kernel-verified thread, worktree, and branch.
 * First binding wins and persists atomically (`0600`) across restarts when a state path is set.
 */
export class GuardJobBindings {
  private readonly bindings = new Map<string, JobBinding>();
  readonly filePath: string | null;

  constructor(options?: {
    readonly signingStateDir?: string | undefined;
    readonly stateFilePath?: string | undefined;
  }) {
    const explicit = options?.stateFilePath?.trim();
    const stateDir = options?.signingStateDir?.trim();
    this.filePath = explicit
      ? NodePath.resolve(explicit)
      : stateDir
        ? NodePath.join(NodePath.resolve(stateDir), JOB_BINDINGS_FILENAME)
        : null;
    this.loadFromDisk();
  }

  get size(): number {
    return this.bindings.size;
  }

  private loadFromDisk(nowMs = Date.now()): void {
    if (!this.filePath || !isSafeOwnedFile(this.filePath)) return;
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const rec = parsed as Record<string, unknown>;
      if (rec.version !== 1 || !Array.isArray(rec.bindings)) return;
      for (const item of rec.bindings) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        const jobId = typeof entry.jobId === "string" ? entry.jobId : "";
        const threadId = typeof entry.threadId === "string" ? entry.threadId.trim() : "";
        const worktree = typeof entry.worktree === "string" ? entry.worktree.trim() : "";
        const branch = typeof entry.branch === "string" ? entry.branch.trim() : "";
        const boundAtMs = typeof entry.boundAtMs === "number" ? entry.boundAtMs : NaN;
        if (!isJobId(jobId) || !threadId || !worktree || !branch || !Number.isFinite(boundAtMs)) {
          continue;
        }
        if (nowMs - boundAtMs > JOB_BINDING_MAX_AGE_MS) continue;
        if (this.bindings.size >= MAX_JOB_BINDINGS) break;
        const originEnvironmentId =
          typeof entry.originEnvironmentId === "string" && entry.originEnvironmentId.trim()
            ? entry.originEnvironmentId.trim()
            : undefined;
        const originSessionId =
          typeof entry.originSessionId === "string" && entry.originSessionId.trim()
            ? entry.originSessionId.trim()
            : undefined;
        this.bindings.set(jobId, {
          threadId,
          worktree: canonicalCwd(worktree),
          branch,
          boundAtMs,
          ...(originEnvironmentId ? { originEnvironmentId } : {}),
          ...(originSessionId ? { originSessionId } : {}),
        });
      }
    } catch {
      // Ignore malformed persistence file and start empty (fail closed).
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const dir = NodePath.dirname(this.filePath);
    let tmpPath: string | null = null;
    try {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dirStat = NodeFS.lstatSync(dir);
      if (
        !dirStat.isDirectory() ||
        dirStat.isSymbolicLink() ||
        (typeof process.getuid === "function" && dirStat.uid !== process.getuid())
      ) {
        return;
      }
      const entries = Array.from(this.bindings.entries(), ([jobId, binding]) => ({
        jobId,
        ...binding,
      }));
      const serialized = `${JSON.stringify({ version: 1, bindings: entries }, null, 2)}\n`;
      tmpPath = `${this.filePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
      const flags =
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        NodeFS.constants.O_WRONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0);
      const fd = NodeFS.openSync(tmpPath, flags, 0o600);
      try {
        NodeFS.writeSync(fd, serialized, undefined, "utf8");
        NodeFS.fchmodSync(fd, 0o600);
      } finally {
        NodeFS.closeSync(fd);
      }
      NodeFS.renameSync(tmpPath, this.filePath);
      tmpPath = null;
    } catch {
      if (tmpPath) {
        try {
          NodeFS.unlinkSync(tmpPath);
        } catch {
          // best-effort cleanup
        }
      }
    }
  }

  /** Drops bindings whose job ended, no longer exists, or outlived `JOB_BINDING_MAX_AGE_MS`. */
  prune(queueRoot: string, nowMs = Date.now()): void {
    let changed = false;
    for (const [jobId, binding] of this.bindings) {
      if (nowMs - binding.boundAtMs > JOB_BINDING_MAX_AGE_MS) {
        this.bindings.delete(jobId);
        changed = true;
        continue;
      }
      const job = readJob(queueRoot, jobId);
      if (!job || isEnded(job)) {
        this.bindings.delete(jobId);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /** Accepts a bind only from the job's own fresh `ship-queue submit` process. */
  bind(
    trust: QueueWorkerTrust,
    input: {
      readonly peerPid: number | undefined;
      readonly threadId: string;
      readonly jobId: string;
      readonly worktree: string;
      readonly branch: string;
    },
    nowMs = Date.now(),
  ): BindResult {
    if (!isJobId(input.jobId)) return { ok: false, error: "invalid job_id" };
    if (!input.threadId) return { ok: false, error: "binding a job requires a verified thread" };
    if (this.bindings.has(input.jobId)) return { ok: false, error: "job is already bound" };
    const job = readJob(trust.queueRoot, input.jobId);
    if (!job || isEnded(job)) return { ok: false, error: "job is not open" };
    const submittedMs = Date.parse(job.submitted_at);
    if (
      !Number.isFinite(submittedMs) ||
      nowMs - submittedMs > BIND_WINDOW_MS ||
      submittedMs > nowMs + 5_000
    ) {
      return { ok: false, error: "job was not just submitted" };
    }
    const worktree = canonicalCwd(job.worktree);
    if (worktree !== canonicalCwd(input.worktree) || job.branch !== input.branch) {
      return { ok: false, error: "bind does not match the job's worktree and branch" };
    }
    if (!input.peerPid) {
      return { ok: false, error: "caller is not this job's ship-queue submit" };
    }
    const submitCheck = trust.checkTrustedSubmitter
      ? trust.checkTrustedSubmitter(input.peerPid, worktree, job.branch)
      : { ok: trust.isTrustedSubmitter(input.peerPid, worktree, job.branch) };
    if (!submitCheck.ok) {
      const detail = "reason" in submitCheck && submitCheck.reason ? `: ${submitCheck.reason}` : "";
      return { ok: false, error: `caller is not this job's ship-queue submit${detail}` };
    }
    if (this.bindings.size >= MAX_JOB_BINDINGS) this.prune(trust.queueRoot, nowMs);
    if (this.bindings.size >= MAX_JOB_BINDINGS) {
      return { ok: false, error: "too many job bindings" };
    }
    this.bindings.set(input.jobId, {
      threadId: input.threadId,
      worktree,
      branch: job.branch,
      boundAtMs: nowMs,
    });
    this.persist();
    return { ok: true };
  }

  /** Binds a server-submitted system job (such as Renovate `auto_deps`) to the owner inbox channel. */
  bindSystem(
    queueRoot: string,
    input: {
      readonly jobId: string;
      readonly worktree: string;
      readonly branch: string;
    },
    nowMs = Date.now(),
  ): BindResult {
    if (!isJobId(input.jobId)) return { ok: false, error: "invalid job_id" };
    if (this.bindings.has(input.jobId)) return { ok: false, error: "job is already bound" };
    const job = readJob(queueRoot, input.jobId);
    if (!job || isEnded(job)) return { ok: false, error: "job is not open" };
    if (job.auto_deps !== true) {
      return { ok: false, error: "system binding is only valid for auto_deps jobs" };
    }
    const worktree = canonicalCwd(job.worktree);
    if (worktree !== canonicalCwd(input.worktree) || job.branch !== input.branch) {
      return { ok: false, error: "bind does not match the job's worktree and branch" };
    }
    if (this.bindings.size >= MAX_JOB_BINDINGS) this.prune(queueRoot, nowMs);
    if (this.bindings.size >= MAX_JOB_BINDINGS) {
      return { ok: false, error: "too many job bindings" };
    }
    this.bindings.set(input.jobId, {
      threadId: SYSTEM_JOB_THREAD_ID,
      worktree,
      branch: job.branch,
      boundAtMs: nowMs,
    });
    this.persist();
    return { ok: true };
  }

  /** Binds a PeerLink-forwarded job submitted by an authenticated full-access spoke to its verified spoke thread. */
  bindRemote(queueRoot: string, input: RemoteJobBindInput, nowMs = Date.now()): BindResult {
    const threadId = input.threadId.trim();
    const originEnvironmentId = input.originEnvironmentId.trim();
    const originSessionId = input.originSessionId.trim();
    if (!isJobId(input.jobId)) return { ok: false, error: "invalid job_id" };
    if (!threadId) return { ok: false, error: "binding a remote job requires a verified thread" };
    if (!originEnvironmentId || !originSessionId) {
      return { ok: false, error: "binding a remote job requires an authenticated peer origin" };
    }
    if (this.bindings.has(input.jobId)) return { ok: false, error: "job is already bound" };
    const job = readJob(queueRoot, input.jobId);
    if (!job || isEnded(job)) return { ok: false, error: "job is not open" };
    const submittedMs = Date.parse(job.submitted_at);
    if (
      !Number.isFinite(submittedMs) ||
      nowMs - submittedMs > BIND_WINDOW_MS ||
      submittedMs > nowMs + 5_000
    ) {
      return { ok: false, error: "job was not just submitted" };
    }
    if (
      job.origin_environment_id !== originEnvironmentId ||
      job.origin_session_id !== originSessionId
    ) {
      return { ok: false, error: "bind does not match the job's peer origin" };
    }
    const worktree = canonicalCwd(job.worktree);
    if (worktree !== canonicalCwd(input.worktree) || job.branch !== input.branch) {
      return { ok: false, error: "bind does not match the job's worktree and branch" };
    }
    if (this.bindings.size >= MAX_JOB_BINDINGS) this.prune(queueRoot, nowMs);
    if (this.bindings.size >= MAX_JOB_BINDINGS) {
      return { ok: false, error: "too many job bindings" };
    }
    this.bindings.set(input.jobId, {
      threadId,
      worktree,
      branch: job.branch,
      boundAtMs: nowMs,
      originEnvironmentId,
      originSessionId,
    });
    this.persist();
    return { ok: true };
  }

  get(jobId: string, nowMs = Date.now()): JobBinding | undefined {
    const binding = this.bindings.get(jobId);
    if (binding && nowMs - binding.boundAtMs > JOB_BINDING_MAX_AGE_MS) {
      this.bindings.delete(jobId);
      this.persist();
      return undefined;
    }
    return binding;
  }

  /** Removes the binding of a job that ended. */
  release(jobId: string): void {
    if (this.bindings.delete(jobId)) {
      this.persist();
    }
  }
}
