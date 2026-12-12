// oxlint-disable effecttsgo/node-builtin-import -- Real ship-queue job store + real GuardGrantBroker + OrchestrationV2 notifier tests (#641).
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { protectedDiffDigest } from "@t3tools/ship-queue/houseGate";
import {
  createJob,
  endJob,
  failJob,
  registerWatcher,
  requestCancel,
  updateJob,
} from "@t3tools/ship-queue/jobStore";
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
import { makeGuardThreadNotifier } from "./GuardThreadNotifier.ts";
import { startServerApprovalBridge } from "./ServerApprovalBridge.ts";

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

const makeClock = (nowIso: string) => ({ now: () => nowIso });

function makeJob(queueRoot: string, worktree: string, threadId: string, nowIso: string) {
  const created = createJob(
    queueRoot,
    {
      repo: "example/repo",
      primary: worktree,
      worktree,
      branch: "feat/test",
      base_branch: "main",
      remote: "origin",
      head_sha: "0123456789abcdef0123456789abcdef01234567",
      title: "Protected diff test",
      thread_id: threadId,
    },
    "body",
    makeClock(nowIso),
  );
  updateJob(queueRoot, created.id, { state: "waiting", waiting_for: "action" });
  return created;
}

function sendSocketRequest(
  socketPath: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const conn = NodeNet.createConnection(socketPath);
    let buf = "";
    conn.on("connect", () => conn.write(`${JSON.stringify(payload)}\n`));
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        conn.end();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
    conn.on("error", reject);
  });
}

function makeFakeThreadService(
  shellRef: { current: OrchestrationV2ThreadShell },
  sent: Array<{ readonly threadId: string; readonly text: string }>,
  onSendSettled: () => void,
) {
  return Layer.succeed(ThreadManagement.ThreadManagementService, {
    getThreadShell: () =>
      Effect.sync(() => {
        queueMicrotask(onSendSettled);
        return shellRef.current;
      }),
    sendToThread: (input: { readonly threadId: string; readonly text: string }) =>
      Effect.sync(() => {
        sent.push({ threadId: input.threadId, text: input.text });
      }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"]);
}

function makeShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread:notifier-test"),
    projectId: ProjectId.make("project:test"),
    deletedAt: null,
    activeRunId: null,
    activityRunStatus: null,
    pendingBackgroundTasks: [],
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

describe("GuardThreadNotifier ship-queue staleness suppression (#641)", () => {
  it.live(
    "delivers ship-queue notices for live unwatched jobs even mid-turn or with unrelated background tasks, while suppressing watched, ended, cancelled, or missing jobs (#687)",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-guard-notifier-");
        const queueRoot = NodePath.join(dir, "queue");
        const worktree = NodePath.join(dir, "wt");
        NodeFS.mkdirSync(worktree, { recursive: true });
        const threadId = "thread:notifier-test";
        const shellRef = { current: makeShell() };
        const sent: Array<{ readonly threadId: string; readonly text: string }> = [];

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const clock = makeClock(nowIso);
        const liveJob = makeJob(queueRoot, worktree, threadId, nowIso);
        const endedJob = makeJob(queueRoot, worktree, threadId, nowIso);
        endJob(queueRoot, endedJob.id, { state: "done", line: `DONE job=${endedJob.id}` }, clock);
        const cancelledJob = makeJob(queueRoot, worktree, threadId, nowIso);
        requestCancel(queueRoot, cancelledJob.id);
        const deniedJob = makeJob(queueRoot, worktree, threadId, nowIso);
        failJob(queueRoot, deniedJob.id, "action_denied", clock);

        let settled = 0;
        const waiters: Array<() => void> = [];
        const onSettled = () => {
          settled += 1;
          for (const w of waiters.splice(0)) w();
        };
        const awaitChecks = (expected: number) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                const check = () => {
                  if (settled >= expected) {
                    queueMicrotask(resolve);
                  } else {
                    waiters.push(check);
                  }
                };
                check();
              }),
          );

        const notifier = yield* makeGuardThreadNotifier({
          shipQueueRootOverride: queueRoot,
          isProcessAlive: (id) => id.pid === 99_999,
        }).pipe(Effect.provide(makeFakeThreadService(shellRef, sent, onSettled)));
        expect(notifier).toBeDefined();

        // 1. Busy thread (active run) STILL delivers both live unwatched ship-queue and non-ship-queue notices.
        shellRef.current = makeShell({ activeRunId: RunId.make("run:active") });
        notifier!({
          threadId,
          requestId: "req_busy_sq",
          decision: "approved",
          text: "Host guard: ship-queue approved mid-turn",
          guard: "ship-queue",
          jobId: liveJob.id,
        });
        notifier!({
          threadId,
          requestId: "req_busy_gh",
          decision: "approved",
          text: "Host guard: gh approved",
          guard: "gh",
        });
        yield* awaitChecks(2);
        expect(sent).toHaveLength(2);
        expect(sent[0]!.text).toBe("Host guard: ship-queue approved mid-turn");
        expect(sent[1]!.text).toBe("Host guard: gh approved");

        // 2. Unrelated pending background task (e.g. dev server) STILL delivers for an unwatched live job.
        shellRef.current = makeShell({
          pendingBackgroundTasks: [
            { taskId: "task-dev", kind: "command", description: "dev server" },
          ],
        });
        notifier!({
          threadId,
          requestId: "req_bg_sq",
          decision: "approved",
          text: "Host guard: bg delivered",
          guard: "ship-queue",
          jobId: liveJob.id,
        });
        yield* awaitChecks(3);
        expect(sent).toHaveLength(3);
        expect(sent[2]!.text).toBe("Host guard: bg delivered");

        // 3. Live ship-queue watcher registered -> suppresses notice (watcher handles updates directly).
        shellRef.current = makeShell();
        const removeWatcher = registerWatcher(queueRoot, liveJob.id, {
          pid: 99_999,
          startTicks: "123",
        });
        notifier!({
          threadId,
          requestId: "req_watched",
          decision: "approved",
          text: "Host guard: watched suppressed",
          guard: "ship-queue",
          jobId: liveJob.id,
        });
        yield* awaitChecks(4);
        expect(sent).toHaveLength(3);
        removeWatcher();

        // 4. Already-ended or cancelled or missing job -> suppresses notice.
        notifier!({
          threadId,
          requestId: "req_ended",
          decision: "approved",
          text: "Host guard: ended suppressed",
          guard: "ship-queue",
          jobId: endedJob.id,
        });
        notifier!({
          threadId,
          requestId: "req_cancelled",
          decision: "approved",
          text: "Host guard: cancelled suppressed",
          guard: "ship-queue",
          jobId: cancelledJob.id,
        });
        notifier!({
          threadId,
          requestId: "req_missing",
          decision: "approved",
          text: "Host guard: missing suppressed",
          guard: "ship-queue",
          jobId: "999999",
        });
        yield* awaitChecks(7);
        expect(sent).toHaveLength(3);

        // 5. Idle thread, no watcher, live waiting job -> delivers notice.
        notifier!({
          threadId,
          requestId: "req_live_idle",
          decision: "approved",
          text: `Host guard: live job ${liveJob.id} approved`,
          guard: "ship-queue",
          jobId: liveJob.id,
        });
        // 6. Idle thread, no watcher, job already failed with action_denied on denial -> still notifies.
        notifier!({
          threadId,
          requestId: "req_denied_race",
          decision: "denied",
          text: `Host guard: denied ${deniedJob.id}`,
          guard: "ship-queue",
          jobId: deniedJob.id,
        });
        yield* awaitChecks(9);
        expect(sent).toHaveLength(5);
        expect(sent[3]!.text).toContain(liveJob.id);
        expect(sent[4]!.text).toContain(deniedJob.id);
      }),
  );
});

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

const makeBridgeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    mockManagedFolders,
    ProviderReplayHarness.layerWithRegistry(
      { name: "guard-notifier-bridge" },
      ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: true },
    ),
  );
};

describe("ServerApprovalBridge ended ship-queue job dismissal (#641)", () => {
  it.live(
    "auto-dismisses lingering pending ship-queue guard cards when the job ends without sending a thread notice",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-bridge-dismiss-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        const worktree = NodePath.join(dir, "wt");
        NodeFS.mkdirSync(worktree, { recursive: true });

        const threadId = ThreadId.make("thread:bridge-dismiss-1");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-dismiss"),
          threadId,
          projectId: scratchProjectId,
          title: "Ship dismiss test",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const bundle = {
          repo: "example/repo",
          branch: "feat/test",
          pr_or_issue: "#1",
          commit_sha: "0123456789abcdef0123456789abcdef01234567",
          summary: "ship-declaration (.tree-guard.conf)",
          gates: [{ gate_id: "ship-declaration", reason: "protected" }],
          protected_paths: [".tree-guard.conf"],
          protected_diff_sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          body_sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          diff_preview: "+rule",
        };
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const clock = makeClock(nowIso);
        const job = createJob(
          queueRoot,
          {
            repo: "example/repo",
            primary: worktree,
            worktree,
            branch: "feat/test",
            base_branch: "main",
            remote: "origin",
            head_sha: "0123456789abcdef0123456789abcdef01234567",
            title: "Protected diff test",
            thread_id: threadId,
          },
          "body",
          clock,
        );
        const receivedNotices: Array<{ readonly requestId: string }> = [];
        const broker = new GuardGrantBroker({
          socketPath,
          signingStateDir: dir,
          resolvePeerThreadId: async () => ({ threadId, verified: true, peerPid: process.pid }),
          queueWorkerTrust: {
            queueRoot,
            isTrustedWorker: () => true,
            isTrustedSubmitter: () => true,
          },
          notifyThread: (notice) => receivedNotices.push(notice),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        const bridge = yield* startServerApprovalBridge({
          broker,
          shipQueueRootOverride: queueRoot,
        });

        const bound = yield* Effect.promise(() =>
          sendSocketRequest(socketPath, {
            v: 2,
            op: "bind_job",
            job_id: job.id,
            cwd: worktree,
            branch: "feat/test",
          }),
        );
        expect(bound.ok).toBe(true);
        updateJob(queueRoot, job.id, {
          state: "waiting",
          waiting_for: "action",
          action_digest: protectedDiffDigest(bundle),
        });

        const res = yield* Effect.promise(() =>
          sendSocketRequest(socketPath, {
            v: 2,
            op: "request",
            wait: false,
            guard: "ship-queue",
            command: ["ship-queue", "submit", worktree, "feat/test"],
            cwd: worktree,
            reason: "Protected diff",
            job_id: job.id,
            bundle,
            timeout: 60,
          }),
        );
        expect(res.ok).toBe(true);
        expect(broker.listPending()).toHaveLength(1);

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
        const seqAfterOpen = yield* eventSink.latestSequence({ threadId });

        // End the ship-queue job while the approval card is still open.
        endJob(queueRoot, job.id, { state: "done", line: `DONE job=${job.id}` }, clock);
        yield* bridge!.reconcileNow;

        yield* eventSink
          .stream({ threadId, afterSequence: seqAfterOpen, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (ev) =>
                ev.event.type === "runtime-request.updated" &&
                ev.event.payload.status === "cancelled",
            ),
            Stream.runHead,
          );

        expect(broker.listPending()).toHaveLength(0);
        expect(receivedNotices).toHaveLength(0);
        const snap = yield* projections.getThreadSnapshot(threadId);
        expect(snap.projection.runtimeRequests.some((r) => r.status === "cancelled")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(makeBridgeTestLayer())),
  );
});
