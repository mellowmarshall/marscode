// @effect-diagnostics nodeBuiltinImport:off - Real ship-queue SQLite store + real GuardGrantBroker + OrchestrationV2 native dep-approval tests (#640).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { listShipQueueDeps } from "@t3tools/ship-queue/depsEngine";
import { readRepoDependencyFilesAtRef } from "@t3tools/ship-queue/depsRepoFiles";
import { SqliteDepsStore } from "@t3tools/ship-queue/depsStore";
import {
  cancelRequested,
  createJob,
  registerWatcher,
  requestCancel,
  updateJob,
} from "@t3tools/ship-queue/jobStore";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect } from "vite-plus/test";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { startServerApprovalBridge } from "./ServerApprovalBridge.ts";
import { deliverDepDecisionNotice } from "./ServerApprovalDepNotice.ts";
import { presentDepHoldRequest } from "./ServerApprovalDepSync.ts";

const tempDirs: string[] = [];
const mkTempDir = (prefix: string): string => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitCheckout(dir: string): string {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test User"]);
  NodeFS.writeFileSync(NodePath.join(dir, "Dockerfile"), "FROM rust:1.95-bookworm\n");
  git(dir, ["add", "Dockerfile"]);
  git(dir, ["commit", "-m", "initial"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

const instanceId = ProviderInstanceId.make("codex");
const fakeAdapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider session needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const scratchProjectId = ProjectId.make("project:scratch");
const mockManagedFolders = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
  ensureScratchProject: Effect.succeed({ projectId: scratchProjectId }),
  isScratchProject: (id: ProjectId) => Effect.succeed(id === scratchProjectId),
  scratchRoot: Effect.succeed(undefined as never),
  resolveWorkspaceRoot: () => Effect.die("unused"),
  isManagedProjectRoot: () => Effect.succeed(false),
} as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

const makeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const replayLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "server-approval-dep-decision" },
    ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
    { databaseLayer: layerDatabase, runEffectWorker: true },
  );
  const threadManagementWithSend = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const base = yield* ThreadManagement.ThreadManagementService;
      return {
        ...base,
        sendToThread: (input: Parameters<typeof base.sendToThread>[0]) =>
          base
            .dispatch({
              type: "message.dispatch",
              commandId: input.commandId,
              threadId: input.threadId,
              messageId: input.messageId,
              text: input.text,
              ...(input.notification === undefined ? {} : { notification: input.notification }),
              attachments: input.attachments,
              dispatchMode: {
                type: input.mode === "queue" ? "queue_after_active" : "start_immediately",
              },
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            })
            .pipe(Effect.as(undefined as never)),
      };
    }),
  ).pipe(Layer.provide(replayLayer));
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    mockManagedFolders,
    replayLayer,
    threadManagementWithSend,
  );
};

describe("Branch dependency hold upgrade approval and thread delivery (#640)", () => {
  it.live(
    "offers Approve upgrade on thread-bound checkout holds, cancels held job, audits, and delivers upgrade instructions to the thread",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-dep-upgrade-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        const worktree = NodePath.join(dir, "wt");
        NodeFS.mkdirSync(worktree, { recursive: true });
        const headSha = initGitCheckout(worktree);
        const nowMs = yield* Clock.currentTimeMillis;
        const nowSec = Math.floor(nowMs / 1000);
        const nowDt = yield* DateTime.now;
        const nowIso = DateTime.formatIso(nowDt);
        const expiresIso = DateTime.formatIso(DateTime.add(nowDt, { minutes: 10 }));
        const { files } = yield* Effect.promise(() =>
          readRepoDependencyFilesAtRef({
            repoDir: worktree,
            ref: headSha,
          }),
        );

        const threadId = ThreadId.make("thread:dep-upgrade-1");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-dep-upgrade"),
          threadId,
          projectId: scratchProjectId,
          title: "Feature branch",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/upgrade",
          worktreePath: worktree,
          createdBy: "user",
          creationSource: "web",
        });

        const job = createJob(
          queueRoot,
          {
            repo: "example/app",
            primary: worktree,
            worktree,
            branch: "feat/upgrade",
            base_branch: "main",
            remote: "origin",
            head_sha: headSha,
            title: "Feature branch PR",
            thread_id: threadId,
          },
          "body",
          { now: () => nowIso },
        );
        updateJob(queueRoot, job.id, {
          state: "waiting",
          waiting_for: "dependencies",
          waiting_since: nowIso,
          deps_expires_at: expiresIso,
        });

        const store = new SqliteDepsStore(queueRoot);
        try {
          store.saveRepoState(
            {
              repo: "example_app",
              holding: true,
              holdingSince: nowSec - 30,
              report: {
                id: "example_app:mainclean",
                status: "clean",
                created: nowSec - 60,
                files: { Dockerfile: "clean-main" },
                updates: [],
                source: { kind: "main", commit: headSha },
                lookup: "renovate",
              },
              checkouts: {
                [NodePath.resolve(worktree)]: {
                  id: "example_app:checkout1",
                  status: "pending",
                  created: nowSec - 10,
                  files,
                  updates: [
                    {
                      packageFile: "Dockerfile",
                      depName: "rust",
                      currentValue: "1.95-bookworm",
                      newValue: "1.100-bookworm",
                    },
                  ],
                  vulnerabilities: [
                    {
                      id: "RUSTSEC-2026-0543",
                      packageName: "chrono",
                      packageVersion: "0.4.45",
                      ecosystem: "crates.io",
                      sourcePath: "Cargo.lock",
                    },
                  ],
                  source: { kind: "checkout", commit: headSha },
                  lookup: "renovate",
                },
              },
            },
            nowSec,
          );
        } finally {
          store.close();
        }

        const recordedEvents: Array<Record<string, unknown>> = [];
        let resolveAudit: (() => void) | undefined;
        const auditRecorded = new Promise<void>((resolve) => {
          resolveAudit = resolve;
        });
        const broker = new GuardGrantBroker({
          socketPath,
          signingStateDir: dir,
          auditLogPath: NodePath.join(dir, "audit.jsonl"),
          bundlePersistence: {
            createBundleGrant: async () => 0,
            findActiveByBundleKey: async () => null,
            recordBundleUse: async () => {},
            listActiveBundleGrants: async () => [],
            revokeBundleGrant: async () => false,
            revokeByRepoBranch: async () => 0,
            appendEvent: async (ev) => {
              recordedEvents.push(ev as unknown as Record<string, unknown>);
              resolveAudit?.();
            },
            listRecentEvents: async () => [],
          },
          resolvePeerThreadId: async () => ({ threadId, verified: true, peerPid: process.pid }),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        const bridge = yield* startServerApprovalBridge({
          broker,
          shipQueueRootOverride: queueRoot,
        });
        yield* bridge!.reconcileNow;

        yield* eventSink
          .stream({ threadId, afterSequence: 0, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.status === "pending",
            ),
            Stream.runHead,
          );

        const pendingSnap = yield* projections.getThreadSnapshot(threadId);
        const runtimeReq = pendingSnap.projection.runtimeRequests[0]!;
        const card = pendingSnap.projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === runtimeReq.id,
        );
        expect(card?.type).toBe("approval_request");
        if (card?.type === "approval_request") {
          expect(card.options?.map((o) => [o.decision, o.label])).toEqual([
            ["decline", "Defer (24h)"],
            ["accept", "Update"],
          ]);
        }

        // Vulnerability-only hold (updates: []) offers the exact same unified 2-button card.
        const depRepo = listShipQueueDeps(queueRoot, () => nowSec).repos[0]!;
        const checkoutHold = depRepo.checkoutHolds?.[0] ?? depRepo;
        const vulnOnlyPresented = presentDepHoldRequest(
          { ...checkoutHold, updates: [] },
          nowMs,
          RuntimeRequestId.make("server-approval:dep:test-vuln-only"),
          undefined,
          { allowBranchUpgrade: true },
        );
        expect(vulnOnlyPresented.canApprove).toBe(true);
        expect(vulnOnlyPresented.spec.options.map((o) => [o.decision, o.label])).toEqual([
          ["decline", "Defer (24h)"],
          ["accept", "Update"],
        ]);

        // Threadless System Approvals view does NOT offer Update or useless Rescan.
        const systemPresented = presentDepHoldRequest(
          checkoutHold,
          nowMs,
          RuntimeRequestId.make("server-approval:dep:test-system"),
          undefined,
          { allowBranchUpgrade: false },
        );
        expect(systemPresented.canApprove).toBe(false);
        expect(systemPresented.spec.options.map((o) => o.decision)).toEqual(["decline"]);

        // Errored/stale reports still offer Retry scan so broken scans can recover.
        const brokenPresented = presentDepHoldRequest(
          { ...checkoutHold, status: "failed", error: "registry timeout" },
          nowMs,
          RuntimeRequestId.make("server-approval:dep:test-broken"),
        );
        expect(brokenPresented.spec.options.map((o) => [o.decision, o.label])).toEqual([
          ["acceptAlways", "Retry scan"],
        ]);

        // Owner clicks Approve upgrade -> cancels waiting job, audits, and delivers instruction to thread.
        const seqBeforeRespond = yield* eventSink.latestSequence({ threadId });
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-branch-upgrade"),
          threadId,
          requestId: runtimeReq.id,
          decision: "accept",
          approvedVia: "browser-session-cookie:owner",
        });

        yield* eventSink
          .stream({ threadId, afterSequence: seqBeforeRespond, eventType: "message.updated" })
          .pipe(Stream.runHead);
        yield* Effect.promise(() => auditRecorded);

        expect(cancelRequested(queueRoot, job.id)).toBe(true);
        expect(
          recordedEvents.some(
            (entry) =>
              entry.guard === "owner-check" &&
              entry.eventType === "approved" &&
              entry.threadId === threadId &&
              Array.isArray(entry.command) &&
              entry.command.includes("branch-upgrade") &&
              entry.command.includes("example_app:checkout1"),
          ),
        ).toBe(true);

        const afterSnap = yield* projections.getThreadSnapshot(threadId);
        const delivered = afterSnap.projection.messages.find((m) =>
          m.text.includes("the owner chose Update for the blocked dependencies in this branch"),
        );
        expect(delivered).toBeDefined();
        expect(delivered!.text).toContain("Dockerfile: rust 1.95-bookworm → 1.100-bookworm");
        expect(delivered!.text).toContain("chrono (RUSTSEC-2026-0543)");
        expect(delivered!.text).toContain(job.id);
        expect(delivered!.notification?.source).toEqual({ kind: "system" });
        const noticeItem = afterSnap.projection.turnItems.find(
          (item) => item.type === "notification",
        );
        expect(noticeItem?.type).toBe("notification");
        if (noticeItem?.type === "notification") {
          expect(noticeItem.source).toEqual({ kind: "system" });
          expect(noticeItem.summary).toBe("Ship Queue: Update approved for this branch");
        }
        expect(
          afterSnap.projection.turnItems.filter((item) => item.type === "user_message"),
        ).toHaveLength(0);
        expect(afterSnap.projection.runtimeRequests).toHaveLength(1);

        // Reconcile immediately afterwards must NOT re-open the handled checkout hold card.
        yield* bridge!.reconcileNow;
        const postReconcileSnap = yield* projections.getThreadSnapshot(threadId);
        expect(
          postReconcileSnap.projection.runtimeRequests.filter((r) => r.status === "pending"),
        ).toHaveLength(0);
        expect(postReconcileSnap.projection.runtimeRequests).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "delivers Defer (24h) & ship choice back to an idle unwatched thread session and clears the hold",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-dep-defer-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        const worktree = NodePath.join(dir, "wt");
        NodeFS.mkdirSync(worktree, { recursive: true });
        const headSha = initGitCheckout(worktree);
        const nowMs = yield* Clock.currentTimeMillis;
        const nowSec = Math.floor(nowMs / 1000);
        const nowDt = yield* DateTime.now;
        const nowIso = DateTime.formatIso(nowDt);
        const expiresIso = DateTime.formatIso(DateTime.add(nowDt, { minutes: 10 }));
        const { files } = yield* Effect.promise(() =>
          readRepoDependencyFilesAtRef({
            repoDir: worktree,
            ref: headSha,
          }),
        );

        const threadId = ThreadId.make("thread:dep-defer-1");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-dep-defer"),
          threadId,
          projectId: scratchProjectId,
          title: "Defer branch",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/defer",
          worktreePath: worktree,
          createdBy: "user",
          creationSource: "web",
        });

        const job = createJob(
          queueRoot,
          {
            repo: "example/defer",
            primary: worktree,
            worktree,
            branch: "feat/defer",
            base_branch: "main",
            remote: "origin",
            head_sha: headSha,
            title: "Defer branch PR",
            thread_id: threadId,
          },
          "body",
          { now: () => nowIso },
        );
        updateJob(queueRoot, job.id, {
          state: "waiting",
          waiting_for: "dependencies",
          waiting_since: nowIso,
          deps_expires_at: expiresIso,
        });

        const store = new SqliteDepsStore(queueRoot);
        try {
          store.saveRepoState(
            {
              repo: "example_defer",
              holding: true,
              holdingSince: nowSec - 30,
              report: {
                id: "example_defer:mainclean",
                status: "clean",
                created: nowSec - 60,
                files: { Dockerfile: "clean-main" },
                updates: [],
                source: { kind: "main", commit: headSha },
                lookup: "renovate",
              },
              checkouts: {
                [NodePath.resolve(worktree)]: {
                  id: "example_defer:checkout1",
                  status: "pending",
                  created: nowSec - 10,
                  files,
                  updates: [
                    {
                      packageFile: "Dockerfile",
                      depName: "rust",
                      currentValue: "1.95-bookworm",
                      newValue: "1.100-bookworm",
                    },
                  ],
                  source: { kind: "checkout", commit: headSha },
                  lookup: "renovate",
                },
              },
            },
            nowSec,
          );
        } finally {
          store.close();
        }

        const recordedEvents: Array<Record<string, unknown>> = [];
        let resolveAudit: (() => void) | undefined;
        const auditRecorded = new Promise<void>((resolve) => {
          resolveAudit = resolve;
        });
        const broker = new GuardGrantBroker({
          socketPath,
          signingStateDir: dir,
          auditLogPath: NodePath.join(dir, "audit.jsonl"),
          bundlePersistence: {
            createBundleGrant: async () => 0,
            findActiveByBundleKey: async () => null,
            recordBundleUse: async () => {},
            listActiveBundleGrants: async () => [],
            revokeBundleGrant: async () => false,
            revokeByRepoBranch: async () => 0,
            appendEvent: async (ev) => {
              recordedEvents.push(ev as unknown as Record<string, unknown>);
              resolveAudit?.();
            },
            listRecentEvents: async () => [],
          },
          resolvePeerThreadId: async () => ({ threadId, verified: true, peerPid: process.pid }),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        const bridge = yield* startServerApprovalBridge({
          broker,
          shipQueueRootOverride: queueRoot,
        });
        yield* bridge!.reconcileNow;

        yield* eventSink
          .stream({ threadId, afterSequence: 0, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.status === "pending",
            ),
            Stream.runHead,
          );

        const runtimeReq = (yield* projections.getThreadSnapshot(threadId)).projection
          .runtimeRequests[0]!;
        const seqBeforeRespond = yield* eventSink.latestSequence({ threadId });
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-branch-defer"),
          threadId,
          requestId: runtimeReq.id,
          decision: "decline",
          approvedVia: "browser-session-cookie:owner",
        });

        yield* eventSink
          .stream({ threadId, afterSequence: seqBeforeRespond, eventType: "message.updated" })
          .pipe(Stream.runHead);
        yield* Effect.promise(() => auditRecorded);

        const summary = listShipQueueDeps(queueRoot, () => nowSec).repos.find(
          (r) => r.repo === "example_defer",
        );
        expect(summary?.holding).toBe(false);
        expect(recordedEvents.some((entry) => entry.guard === "owner-check")).toBe(true);

        const afterSnap = yield* projections.getThreadSnapshot(threadId);
        const delivered = afterSnap.projection.messages.find((m) =>
          m.text.includes("the owner deferred the hold for 24h"),
        );
        expect(delivered).toBeDefined();
        expect(delivered!.text).toContain(`ship-queue watch ${job.id}`);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "delivers non-forced dep notices mid-turn for live unwatched jobs, while suppressing watched or cancelled jobs (#687)",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-dep-notice-");
        const queueRoot = NodePath.join(dir, "queue");
        const worktree = NodePath.join(dir, "wt");
        NodeFS.mkdirSync(worktree, { recursive: true });
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const threadId = ThreadId.make("thread:dep-notice-1");
        const job = createJob(
          queueRoot,
          {
            repo: "example/notice",
            primary: worktree,
            worktree,
            branch: "feat/notice",
            base_branch: "main",
            remote: "origin",
            head_sha: "0123456789abcdef0123456789abcdef01234567",
            title: "Notice test",
            thread_id: threadId,
          },
          "body",
          { now: () => nowIso },
        );

        const sent: string[] = [];
        const shellRef: { current: OrchestrationV2ThreadShell } = {
          current: {
            id: threadId,
            projectId: ProjectId.make("project:test"),
            deletedAt: null,
            activeRunId: RunId.make("run:busy"),
            activityRunStatus: null,
            pendingBackgroundTasks: [],
          } as unknown as OrchestrationV2ThreadShell,
        };
        const fakeThreads = {
          getThreadShell: () => Effect.succeed(shellRef.current),
          sendToThread: (input: { readonly text: string }) =>
            Effect.sync(() => {
              sent.push(input.text);
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"];

        // Busy thread STILL delivers non-forced notice for a live, unwatched job (so it steers mid-turn).
        expect(
          yield* deliverDepDecisionNotice({
            threads: fakeThreads,
            threadId,
            nativeRequestId: RuntimeRequestId.make("server-approval:dep:1"),
            actionTag: "reject",
            text: "deferred mid-turn",
            queueRoot,
            matchingJobIds: [job.id],
            forceDeliver: false,
            isProcessAlive: (id) => id.pid === 88_888,
          }),
        ).toBe(true);

        // Busy thread STILL delivers forced branch-upgrade instruction.
        expect(
          yield* deliverDepDecisionNotice({
            threads: fakeThreads,
            threadId,
            nativeRequestId: RuntimeRequestId.make("server-approval:dep:1"),
            actionTag: "branch_upgrade",
            text: "upgrade now",
            queueRoot,
            matchingJobIds: [job.id],
            forceDeliver: true,
            isProcessAlive: (id) => id.pid === 88_888,
          }),
        ).toBe(true);

        // Live watcher registered -> skips non-forced notice.
        shellRef.current = { ...shellRef.current, activeRunId: null };
        const removeWatcher = registerWatcher(queueRoot, job.id, { pid: 88_888, startTicks: "1" });
        expect(
          yield* deliverDepDecisionNotice({
            threads: fakeThreads,
            threadId,
            nativeRequestId: RuntimeRequestId.make("server-approval:dep:2"),
            actionTag: "reject",
            text: "watched deferred",
            queueRoot,
            matchingJobIds: [job.id],
            forceDeliver: false,
            isProcessAlive: (id) => id.pid === 88_888,
          }),
        ).toBe(false);
        removeWatcher();

        // Cancelled job -> skips non-forced notice.
        requestCancel(queueRoot, job.id);
        expect(
          yield* deliverDepDecisionNotice({
            threads: fakeThreads,
            threadId,
            nativeRequestId: RuntimeRequestId.make("server-approval:dep:3"),
            actionTag: "reject",
            text: "cancelled deferred",
            queueRoot,
            matchingJobIds: [job.id],
            forceDeliver: false,
            isProcessAlive: (id) => id.pid === 88_888,
          }),
        ).toBe(false);

        expect(sent).toEqual(["deferred mid-turn", "upgrade now"]);
      }),
  );

  it.live(
    "waits for a checkout job to enter waiting/dependencies before opening, refreshes expiresAt in place, exposes primary toned buttons, and orders the turn item after existing runs (#653)",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-dep-expiry-refresh-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        const worktree = NodePath.join(dir, "wt");
        NodeFS.mkdirSync(worktree, { recursive: true });
        const headSha = initGitCheckout(worktree);
        const nowMs = yield* Clock.currentTimeMillis;
        const nowSec = Math.floor(nowMs / 1000);
        const nowDt = yield* DateTime.now;
        const nowIso = DateTime.formatIso(nowDt);
        const firstExpiresIso = DateTime.formatIso(DateTime.add(nowDt, { minutes: 10 }));
        const extendedExpiresIso = DateTime.formatIso(DateTime.add(nowDt, { minutes: 15 }));
        const { files } = yield* Effect.promise(() =>
          readRepoDependencyFilesAtRef({ repoDir: worktree, ref: headSha }),
        );

        const threadId = ThreadId.make("thread:dep-expiry-653");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-dep-653"),
          threadId,
          projectId: scratchProjectId,
          title: "Expiry & ordering test",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/expiry",
          worktreePath: worktree,
          createdBy: "user",
          creationSource: "web",
        });

        // Record a prior user message in Run 1 so the thread has items with ordinal >= 1_000_001.
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send-msg-dep-653"),
          threadId,
          messageId: MessageId.make("msg-dep-653-1"),
          text: "Ship my branch",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        const job = createJob(
          queueRoot,
          {
            repo: "example/expiry",
            primary: worktree,
            worktree,
            branch: "feat/expiry",
            base_branch: "main",
            remote: "origin",
            head_sha: headSha,
            title: "Expiry PR",
            thread_id: threadId,
          },
          "body",
          { now: () => nowIso },
        );

        const store = new SqliteDepsStore(queueRoot);
        try {
          store.saveRepoState(
            {
              repo: "example_expiry",
              holding: true,
              holdingSince: nowSec - 30,
              report: {
                id: "example_expiry:mainclean",
                status: "clean",
                created: nowSec - 60,
                files: { Dockerfile: "clean-main" },
                updates: [],
                source: { kind: "main", commit: headSha },
                lookup: "renovate",
              },
              checkouts: {
                [NodePath.resolve(worktree)]: {
                  id: "example_expiry:checkout1",
                  status: "pending",
                  created: nowSec - 10,
                  files,
                  updates: [
                    {
                      packageFile: "Dockerfile",
                      depName: "rust",
                      currentValue: "1.95-bookworm",
                      newValue: "1.100-bookworm",
                    },
                  ],
                  source: { kind: "checkout", commit: headSha },
                  lookup: "renovate",
                },
              },
            },
            nowSec,
          );
        } finally {
          store.close();
        }

        const broker = new GuardGrantBroker({ socketPath });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));
        const bridge = yield* startServerApprovalBridge({
          broker,
          shipQueueRootOverride: queueRoot,
        });
        expect(bridge).toBeDefined();

        // 1. While job is still queued (not yet waiting on dependencies), checkout hold must NOT open prematurely with missing expiresAt.
        yield* bridge!.reconcileNow;
        const queuedSnap = yield* projections.getThreadSnapshot(threadId);
        expect(queuedSnap.projection.runtimeRequests).toHaveLength(0);

        // 2. Once depsGate marks the job waiting/dependencies with deps_expires_at, reconcile opens the card with expiresAt and tail ordinal.
        const seqBeforeHold = yield* eventSink.latestSequence({ threadId });
        updateJob(queueRoot, job.id, {
          state: "waiting",
          waiting_for: "dependencies",
          waiting_since: nowIso,
          deps_expires_at: firstExpiresIso,
        });
        yield* bridge!.reconcileNow;
        yield* eventSink
          .stream({ threadId, afterSequence: seqBeforeHold, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.status === "pending",
            ),
            Stream.runHead,
          );

        const heldSnap = yield* projections.getThreadSnapshot(threadId);
        expect(heldSnap.projection.runtimeRequests).toHaveLength(1);
        const approvalItem = heldSnap.projection.turnItems.find(
          (item) => item.type === "approval_request",
        );
        expect(approvalItem?.type).toBe("approval_request");
        if (approvalItem?.type === "approval_request") {
          expect(approvalItem.ordinal).toBeGreaterThan(1_000_000);
          expect(approvalItem.expiresAt).toBeDefined();
          expect(DateTime.toEpochMillis(approvalItem.expiresAt!)).toBe(Date.parse(firstExpiresIso));
          expect(
            approvalItem.options?.every((o) => o.inlinePrimary === true && Boolean(o.tone)),
          ).toBe(true);
        }

        // 3. Extending deps_expires_at refreshes expiresAt in place without opening a second runtimeRequest.
        updateJob(queueRoot, job.id, { deps_expires_at: extendedExpiresIso });
        yield* bridge!.reconcileNow;

        const refreshedSnap = yield* projections.getThreadSnapshot(threadId);
        expect(refreshedSnap.projection.runtimeRequests).toHaveLength(1);
        const refreshedItem = refreshedSnap.projection.turnItems.find(
          (item) => item.type === "approval_request",
        );
        expect(refreshedItem?.type).toBe("approval_request");
        if (refreshedItem?.type === "approval_request") {
          expect(DateTime.toEpochMillis(refreshedItem.expiresAt!)).toBe(
            Date.parse(extendedExpiresIso),
          );
          expect(refreshedItem.ordinal).toBe(approvalItem?.ordinal);
        }
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "does not open a duplicate dependency hold card if reconcile runs while an async Update response is in flight, and reopens cleanly on delivery failure (#678)",
    () => {
      let sendEnteredResolve: (() => void) | undefined;
      let releaseSendResolve: (() => void) | undefined;
      let shouldFailNextSend = false;
      const resetSendGate = () => {
        const entered = new Promise<void>((resolve) => {
          sendEnteredResolve = resolve;
        });
        const release = new Promise<void>((resolve) => {
          releaseSendResolve = resolve;
        });
        return { entered, release };
      };
      let gate = resetSendGate();

      const layerDatabase = SqlitePersistence.layerMemory;
      const replayLayer = ProviderReplayHarness.layerWithRegistry(
        { name: "server-approval-dep-inflight-race" },
        ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: true },
      );
      const gatedThreadsLayer = Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.gen(function* () {
          const base = yield* ThreadManagement.ThreadManagementService;
          return {
            ...base,
            sendToThread: (input: Parameters<typeof base.sendToThread>[0]) =>
              Effect.gen(function* () {
                sendEnteredResolve?.();
                yield* Effect.promise(() => gate.release);
                if (shouldFailNextSend) {
                  return yield* Effect.fail("simulated send failure" as never);
                }
                return yield* base
                  .dispatch({
                    type: "message.dispatch",
                    commandId: input.commandId,
                    threadId: input.threadId,
                    messageId: input.messageId,
                    text: input.text,
                    ...(input.notification === undefined
                      ? {}
                      : { notification: input.notification }),
                    attachments: input.attachments,
                    dispatchMode: { type: "queue_after_active" },
                    createdBy: input.createdBy,
                    creationSource: input.creationSource,
                  })
                  .pipe(Effect.as(undefined as never));
              }),
          };
        }),
      ).pipe(Layer.provide(replayLayer));
      const raceLayer = Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
        ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
        mockManagedFolders,
        replayLayer,
        gatedThreadsLayer,
      );

      return Effect.gen(function* () {
        const dir = mkTempDir("t3-dep-race-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        const worktree = NodePath.join(dir, "wt");
        NodeFS.mkdirSync(worktree, { recursive: true });
        const headSha = initGitCheckout(worktree);
        const nowMs = yield* Clock.currentTimeMillis;
        const nowSec = Math.floor(nowMs / 1000);
        const nowDt = yield* DateTime.now;
        const nowIso = DateTime.formatIso(nowDt);
        const expiresIso = DateTime.formatIso(DateTime.add(nowDt, { minutes: 10 }));
        const { files } = yield* Effect.promise(() =>
          readRepoDependencyFilesAtRef({ repoDir: worktree, ref: headSha }),
        );

        const threadId = ThreadId.make("thread:dep-race-678");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-dep-race"),
          threadId,
          projectId: scratchProjectId,
          title: "In-flight dep race",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/race",
          worktreePath: worktree,
          createdBy: "user",
          creationSource: "web",
        });

        const job = createJob(
          queueRoot,
          {
            repo: "example/race",
            primary: worktree,
            worktree,
            branch: "feat/race",
            base_branch: "main",
            remote: "origin",
            head_sha: headSha,
            title: "Race PR",
            thread_id: threadId,
          },
          "body",
          { now: () => nowIso },
        );
        updateJob(queueRoot, job.id, {
          state: "waiting",
          waiting_for: "dependencies",
          waiting_since: nowIso,
          deps_expires_at: expiresIso,
        });

        const store = new SqliteDepsStore(queueRoot);
        try {
          store.saveRepoState(
            {
              repo: "example_race",
              holding: true,
              holdingSince: nowSec - 30,
              report: {
                id: "example_race:mainclean",
                status: "clean",
                created: nowSec - 60,
                files: { Dockerfile: "clean-main" },
                updates: [],
                source: { kind: "main", commit: headSha },
                lookup: "renovate",
              },
              checkouts: {
                [NodePath.resolve(worktree)]: {
                  id: "example_race:checkout1",
                  status: "pending",
                  created: nowSec - 10,
                  files,
                  updates: [
                    {
                      packageFile: "Dockerfile",
                      depName: "rust",
                      currentValue: "1.95-bookworm",
                      newValue: "1.100-bookworm",
                    },
                  ],
                  source: { kind: "checkout", commit: headSha },
                  lookup: "renovate",
                },
              },
            },
            nowSec,
          );
        } finally {
          store.close();
        }

        const broker = new GuardGrantBroker({ socketPath });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));
        const bridge = yield* startServerApprovalBridge({
          broker,
          shipQueueRootOverride: queueRoot,
        });
        yield* bridge!.reconcileNow;

        yield* eventSink
          .stream({ threadId, afterSequence: 0, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.status === "pending",
            ),
            Stream.runHead,
          );

        const snap1 = yield* projections.getThreadSnapshot(threadId);
        expect(snap1.projection.runtimeRequests).toHaveLength(1);
        const firstReq = snap1.projection.runtimeRequests[0]!;

        // 1. Click Update while sendToThread is paused mid-flight, and trigger reconcile twice.
        const seqBefore = yield* eventSink.latestSequence({ threadId });
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-race-1"),
          threadId,
          requestId: firstReq.id,
          decision: "accept",
          approvedVia: "browser-session-cookie:owner",
        });
        yield* Effect.promise(() => gate.entered);

        yield* bridge!.reconcileNow;
        yield* bridge!.reconcileNow;
        const midFlightSnap = yield* projections.getThreadSnapshot(threadId);
        expect(midFlightSnap.projection.runtimeRequests).toHaveLength(1);
        expect(
          midFlightSnap.projection.turnItems.filter((item) => item.type === "approval_request"),
        ).toHaveLength(1);

        // Release the send and confirm completion STILL has only 1 approval_request and 0 duplicates.
        releaseSendResolve?.();
        yield* eventSink
          .stream({ threadId, afterSequence: seqBefore, eventType: "message.updated" })
          .pipe(Stream.runHead);
        yield* bridge!.reconcileNow;

        const finalSnap = yield* projections.getThreadSnapshot(threadId);
        expect(finalSnap.projection.runtimeRequests).toHaveLength(1);
        expect(
          finalSnap.projection.turnItems.filter((item) => item.type === "approval_request"),
        ).toHaveLength(1);
        expect(cancelRequested(queueRoot, job.id)).toBe(true);

        // 2. New job for same report: if sendToThread fails, inFlight clears and next reconcile reopens the card.
        const job2 = createJob(
          queueRoot,
          {
            repo: "example/race",
            primary: worktree,
            worktree,
            branch: "feat/race",
            base_branch: "main",
            remote: "origin",
            head_sha: headSha,
            title: "Race PR 2",
            thread_id: threadId,
          },
          "body",
          { now: () => nowIso },
        );
        updateJob(queueRoot, job2.id, {
          state: "waiting",
          waiting_for: "dependencies",
          waiting_since: nowIso,
          deps_expires_at: expiresIso,
        });
        const seqBefore2 = yield* eventSink.latestSequence({ threadId });
        yield* bridge!.reconcileNow;
        yield* eventSink
          .stream({ threadId, afterSequence: seqBefore2, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.status === "pending",
            ),
            Stream.runHead,
          );
        const snap2 = yield* projections.getThreadSnapshot(threadId);
        const secondReq = snap2.projection.runtimeRequests.find((r) => r.status === "pending")!;
        expect(secondReq).toBeDefined();

        gate = resetSendGate();
        shouldFailNextSend = true;
        const seqBeforeFail = yield* eventSink.latestSequence({ threadId });
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-race-fail"),
          threadId,
          requestId: secondReq.id,
          decision: "accept",
          approvedVia: "browser-session-cookie:owner",
        });
        yield* Effect.promise(() => gate.entered);
        releaseSendResolve?.();

        // Wait for recovery reopen triggered by releaseInFlight after delivery failure.
        yield* eventSink
          .stream({ threadId, afterSequence: seqBeforeFail, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.id !== secondReq.id &&
                ev.event.payload.status === "pending",
            ),
            Stream.runHead,
          );
        expect(cancelRequested(queueRoot, job2.id)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(raceLayer));
    },
  );

  it.live(
    "surfaces a failed dependency update attempt with Defer (24h) and Retry scan and unblocks shipping on Defer (#735)",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-dep-failed-attempt-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        const worktree = NodePath.join(dir, "wt");
        NodeFS.mkdirSync(worktree, { recursive: true });
        const headSha = initGitCheckout(worktree);
        const nowMs = yield* Clock.currentTimeMillis;
        const nowSec = Math.floor(nowMs / 1000);
        const nowDt = yield* DateTime.now;
        const nowIso = DateTime.formatIso(nowDt);
        const expiresIso = DateTime.formatIso(DateTime.add(nowDt, { minutes: 10 }));
        const { files } = yield* Effect.promise(() =>
          readRepoDependencyFilesAtRef({ repoDir: worktree, ref: headSha }),
        );

        const threadId = ThreadId.make("thread:dep-failed-attempt-1");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-dep-failed"),
          threadId,
          projectId: scratchProjectId,
          title: "Failed dep attempt branch",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/failed-dep",
          worktreePath: worktree,
          createdBy: "user",
          creationSource: "web",
        });

        const job = createJob(
          queueRoot,
          {
            repo: "example/failed",
            primary: worktree,
            worktree,
            branch: "feat/failed-dep",
            base_branch: "main",
            remote: "origin",
            head_sha: headSha,
            title: "Feature PR",
            thread_id: threadId,
          },
          "body",
          { now: () => nowIso },
        );
        updateJob(queueRoot, job.id, {
          state: "waiting",
          waiting_for: "dependencies",
          waiting_since: nowIso,
          deps_expires_at: expiresIso,
        });

        const report = {
          id: "example_failed:rep1",
          status: "pending",
          created: nowSec - 30,
          files,
          updates: [
            {
              packageFile: "Dockerfile",
              depName: "rust",
              currentValue: "1.95-bookworm",
              newValue: "1.100-bookworm",
            },
          ],
          source: { kind: "main" as const, commit: headSha },
          lookup: "renovate",
        };
        const store = new SqliteDepsStore(queueRoot);
        try {
          store.saveRepoState(
            {
              repo: "example_failed",
              holding: true,
              holdingSince: nowSec - 60,
              report,
              attempt: {
                id: "example_failed:badtok1",
                status: "failed",
                created: nowSec - 10,
                report,
                error: "Renovate exited 0 without producing an update bundle",
              },
            },
            nowSec,
          );
          store.insertDecisionRow({
            reportId: report.id,
            repo: "example_failed",
            decision: "approve",
            attemptId: "example_failed:badtok1",
            decidedAt: nowSec - 10,
            actor: "human",
            reason: "prior approve",
            message: "Approved example_failed:badtok1; shipping stays blocked.",
          });
        } finally {
          store.close();
        }

        const broker = new GuardGrantBroker({
          socketPath,
          signingStateDir: dir,
          auditLogPath: NodePath.join(dir, "audit.jsonl"),
          resolvePeerThreadId: async () => ({ threadId, verified: true, peerPid: process.pid }),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        const bridge = yield* startServerApprovalBridge({
          broker,
          shipQueueRootOverride: queueRoot,
        });
        yield* bridge!.reconcileNow;

        yield* eventSink
          .stream({ threadId, afterSequence: 0, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.status === "pending",
            ),
            Stream.runHead,
          );

        const snap = yield* projections.getThreadSnapshot(threadId);
        const req = snap.projection.runtimeRequests[0]!;
        const card = snap.projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === req.id,
        );
        expect(card?.type).toBe("approval_request");
        if (card?.type === "approval_request") {
          expect(card.reason).toContain("Renovate exited 0 without producing an update bundle");
          expect(card.options?.map((o) => [o.decision, o.label])).toEqual([
            ["decline", "Defer (24h)"],
            ["acceptAlways", "Retry scan"],
          ]);
        }

        const seqBefore = yield* eventSink.latestSequence({ threadId });
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-failed-attempt-defer"),
          threadId,
          requestId: req.id,
          decision: "decline",
          approvedVia: "browser-session-cookie:owner",
        });

        yield* eventSink
          .stream({ threadId, afterSequence: seqBefore, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.id === req.id &&
                ev.event.payload.status === "resolved",
            ),
            Stream.runHead,
          );

        const after = listShipQueueDeps(queueRoot, () => nowSec + 5).repos.find(
          (r) => r.repo === "example_failed",
        );
        expect(after?.holding).toBe(false);
        expect(after?.attemptStatus).toBeNull();
        expect(after?.decisionKind).toBe("reject");
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it("blocks Update and keeps failure detail on failed non-auto attempts after a due rescan advances reportId", () => {
    const nowMs = Date.parse("2026-12-10T18:00:00.000Z");
    const freshScannedAt = Math.floor(nowMs / 1000) - 60;
    const staleScannedAt = Math.floor(nowMs / 1000) - 90_000;
    const baseHold = {
      repo: "example_rescan",
      active: true,
      holding: true,
      heldCount: 1,
      failedCount: 0,
      status: "pending" as const,
      reportId: "example_rescan:rep2",
      reportScope: "main" as const,
      scannedAt: freshScannedAt,
      pendingCount: 1,
      waitingCount: 0,
      vulnerabilityCount: 0,
      updates: [
        {
          packageFile: "package.json",
          depName: "zod",
          currentValue: "3.22.0",
          newValue: "3.23.0",
          releaseTimestamp: null,
        },
      ],
      decisionKind: null,
      decisionUntil: null,
      attemptId: "example_rescan:worktreefail1",
      attemptStatus: "failed" as const,
      attemptReportId: "example_rescan:rep1",
      attemptAuto: false,
      attemptError: "CI failed on dependency update branch",
      error: null,
    };

    const fresh = presentDepHoldRequest(
      baseHold,
      nowMs,
      RuntimeRequestId.make("server-approval:dep:rescan-fresh"),
    );
    expect(fresh.canApprove).toBe(false);
    expect(fresh.canReject).toBe(true);
    expect(fresh.spec.reason).toContain("CI failed on dependency update branch");
    expect(fresh.spec.reason).toContain("Defer 24h to ship or retry scan.");
    expect(fresh.spec.options?.map((o) => [o.decision, o.label])).toEqual([
      ["decline", "Defer (24h)"],
      ["acceptAlways", "Retry scan"],
    ]);

    const stale = presentDepHoldRequest(
      { ...baseHold, scannedAt: staleScannedAt },
      nowMs,
      RuntimeRequestId.make("server-approval:dep:rescan-stale"),
    );
    expect(stale.canApprove).toBe(false);
    expect(stale.canReject).toBe(false);
    expect(stale.spec.reason).toContain("CI failed on dependency update branch");
    expect(stale.spec.reason).toContain("Retry scan to refresh.");
    expect(stale.spec.reason).not.toContain("Defer 24h");
    expect(stale.spec.options?.map((o) => [o.decision, o.label])).toEqual([
      ["acceptAlways", "Retry scan"],
    ]);
  });
});
