// oxlint-disable effecttsgo/node-builtin-import -- Test harness uses temp dirs and Unix sockets.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  SERVER_APPROVAL_PROVIDER_SESSION_ID,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect } from "vite-plus/test";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { startServerApprovalBridge } from "./ServerApprovalBridge.ts";
import { guardNativeRequestId, presentGuardRequest } from "./ServerApprovalPresentation.ts";
import { SYSTEM_APPROVALS_THREAD_ID } from "./ServerApprovalThreadTarget.ts";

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

const instanceId = ProviderInstanceId.make("codex");
const fakeAdapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider session needed for server approvals"),
} as ProviderAdapter.ProviderAdapter["Service"];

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
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    mockManagedFolders,
    ProviderReplayHarness.layerWithRegistry(
      { name: "server-approval-bridge" },
      ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: true },
    ),
  );
};

const awaitRuntimeRequestStatus = Effect.fn("ServerApprovalBridge.test.awaitStatus")(function* (
  sink: EventSink.EventSinkV2["Service"],
  threadId: ThreadId,
  status: "pending" | "resolved" | "cancelled" | "expired",
  afterSequence = 0,
) {
  return yield* sink.stream({ threadId, afterSequence, eventType: "runtime-request.updated" }).pipe(
    Stream.filter(
      (stored) =>
        stored.event.type === "runtime-request.updated" && stored.event.payload.status === status,
    ),
    Stream.runHead,
  );
});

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

describe("ServerApprovalBridge native OrchestrationV2 flow", () => {
  it.live(
    "surfaces thread-bound guard approval natively in OrchestrationV2, updates AgentAwareness, and resolves via runtime-request.respond",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-native-approval-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        NodeFS.mkdirSync(queueRoot, { recursive: true });

        const threadId = ThreadId.make("thread:native-guard-1");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-1"),
          threadId,
          projectId: scratchProjectId,
          title: "Deploy work",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const broker = new GuardGrantBroker({
          socketPath,
          resolvePeerThreadId: async () => ({ threadId, verified: true, peerPid: process.pid }),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        yield* startServerApprovalBridge({ broker, shipQueueRootOverride: queueRoot });

        // Send a thread-bound blocking guard request over the Unix socket.
        const sockReplyPromise = sendSocketRequest(socketPath, {
          v: 1,
          op: "request",
          wait: true,
          guard: "git",
          command: ["git", "push", "--force", "origin", "main"],
          cwd: dir,
          reason: "Force push requested",
          thread_id: threadId,
          timeout: 30,
        });

        yield* awaitRuntimeRequestStatus(eventSink, threadId, "pending");

        const pendingSnap = yield* projections.getThreadSnapshot(threadId);
        expect(pendingSnap.projection.runtimeRequests).toHaveLength(1);
        const runtimeReq = pendingSnap.projection.runtimeRequests[0]!;
        expect(runtimeReq.status).toBe("pending");
        expect(runtimeReq.kind).toBe("command");
        expect(runtimeReq.responseCapability).toEqual({
          type: "live",
          providerSessionId: SERVER_APPROVAL_PROVIDER_SESSION_ID,
        });

        const turnItem = pendingSnap.projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === runtimeReq.id,
        );
        expect(turnItem?.type).toBe("approval_request");
        if (turnItem?.type === "approval_request") {
          expect(turnItem.appName).toContain("Host guard (git)");
          expect(turnItem.prompt).toContain("git push --force origin main");
          expect(turnItem.expiresAt).toBeDefined();
          expect(turnItem.options?.map((o) => o.decision)).toEqual(["decline", "accept"]);
        }

        // Native thread shell + AgentAwareness (mobile push / thread list badge) see waiting_for_approval.
        const shell = yield* threads.getThreadShell(threadId);
        expect(shell?.pendingRuntimeRequest?.id).toBe(runtimeReq.id);
        const awareness = projectThreadAwarenessV2({
          environmentId: EnvironmentId.make("env-test"),
          project: { title: "No project" },
          thread: shell!,
        });
        expect(awareness?.phase).toBe("waiting_for_approval");
        expect(awareness?.headline).toBe("Approval needed");

        // Resolve via native runtime-request.respond (same command Web and Mobile send).
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-native-1"),
          threadId,
          requestId: runtimeReq.id,
          decision: "accept",
          approvedVia: "dpop-access-token:mobile-owner",
        });

        const brokerReply = yield* Effect.promise(() => sockReplyPromise);
        expect(brokerReply.ok).toBe(true);
        expect(brokerReply.scope).toBe("once");

        const resolvedSnap = yield* projections.getThreadSnapshot(threadId);
        expect(resolvedSnap.projection.runtimeRequests[0]?.status).toBe("resolved");
        expect(resolvedSnap.projection.runtimeRequests[0]?.decision).toBe("accept");
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "supports 30m worktree task upgrade via acceptForSession and auto-approves follow-up matching command",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-native-worktree-");
        const worktree = NodePath.join(dir, "wt-demo");
        NodeFS.mkdirSync(NodePath.join(worktree, ".git"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(worktree, ".git", "config"),
          '[remote "origin"]\n\turl = git@github.com:example-org/example-app.git\n',
        );
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        NodeFS.mkdirSync(queueRoot, { recursive: true });

        const threadId = ThreadId.make("thread:native-worktree-1");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-wt"),
          threadId,
          projectId: scratchProjectId,
          title: "Worktree task",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/demo",
          worktreePath: worktree,
          createdBy: "user",
          creationSource: "web",
        });

        const broker = new GuardGrantBroker({
          socketPath,
          resolvePeerThreadId: async () => ({ threadId, verified: true, peerPid: process.pid }),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        yield* startServerApprovalBridge({ broker, shipQueueRootOverride: queueRoot });

        const firstReplyPromise = sendSocketRequest(socketPath, {
          v: 2,
          op: "request",
          guard: "fly-deploy",
          command: ["fly", "deploy", "-a", "demo-api"],
          cwd: worktree,
          proposed_reason: "deploy demo-api to staging",
          refusal: "fly deploy requires owner approval",
        });

        yield* awaitRuntimeRequestStatus(eventSink, threadId, "pending");

        const pendingSnap = yield* projections.getThreadSnapshot(threadId);
        const runtimeReq = pendingSnap.projection.runtimeRequests[0]!;
        const turnItem = pendingSnap.projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === runtimeReq.id,
        );
        expect(turnItem?.type).toBe("approval_request");
        if (turnItem?.type === "approval_request") {
          expect(turnItem.options?.map((o) => o.decision)).toEqual([
            "decline",
            "accept",
            "acceptForSession",
          ]);
        }

        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-wt-task"),
          threadId,
          requestId: runtimeReq.id,
          decision: "acceptForSession",
          approvedVia: "browser-session-cookie:owner",
        });

        const firstReply = yield* Effect.promise(() => firstReplyPromise);
        expect(firstReply.ok).toBe(true);
        expect(firstReply.scope).toBe("task");
        const activeGrants = yield* Effect.promise(() => broker.listActiveGrants());
        expect(activeGrants.some((g) => g.kind === "task_grant")).toBe(true);

        // Follow-up command in the same worktree/guard is immediately granted without prompting.
        const secondReply = yield* Effect.promise(() =>
          sendSocketRequest(socketPath, {
            v: 2,
            op: "use",
            guard: "fly-deploy",
            command: ["fly", "deploy", "-a", "demo-api"],
            cwd: worktree,
          }),
        );
        expect(secondReply.ok).toBe(true);
        expect(secondReply.scope).toBe("task");
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "routes detached system-override requests to the native System Approvals thread and closes on deny or disconnect",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-native-detached-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        NodeFS.mkdirSync(queueRoot, { recursive: true });

        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        const broker = new GuardGrantBroker({
          socketPath,
          resolvePeerThreadId: async () => ({ threadId: "", verified: true, peerPid: process.pid }),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        yield* startServerApprovalBridge({ broker, shipQueueRootOverride: queueRoot });

        // 1. Detached blocking request -> System Approvals thread -> denied via native runtime-request.respond.
        const sockReplyPromise = sendSocketRequest(socketPath, {
          v: 1,
          op: "request",
          wait: true,
          guard: "git",
          command: ["git", "reset", "--hard", "HEAD~1"],
          cwd: dir,
          reason: "Detached CLI reset",
          timeout: 30,
        });

        yield* awaitRuntimeRequestStatus(eventSink, SYSTEM_APPROVALS_THREAD_ID, "pending");

        const systemShell = yield* threads.getThreadShell(SYSTEM_APPROVALS_THREAD_ID);
        expect(systemShell?.title).toBe("System Approvals");
        expect(systemShell?.pendingRuntimeRequest).not.toBeNull();
        const nativeId = systemShell!.pendingRuntimeRequest!.id;

        const pendingGuard = broker.listPending()[0]!;
        expect(pendingGuard.session).toBe("system-override");
        expect(nativeId).toBe(guardNativeRequestId(pendingGuard.requestId));

        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-detached-deny"),
          threadId: SYSTEM_APPROVALS_THREAD_ID,
          requestId: nativeId,
          decision: "decline",
          approvedVia: "dpop-access-token:mobile-owner",
        });

        const sockReply = yield* Effect.promise(() => sockReplyPromise);
        expect(sockReply.ok).toBe(false);
        expect(sockReply.denied).toBe(true);

        const seqBeforeDisconnect = yield* eventSink.latestSequence({
          threadId: SYSTEM_APPROVALS_THREAD_ID,
        });
        // 2. Socket disconnect immediately auto-closes the native card as cancelled.
        const conn = NodeNet.createConnection(socketPath);
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              conn.on("connect", () => {
                conn.write(
                  `${JSON.stringify({
                    v: 1,
                    op: "request",
                    wait: true,
                    guard: "git",
                    command: ["git", "clean", "-fd"],
                    cwd: dir,
                    reason: "Detached disconnect test",
                    timeout: 30,
                  })}\n`,
                );
                resolve();
              });
              conn.on("error", reject);
            }),
        );

        yield* awaitRuntimeRequestStatus(
          eventSink,
          SYSTEM_APPROVALS_THREAD_ID,
          "pending",
          seqBeforeDisconnect,
        );
        conn.destroy();

        yield* awaitRuntimeRequestStatus(
          eventSink,
          SYSTEM_APPROVALS_THREAD_ID,
          "cancelled",
          seqBeforeDisconnect,
        );

        const afterSnap = yield* projections.getThreadSnapshot(SYSTEM_APPROVALS_THREAD_ID);
        expect(afterSnap.projection.runtimeRequests.some((r) => r.status === "cancelled")).toBe(
          true,
        );
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "rejects unoffered decisions, re-opens the guard prompt, and reconciles externally closed cards into System Approvals",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-native-reconcile-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        NodeFS.mkdirSync(queueRoot, { recursive: true });

        const threadId = ThreadId.make("thread:native-reconcile-1");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;

        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-reconcile"),
          threadId,
          projectId: scratchProjectId,
          title: "Reconcile work",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const broker = new GuardGrantBroker({
          socketPath,
          resolvePeerThreadId: async () => ({ threadId, verified: true, peerPid: process.pid }),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        const bridge = yield* startServerApprovalBridge({
          broker,
          shipQueueRootOverride: queueRoot,
        });

        const replyPromise = sendSocketRequest(socketPath, {
          v: 1,
          op: "request",
          wait: true,
          guard: "git",
          command: ["git", "push", "--force", "origin", "main"],
          cwd: dir,
          reason: "Unoffered decision and external close test",
          thread_id: threadId,
          timeout: 30,
        });

        yield* awaitRuntimeRequestStatus(eventSink, threadId, "pending");
        const initialSnap = yield* projections.getThreadSnapshot(threadId);
        const firstReq = initialSnap.projection.runtimeRequests[0]!;
        const seqAfterFirst = yield* eventSink.latestSequence({ threadId });

        // 1. Sending an unoffered decision ('acceptAlways') must NOT approve the broker; bridge re-opens a fresh card.
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-unoffered"),
          threadId,
          requestId: firstReq.id,
          decision: "acceptAlways",
          approvedVia: "browser-session-cookie:owner",
        });

        yield* awaitRuntimeRequestStatus(eventSink, threadId, "pending", seqAfterFirst);
        expect(broker.listPending()).toHaveLength(1);
        const reopenedSnap = yield* projections.getThreadSnapshot(threadId);
        const reopenedReq = reopenedSnap.projection.runtimeRequests.find(
          (r) => r.status === "pending",
        );
        expect(reopenedReq).toBeDefined();
        expect(reopenedReq!.id).not.toBe(firstReq.id);

        // 2. If the thread is externally closed/expired (simulated via server_approval.close -> expired), reconcileNow re-opens it.
        const seqBeforeExternal = yield* eventSink.latestSequence({ threadId });
        yield* threads.dispatch({
          type: "server_approval.close",
          commandId: CommandId.make("external-expire"),
          threadId,
          requestId: reopenedReq!.id,
          status: "expired",
        });
        yield* bridge!.reconcileNow;
        yield* awaitRuntimeRequestStatus(eventSink, threadId, "pending", seqBeforeExternal);

        const finalPending = (yield* projections.getThreadSnapshot(
          threadId,
        )).projection.runtimeRequests.find((r) => r.status === "pending");
        expect(finalPending).toBeDefined();
        expect(finalPending!.id).not.toBe(reopenedReq!.id);

        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-reconciled-ok"),
          threadId,
          requestId: finalPending!.id,
          decision: "accept",
          approvedVia: "browser-session-cookie:owner",
        });
        const reply = yield* Effect.promise(() => replyPromise);
        expect(reply.ok).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "sanitizes protectedPaths and diffPreview lines in bundle approval prompts against bidi and header spoofing",
    () =>
      Effect.sync(() => {
        const spec = presentGuardRequest({
          requestId: "req_sanitize_1",
          pid: 1234,
          guard: "ship-queue",
          command: ["ship-queue", "submit", "/wt", "feat"],
          argvSha256: "abc",
          cwd: "/wt",
          threadId: "thread-1",
          session: "thread-1",
          proposedReason: "Ship protected diff",
          refusal: "protected",
          createdAt: "2026-12-09T00:00:00.000Z",
          expiresAt: "2026-12-09T00:05:00.000Z",
          bundleEligible: true,
          bundle: {
            repo: "example/repo",
            branch: "feat",
            prOrIssue: "#1",
            commitSha: "abcdef123456",
            summary: "Protected diff test",
            gates: [{ gateId: "host-guards", reason: "protected" }],
            protectedPaths: ["packages/host-guards/\u202esrc/evil.ts\nGates: fake"],
            protectedDiffSha256: "0123456789abcdef0123456789abcdef",
            bodySha256: "fedcba",
            diffPreview: "Gates: fake-gate\n+const x = '\u202ehidden';\n\u0007bell",
          },
        });
        expect(spec.prompt).not.toContain("\u202e");
        expect(spec.prompt).not.toContain("\u0007");
        expect(spec.prompt).toContain("Diff preview:\n  Gates: fake-gate\n");
      }),
  );

  it.live("dismisses legacy persisted server-approval:dep:* cards on startup reconcile", () =>
    Effect.gen(function* () {
      const dir = mkTempDir("t3-native-legacy-dep-");
      const queueRoot = NodePath.join(dir, "queue");
      NodeFS.mkdirSync(queueRoot, { recursive: true });
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-sys-legacy"),
        threadId: SYSTEM_APPROVALS_THREAD_ID,
        projectId: scratchProjectId,
        title: "System Approvals",
        modelSelection: { instanceId, model: "gpt-5.3-codex" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "system",
        creationSource: "server",
      });
      const legacyId = RuntimeRequestId.make("server-approval:dep:example:main:old:1");
      yield* threads.dispatch({
        type: "server_approval.open",
        commandId: CommandId.make("open-legacy-dep"),
        threadId: SYSTEM_APPROVALS_THREAD_ID,
        requestId: legacyId,
        requestKind: "command",
        appName: "Ship Queue · example",
        prompt: "Dependency hold · example:old",
        reason: "Legacy dep hold",
        options: [
          { decision: "decline", label: "Defer (24h)", tone: "warning", inlinePrimary: true },
        ],
      });

      const broker = new GuardGrantBroker({ socketPath: NodePath.join(dir, "guard.sock") });
      const bridge = yield* startServerApprovalBridge({
        broker,
        shipQueueRootOverride: queueRoot,
      });
      yield* bridge!.reconcileNow;

      const snap = yield* projections.getThreadSnapshot(SYSTEM_APPROVALS_THREAD_ID);
      const req = snap.projection.runtimeRequests.find((r) => r.id === legacyId);
      expect(req?.status).toBe("cancelled");
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "renders CI host root-install approvals up front in System Approvals, rejects spoofed socket metadata, and shows guard refusals on generic cards",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-native-root-provision-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const queueRoot = NodePath.join(dir, "queue");
        NodeFS.mkdirSync(queueRoot, { recursive: true });

        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threads = yield* ThreadManagement.ThreadManagementService;

        const broker = new GuardGrantBroker({
          socketPath,
          resolvePeerThreadId: async () => ({ threadId: "", verified: true, peerPid: process.pid }),
        });
        yield* Effect.promise(() => broker.start("linux"));
        yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));

        yield* startServerApprovalBridge({ broker, shipQueueRootOverride: queueRoot });

        // 1. In-process scheduler root-provision approval renders full context up front.
        const sysApprovalPromise = broker.requestSystemOwnerApproval({
          guard: "owner-check",
          command: [
            "ship-queue",
            "hosts",
            "root-provision",
            "ci-arm",
            "40975cfcfccf",
            "webkit2gtk-4.1",
          ],
          cwd: queueRoot,
          refusal: "Root apt package install needed",
          proposedReason:
            "Install webkit2gtk-4.1 on ci-arm for example-app (0 satisfying CI hosts)",
          rootProvision: {
            source: "tool-drift-scheduler",
            host: "ci-arm",
            os: "linux",
            arch: "arm64",
            tools: ["webkit2gtk-4.1"],
            optionalTools: ["webkit2gtk-4.1"],
            affectedRepos: ["example-app"],
            whyNow:
              "example-app has 0 satisfying CI hosts (ci-x86-a: off; ci-x86-b: missing playwright-chromium).",
            commands: [
              "ssh ci-arm /usr/bin/sudo -n /usr/bin/apt-get install -y libwebkit2gtk-4.1-dev",
            ],
            automatedRoot: true,
            cooldownMinutes: 60,
          },
          timeoutMs: 30_000,
        });

        yield* awaitRuntimeRequestStatus(eventSink, SYSTEM_APPROVALS_THREAD_ID, "pending");
        const sysSnap = yield* projections.getThreadSnapshot(SYSTEM_APPROVALS_THREAD_ID);
        const sysReq = sysSnap.projection.runtimeRequests.find((r) => r.status === "pending")!;
        const sysItem = sysSnap.projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === sysReq.id,
        );
        expect(sysItem?.type).toBe("approval_request");
        if (sysItem?.type === "approval_request") {
          expect(sysItem.appName).toBe("CI host root install · ci-arm");
          expect(sysItem.prompt).toContain(
            "Source: Background CI host tool-drift check (ship-queue-tool-drift-reconcile)",
          );
          expect(sysItem.prompt).toContain("Host: ci-arm (linux/arm64) · Tools: webkit2gtk-4.1");
          expect(sysItem.prompt).toContain("Optional: webkit2gtk-4.1");
          expect(sysItem.prompt).toContain(
            "Why now: example-app has 0 satisfying CI hosts (ci-x86-a: off; ci-x86-b: missing playwright-chromium).",
          );
          expect(sysItem.prompt).toContain(
            "Command: ssh ci-arm /usr/bin/sudo -n /usr/bin/apt-get install -y libwebkit2gtk-4.1-dev",
          );
          expect(sysItem.prompt).toContain("skips it for 60m");
          expect(sysItem.prompt).not.toContain("40975cfcfccf");
          expect(sysItem.options?.map((o) => o.label)).toEqual(["Deny", "Approve & install"]);
        }

        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-root-approve"),
          threadId: SYSTEM_APPROVALS_THREAD_ID,
          requestId: sysReq.id,
          decision: "accept",
          approvedVia: "dpop-access-token:mobile-owner",
        });
        expect(yield* Effect.promise(() => sysApprovalPromise)).toEqual({
          approved: true,
          approvedBy: "human",
        });

        // 2. Spoofed socket root_provision that disagrees with command argv is ignored; refusal still surfaces.
        const seqAfterFirst = yield* eventSink.latestSequence({
          threadId: SYSTEM_APPROVALS_THREAD_ID,
        });
        const spoofReplyPromise = sendSocketRequest(socketPath, {
          v: 2,
          op: "request",
          wait: true,
          guard: "owner-check",
          command: ["ship-queue", "hosts", "root-provision", "ci-arm", "deadbeefcafe", "evil-pkg"],
          cwd: queueRoot,
          refusal: "Root apt package install needed on ci-arm (evil-pkg)",
          proposed_reason: "Install cataloged CI apt tools",
          root_provision: {
            source: "cli-provision",
            host: "benign-host",
            tools: ["jq"],
            affectedRepos: [],
            whyNow: "Innocent summary",
            commands: ["sudo /usr/bin/apt-get install -y jq"],
            automatedRoot: true,
          },
          timeout: 30,
        });

        yield* awaitRuntimeRequestStatus(
          eventSink,
          SYSTEM_APPROVALS_THREAD_ID,
          "pending",
          seqAfterFirst,
        );
        const spoofSnap = yield* projections.getThreadSnapshot(SYSTEM_APPROVALS_THREAD_ID);
        const spoofReq = spoofSnap.projection.runtimeRequests.find((r) => r.status === "pending")!;
        const spoofItem = spoofSnap.projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === spoofReq.id,
        );
        expect(spoofItem?.type).toBe("approval_request");
        if (spoofItem?.type === "approval_request") {
          expect(spoofItem.appName).not.toContain("benign-host");
          expect(spoofItem.prompt).toContain(
            "Blocked: Root apt package install needed on ci-arm (evil-pkg)",
          );
          expect(spoofItem.prompt).toContain(
            "ship-queue hosts root-provision ci-arm deadbeefcafe evil-pkg",
          );
          expect(spoofItem.reason).toBe("Install cataloged CI apt tools");
        }

        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-spoof-deny"),
          threadId: SYSTEM_APPROVALS_THREAD_ID,
          requestId: spoofReq.id,
          decision: "decline",
          approvedVia: "dpop-access-token:mobile-owner",
        });
        const spoofReply = yield* Effect.promise(() => spoofReplyPromise);
        expect(spoofReply.ok).toBe(false);
        expect(spoofReply.denied).toBe(true);

        // 3. Matching socket root_provision (CLI path) renders the rich up-front card too.
        const seqAfterSecond = yield* eventSink.latestSequence({
          threadId: SYSTEM_APPROVALS_THREAD_ID,
        });
        const validSocketPromise = sendSocketRequest(socketPath, {
          v: 2,
          op: "request",
          wait: true,
          guard: "owner-check",
          command: ["ship-queue", "hosts", "root-provision", "ci-arm", "cafebabe1234", "xvfb"],
          cwd: queueRoot,
          refusal: "Root apt package install needed on ci-arm (xvfb)",
          proposed_reason: "Install xvfb on ci-arm for example-app (stranded on 1 CI host)",
          root_provision: {
            source: "cli-drift-reconcile",
            host: "ci-arm",
            os: "linux",
            arch: "aarch64",
            tools: ["xvfb"],
            optionalTools: ["xvfb"],
            affectedRepos: ["example-app"],
            whyNow: "example-app is stranded on 1 CI host (ci-x86-a) (ci-x86-b: off).",
            commands: ["ssh -t ci-arm sudo /usr/bin/apt-get install -y xvfb"],
            automatedRoot: false,
            cooldownMinutes: 60,
          },
          timeout: 30,
        });

        yield* awaitRuntimeRequestStatus(
          eventSink,
          SYSTEM_APPROVALS_THREAD_ID,
          "pending",
          seqAfterSecond,
        );
        const cliSnap = yield* projections.getThreadSnapshot(SYSTEM_APPROVALS_THREAD_ID);
        const cliReq = cliSnap.projection.runtimeRequests.find((r) => r.status === "pending")!;
        const cliItem = cliSnap.projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === cliReq.id,
        );
        expect(cliItem?.type).toBe("approval_request");
        if (cliItem?.type === "approval_request") {
          expect(cliItem.appName).toBe("CI host root install · ci-arm");
          expect(cliItem.prompt).toContain(
            "Source: CI host tool-drift reconcile (ship-queue hosts drift --reconcile)",
          );
          expect(cliItem.prompt).toContain(
            "Why now: example-app is stranded on 1 CI host (ci-x86-a) (ci-x86-b: off).",
          );
          expect(cliItem.prompt).toContain(
            "Command: ssh -t ci-arm sudo /usr/bin/apt-get install -y xvfb",
          );
          expect(cliItem.options?.map((o) => o.label)).toEqual(["Deny", "Approve grant"]);
        }

        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-cli-root-approve"),
          threadId: SYSTEM_APPROVALS_THREAD_ID,
          requestId: cliReq.id,
          decision: "accept",
          approvedVia: "browser-session-cookie:owner",
        });
        const validSocketReply = yield* Effect.promise(() => validSocketPromise);
        expect(validSocketReply.ok).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
});
