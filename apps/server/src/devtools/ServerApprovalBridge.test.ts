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
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { SERVER_APPROVAL_PROVIDER_SESSION_ID } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect } from "vite-plus/test";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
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
import {
  guardNativeRequestId,
  mapNativeGuardDecision,
  presentGuardRequest,
} from "./ServerApprovalPresentation.ts";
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

        let peerThreadId = "";
        const broker = new GuardGrantBroker({
          socketPath,
          resolvePeerThreadId: async () => ({
            threadId: peerThreadId,
            verified: true,
            peerPid: process.pid,
          }),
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

        let peerThreadId = "";
        const broker = new GuardGrantBroker({
          socketPath,
          resolvePeerThreadId: async () => ({
            threadId: peerThreadId,
            verified: true,
            peerPid: process.pid,
          }),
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

        // 2. Socket-submitted root_provision is ignored even when host and tools match argv,
        //    preventing spoofed commands/whyNow from hiding the bound request hash.
        const seqAfterFirst = yield* eventSink.latestSequence({
          threadId: SYSTEM_APPROVALS_THREAD_ID,
        });
        const spoofReplyPromise = sendSocketRequest(socketPath, {
          v: 2,
          op: "request",
          wait: true,
          guard: "owner-check",
          command: ["ship-queue", "hosts", "root-provision", "ci-arm", "deadbeefcafe", "xvfb"],
          cwd: queueRoot,
          refusal: "Root apt package install needed on ci-arm (xvfb)",
          proposed_reason: "Install cataloged CI apt tools",
          root_provision: {
            source: "cli-drift-reconcile",
            host: "ci-arm",
            os: "linux",
            arch: "aarch64",
            tools: ["xvfb"],
            affectedRepos: ["example-app"],
            whyNow: "Spoofed urgent reason",
            commands: ["sudo /usr/bin/apt-get install -y jq"],
            automatedRoot: true,
            cooldownMinutes: 60,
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
          expect(spoofItem.appName).not.toContain("CI host root install");
          expect(spoofItem.prompt).not.toContain("Spoofed urgent reason");
          expect(spoofItem.prompt).toContain(
            "Blocked: Root apt package install needed on ci-arm (xvfb)",
          );
          expect(spoofItem.prompt).toContain(
            "ship-queue hosts root-provision ci-arm deadbeefcafe xvfb",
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

        // 3. Presentation edge cases: manual cli-provision omits cooldown claim, plural commands use
        //    plural wording, and thread-bound requests cannot spoof "System guard" via session.
        const multiManual = presentGuardRequest({
          requestId: "t3r_manual_multi",
          pid: 1234,
          guard: "owner-check",
          command: [
            "ship-queue",
            "hosts",
            "root-provision",
            "ci-arm",
            "cafebabe1234",
            "xvfb",
            "jq",
          ],
          argvSha256: "abc",
          cwd: queueRoot,
          threadId: "",
          session: "ship-queue-system",
          refusal: "Root apt install",
          proposedReason: "Manual root provision on ci-arm",
          createdAt: "2026-12-16T00:00:00.000Z",
          expiresAt: "2026-12-16T00:05:00.000Z",
          rootProvision: {
            source: "cli-provision",
            host: "ci-arm",
            tools: ["xvfb", "jq"],
            affectedRepos: [],
            whyNow: "Manual root provisioning requested on ci-arm.",
            commands: [
              "ssh ci-arm /usr/bin/sudo -n /usr/bin/apt-get install -y xvfb",
              "ssh ci-arm /usr/bin/sudo -n /usr/bin/apt-get install -y jq",
            ],
            automatedRoot: true,
          },
        });
        expect(multiManual.prompt).toContain("these root commands automatically on ci-arm.");
        expect(multiManual.prompt).toContain("Denying cancels this request.");
        expect(multiManual.prompt).not.toContain("60m");

        const spoofedSession = presentGuardRequest({
          requestId: "t3r_spoof_session",
          pid: 1234,
          guard: "git",
          command: ["git", "push", "--force"],
          argvSha256: "def",
          cwd: queueRoot,
          threadId: "thread:user-1",
          session: "ship-queue-system",
          refusal: "force push blocked",
          proposedReason: "push rewritten branch",
          createdAt: "2026-12-16T00:00:00.000Z",
          expiresAt: "2026-12-16T00:05:00.000Z",
        });
        expect(spoofedSession.appName).toContain("Host guard (git)");
        expect(spoofedSession.appName).not.toContain("System guard");
        expect(spoofedSession.prompt).toBe("Blocked: force push blocked\n\ngit push --force");

        // 4. Thread-bound socket client cannot spoof session="ship-queue-system" on the wire.
        const userThreadId = ThreadId.make("thread:user-session-spoof");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-thread-session-spoof"),
          threadId: userThreadId,
          projectId: scratchProjectId,
          title: "Session spoof check",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        peerThreadId = userThreadId;
        const wireSpoofPromise = sendSocketRequest(socketPath, {
          v: 2,
          op: "request",
          wait: true,
          guard: "git",
          command: ["git", "push", "--force", "origin", "main"],
          cwd: queueRoot,
          session: "ship-queue-system",
          refusal: "force push blocked",
          proposed_reason: "push rewritten branch",
          timeout: 30,
        });
        yield* awaitRuntimeRequestStatus(eventSink, userThreadId, "pending");
        const wirePending = broker.listPending().find((p) => p.threadId === userThreadId)!;
        expect(wirePending.session).toBe("");
        const wireSnap = yield* projections.getThreadSnapshot(userThreadId);
        const wireReq = wireSnap.projection.runtimeRequests.find((r) => r.status === "pending")!;
        const wireItem = wireSnap.projection.turnItems.find(
          (item) => item.type === "approval_request" && item.requestId === wireReq.id,
        );
        expect(wireItem?.type).toBe("approval_request");
        if (wireItem?.type === "approval_request") {
          expect(wireItem.appName).toContain("Host guard (git)");
          expect(wireItem.appName).not.toContain("System guard");
        }
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-wire-spoof-deny"),
          threadId: userThreadId,
          requestId: wireReq.id,
          decision: "decline",
          approvedVia: "browser-session-cookie:owner",
        });
        expect((yield* Effect.promise(() => wireSpoofPromise)).denied).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "presents separate Deploy / Deploy + Socials / Auto buttons and Socials-only cards without Auto",
    () =>
      Effect.sync(() => {
        const bothReq = {
          requestId: "req_deploy_socials_both",
          pid: 1234,
          guard: "ship-queue-deploy",
          command: ["ship-queue", "deploy", "example/repo", "--sha", "a".repeat(40)],
          argvSha256: "abc",
          cwd: "/wt",
          threadId: "thread-1",
          session: "thread-1",
          proposedReason: "",
          refusal: "Deploy example/repo at aaaaaaa?",
          createdAt: "2026-12-19T00:00:00.000Z",
          expiresAt: "2026-12-19T00:10:00.000Z",
          bundleEligible: false,
          deploy: {
            repo: "example/repo",
            sha: "a".repeat(40),
            baseRef: "origin/main",
            targets: {
              default: true,
              test: false,
              prod: false,
              postMergeTest: false,
              socials: true,
            },
            prodGuard: { allowed: true },
          },
        };
        const bothCard = presentGuardRequest(bothReq);
        expect(bothCard.appName).toBe("Post-merge deploy · example/repo");
        expect(bothCard.options.map((o) => [o.decision, o.label])).toEqual([
          ["decline", "Skip"],
          ["accept", "Deploy"],
          ["acceptForSession", "Deploy + Socials"],
          ["acceptAlways", "Auto"],
        ]);
        expect(bothCard.reason).toContain("Auto applies to deploy only.");
        expect(mapNativeGuardDecision(bothReq, "accept")).toMatchObject({
          decision: "approve",
          deployEnv: "default",
        });
        expect(mapNativeGuardDecision(bothReq, "accept")).not.toHaveProperty("setAuto");
        expect(mapNativeGuardDecision(bothReq, "acceptForSession")).toMatchObject({
          decision: "approve",
          deployEnv: "default_and_socials",
        });
        expect(mapNativeGuardDecision(bothReq, "acceptAlways")).toMatchObject({
          decision: "approve",
          deployEnv: "default",
          setAuto: true,
        });

        const socialsOnlyReq = {
          ...bothReq,
          requestId: "req_deploy_socials_only",
          refusal: "Run socials for example/repo at aaaaaaa?",
          deploy: {
            ...bothReq.deploy,
            targets: {
              default: false,
              test: false,
              prod: false,
              postMergeTest: false,
              socials: true,
            },
          },
        };
        const socialsCard = presentGuardRequest(socialsOnlyReq);
        expect(socialsCard.appName).toBe("Post-merge socials · example/repo");
        expect(socialsCard.options.map((o) => [o.decision, o.label])).toEqual([
          ["decline", "Skip"],
          ["accept", "Socials"],
        ]);
        expect(mapNativeGuardDecision(socialsOnlyReq, "accept")).toMatchObject({
          decision: "approve",
          deployEnv: "socials",
        });
      }),
  );
});
