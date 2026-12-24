// oxlint-disable effecttsgo/node-builtin-import -- Detach threads whose worktrees and branches were reaped by completed ship-queue jobs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Stream from "effect/Stream";

import { forkDomainEventReconnectLoop } from "./BackgroundReconcileScheduler.ts";
import type { ShipQueueBridgeUpdate } from "./ShipQueueBridge.ts";
import type { JobSummary } from "./types.ts";

const MAX_PROCESSED_JOB_IDS = 500;
const MAX_PENDING_DETACHES = 200;
const DEFAULT_STREAM_RECONNECT_MS = 2_000;

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const IDLE_OR_TERMINAL_THREAD_STATUSES = new Set(["idle", ...TERMINAL_RUN_STATUSES]);

export interface DetachableThread {
  readonly id: string;
  readonly projectId?: string | undefined;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly activeRunId?: string | null | undefined;
  readonly status?: string | undefined;
  readonly pendingRuntimeRequest?: unknown | null | undefined;
  readonly pendingBackgroundTasks?:
    | ReadonlyArray<Pick<OrchestrationV2PendingBackgroundTask, "kind" | "awaited">>
    | undefined;
}

export interface ShipQueueWorktreeDetacherOptions {
  readonly findThreadsByWorktreePath: (
    worktreePath: string,
  ) => Promise<ReadonlyArray<DetachableThread>>;
  readonly getThreadById?: (threadId: string) => Promise<DetachableThread | null>;
  readonly isBranchRemoved?: (input: {
    readonly threadId: string;
    readonly projectId?: string | undefined;
    readonly branch: string;
  }) => Promise<boolean>;
  readonly detachThread: (input: {
    readonly threadId: string;
    readonly expectedWorktreePath: string;
    readonly expectedBranch: string | null;
  }) => Promise<void>;
  readonly pathExists?: (path: string) => boolean;
  readonly streamDomainEvents?: Stream.Stream<OrchestrationV2DomainEvent, unknown> | undefined;
  readonly streamReconnectDelayMs?: number | undefined;
}

interface PendingWorktreeDetach {
  readonly threadId: string;
  readonly projectId: string | undefined;
  readonly expectedWorktreePath: string;
  readonly resolvedWorktree: string;
  readonly expectedBranch: string | null;
}

function isThreadBusy(thread: DetachableThread): boolean {
  if (thread.activeRunId != null) return true;
  if (thread.pendingRuntimeRequest != null) return true;
  if (
    thread.pendingBackgroundTasks &&
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks)
  ) {
    return true;
  }
  if (thread.status !== undefined && !IDLE_OR_TERMINAL_THREAD_STATUSES.has(thread.status)) {
    return true;
  }
  return false;
}

function matchesPendingTarget(
  thread: DetachableThread | null,
  pending: PendingWorktreeDetach,
): thread is DetachableThread {
  return (
    thread !== null &&
    thread.worktreePath === pending.expectedWorktreePath &&
    thread.branch === pending.expectedBranch
  );
}

export class ShipQueueWorktreeDetacher {
  private readonly options: ShipQueueWorktreeDetacherOptions;
  private readonly pathExists: (path: string) => boolean;
  private readonly processedJobIds = new Set<string>();
  private readonly inFlightJobIds = new Set<string>();
  private readonly pendingDetaches = new Map<string, PendingWorktreeDetach>();
  private readonly inFlightPendingThreads = new Set<string>();
  private readonly recheckPendingThreads = new Set<string>();
  private eventFiber: Fiber.Fiber<void, unknown> | null = null;
  private disposed = false;

  constructor(options: ShipQueueWorktreeDetacherOptions) {
    this.options = options;
    this.pathExists = options.pathExists ?? ((target) => NodeFS.existsSync(target));
    if (options.streamDomainEvents) {
      this.eventFiber = forkDomainEventReconnectLoop({
        streamDomainEvents: options.streamDomainEvents,
        reconnectDelayMs: options.streamReconnectDelayMs ?? DEFAULT_STREAM_RECONNECT_MS,
        isDisposed: () => this.disposed,
        onReconnect: () => {
          void this.flushPending();
        },
        onEvent: (event) => this.handleDomainEvent(event),
      });
    }
  }

  get pendingCount(): number {
    return this.pendingDetaches.size;
  }

  handleUpdate(update: ShipQueueBridgeUpdate): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const candidates: JobSummary[] = [];
    for (const id of update.changedIds) {
      const job = update.jobs.get(id);
      if (
        job &&
        job.kind === "ship" &&
        job.state === "done" &&
        !this.processedJobIds.has(job.id) &&
        !this.inFlightJobIds.has(job.id)
      ) {
        this.inFlightJobIds.add(job.id);
        candidates.push(job);
      }
    }
    if (candidates.length === 0) return Promise.resolve();
    return this.processCandidates(candidates);
  }

  handleDomainEvent(event: OrchestrationV2DomainEvent): void {
    if (this.disposed || this.pendingDetaches.size === 0) return;
    const pending = this.pendingDetaches.get(event.threadId);
    if (!pending) return;

    switch (event.type) {
      case "thread.deleted":
        this.pendingDetaches.delete(event.threadId);
        return;
      case "thread.metadata-updated":
        if (
          event.payload.worktreePath !== pending.expectedWorktreePath ||
          event.payload.branch !== pending.expectedBranch
        ) {
          this.pendingDetaches.delete(event.threadId);
        }
        return;
      case "run.updated":
        if (TERMINAL_RUN_STATUSES.has(event.payload.status)) {
          this.scheduleFlush(event.threadId);
        }
        return;
      case "runtime-request.updated":
        if (event.payload.status !== "pending") {
          this.scheduleFlush(event.threadId);
        }
        return;
      case "subagent.updated":
        if (!isOrchestrationV2WorkActive(event.payload.status)) {
          this.scheduleFlush(event.threadId);
        }
        return;
      case "provider-thread.updated":
        if (!backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])) {
          this.scheduleFlush(event.threadId);
        }
        return;
      case "provider-session.updated":
        if (event.payload.status !== "starting" && event.payload.status !== "running") {
          this.scheduleFlush(event.threadId);
        }
        return;
      case "provider-session.detached":
      case "run.background-work-cancelled":
      case "thread.pull-request-synced":
      case "thread.pull-request-link-updated":
        this.scheduleFlush(event.threadId);
        return;
      case "turn-item.updated": {
        const item = event.payload;
        if (
          turnItemUpdateCanEndBackgroundWork(item) ||
          ((item.type === "secret_request" || item.type === "link_request") &&
            item.status !== "waiting")
        ) {
          this.scheduleFlush(event.threadId);
        }
        return;
      }
      default:
        return;
    }
  }

  async flushPending(threadId?: string): Promise<void> {
    if (this.disposed) return;
    if (threadId !== undefined) {
      await this.flushPendingThread(threadId);
      return;
    }
    const ids = [...this.pendingDetaches.keys()];
    for (const id of ids) {
      if (this.disposed) return;
      await this.flushPendingThread(id);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.processedJobIds.clear();
    this.inFlightJobIds.clear();
    this.pendingDetaches.clear();
    this.inFlightPendingThreads.clear();
    this.recheckPendingThreads.clear();
    const fiber = this.eventFiber;
    this.eventFiber = null;
    if (fiber) {
      await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
    }
  }

  private markProcessed(jobId: string): void {
    this.processedJobIds.add(jobId);
    while (this.processedJobIds.size > MAX_PROCESSED_JOB_IDS) {
      const oldest = this.processedJobIds.values().next().value;
      if (oldest === undefined) break;
      this.processedJobIds.delete(oldest);
    }
  }

  private recordPending(entry: PendingWorktreeDetach): void {
    this.pendingDetaches.delete(entry.threadId);
    this.pendingDetaches.set(entry.threadId, entry);
    while (this.pendingDetaches.size > MAX_PENDING_DETACHES) {
      const oldest = this.pendingDetaches.keys().next().value;
      if (oldest === undefined) break;
      this.pendingDetaches.delete(oldest);
    }
  }

  private scheduleFlush(threadId: string): void {
    if (this.disposed || !this.pendingDetaches.has(threadId)) return;
    if (this.inFlightPendingThreads.has(threadId)) {
      this.recheckPendingThreads.add(threadId);
      return;
    }
    void this.flushPendingThread(threadId);
  }

  private async processCandidates(candidates: ReadonlyArray<JobSummary>): Promise<void> {
    for (const job of candidates) {
      try {
        if (this.disposed) return;
        const rawWorktree = job.binding.worktreePath?.trim();
        if (!rawWorktree) continue;
        const resolvedWorktree = NodePath.resolve(rawWorktree);
        if (this.pathExists(resolvedWorktree)) continue;
        await this.detachMatchingThreads(
          rawWorktree,
          resolvedWorktree,
          job.binding.branch?.trim(),
          job.binding.threadId,
        );
        this.markProcessed(job.id);
      } catch {
      } finally {
        this.inFlightJobIds.delete(job.id);
      }
    }
  }

  private async detachMatchingThreads(
    rawWorktree: string,
    resolvedWorktree: string,
    jobBranch: string | undefined,
    boundThreadId: string | undefined,
  ): Promise<void> {
    const matched = new Map<string, DetachableThread>();
    const pathsToQuery =
      resolvedWorktree === rawWorktree ? [rawWorktree] : [rawWorktree, resolvedWorktree];
    for (const queryPath of pathsToQuery) {
      const threads = await this.options.findThreadsByWorktreePath(queryPath);
      for (const thread of threads) {
        if (thread.worktreePath !== null) {
          matched.set(thread.id, thread);
        }
      }
    }
    if (boundThreadId && !matched.has(boundThreadId) && this.options.getThreadById) {
      const bound = await this.options.getThreadById(boundThreadId);
      if (
        bound !== null &&
        bound.worktreePath !== null &&
        NodePath.resolve(bound.worktreePath) === resolvedWorktree
      ) {
        matched.set(bound.id, bound);
      }
    }
    for (const thread of matched.values()) {
      if (this.disposed) return;
      if (thread.worktreePath === null) continue;
      if (jobBranch && thread.branch !== jobBranch) continue;
      if (thread.branch !== null && this.options.isBranchRemoved) {
        const removed = await this.options.isBranchRemoved({
          threadId: thread.id,
          projectId: thread.projectId,
          branch: thread.branch,
        });
        if (!removed) continue;
      }
      if (this.disposed) return;
      const entry: PendingWorktreeDetach = {
        threadId: thread.id,
        projectId: thread.projectId,
        expectedWorktreePath: thread.worktreePath,
        resolvedWorktree,
        expectedBranch: thread.branch,
      };
      this.recordPending(entry);
      await this.flushPendingThread(thread.id, {
        initialThread: thread,
        branchAlreadyVerified: true,
      });
    }
  }

  private async flushPendingThread(
    threadId: string,
    initial?: {
      readonly initialThread: DetachableThread;
      readonly branchAlreadyVerified: boolean;
    },
  ): Promise<void> {
    if (this.disposed) return;
    if (this.inFlightPendingThreads.has(threadId)) {
      this.recheckPendingThreads.add(threadId);
      return;
    }
    this.inFlightPendingThreads.add(threadId);
    try {
      const pending = this.pendingDetaches.get(threadId);
      if (!pending || this.disposed) return;
      if (this.pathExists(pending.resolvedWorktree)) {
        this.pendingDetaches.delete(threadId);
        return;
      }

      let current: DetachableThread | null;
      try {
        if (initial) {
          current =
            isThreadBusy(initial.initialThread) && this.options.getThreadById
              ? await this.options.getThreadById(threadId)
              : initial.initialThread;
        } else {
          if (!this.options.getThreadById) return;
          current = await this.options.getThreadById(threadId);
        }
      } catch {
        return;
      }
      if (this.disposed || this.pendingDetaches.get(threadId) !== pending) return;
      if (!matchesPendingTarget(current, pending)) {
        this.pendingDetaches.delete(threadId);
        return;
      }
      if (isThreadBusy(current)) {
        return;
      }

      if (
        !initial?.branchAlreadyVerified &&
        current.branch !== null &&
        this.options.isBranchRemoved
      ) {
        let removed: boolean;
        try {
          removed = await this.options.isBranchRemoved({
            threadId: current.id,
            projectId: current.projectId,
            branch: current.branch,
          });
        } catch {
          return;
        }
        if (this.disposed || this.pendingDetaches.get(threadId) !== pending) return;
        if (!removed) {
          this.pendingDetaches.delete(threadId);
          return;
        }
      }

      try {
        await this.options.detachThread({
          threadId: pending.threadId,
          expectedWorktreePath: pending.expectedWorktreePath,
          expectedBranch: pending.expectedBranch,
        });
        if (this.pendingDetaches.get(threadId) === pending) {
          this.pendingDetaches.delete(threadId);
        }
      } catch {
        if (this.disposed || this.pendingDetaches.get(threadId) !== pending) return;
        if (!this.options.getThreadById) {
          this.pendingDetaches.delete(threadId);
          return;
        }
        const after = await this.options.getThreadById(threadId).catch(() => null);
        if (this.disposed || this.pendingDetaches.get(threadId) !== pending) return;
        if (!matchesPendingTarget(after, pending)) {
          this.pendingDetaches.delete(threadId);
        }
      }
    } finally {
      this.inFlightPendingThreads.delete(threadId);
      if (
        !this.disposed &&
        this.recheckPendingThreads.delete(threadId) &&
        this.pendingDetaches.has(threadId)
      ) {
        this.scheduleFlush(threadId);
      }
    }
  }
}
