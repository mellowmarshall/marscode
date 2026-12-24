// oxlint-disable effecttsgo/node-builtin-import -- Test harness uses temp dirs, a ship-queue root, and Unix sockets.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { canonicalProtectedDiffSha256 } from "@t3tools/guard-protocol/digests";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { protectedDiffDigest } from "@t3tools/ship-queue/houseGate";
import { createJob } from "@t3tools/ship-queue/jobStore";
import * as DateTime from "effect/DateTime";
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
import { guardNativeRequestId } from "./ServerApprovalPresentation.ts";

const tempDirs: string[] = [];
const mkTempDir = (prefix: string): string => {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  NodeFS.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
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
      { name: "server-approval-restart" },
      ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: true },
    ),
  );
};

function rpc(socketPath: string, payload: Record<string, unknown>) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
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

const SUBMIT_PID = 5100;
const WORKER_PID = 7500;

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create-${threadId}`),
      threadId,
      projectId: scratchProjectId,
      title: "Ship work",
      modelSelection: { instanceId, model: "gpt-5.3-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const awaitRequestStatus = (
  threadId: ThreadId,
  requestId: string,
  matches: (status: string) => boolean,
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    return yield* sink
      .stream({ threadId, afterSequence: 0, eventType: "runtime-request.updated" })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "runtime-request.updated" &&
            stored.event.payload.id === requestId &&
            matches(stored.event.payload.status),
        ),
        Stream.runHead,
      );
  });

describe("server approval cards across a server restart", () => {
  it.live("closes a clicked card as expired when the broker no longer knows its request", () =>
    Effect.gen(function* () {
      const dir = mkTempDir("t3-stale-click-");
      const queueRoot = NodePath.join(dir, "queue");
      NodeFS.mkdirSync(queueRoot, { recursive: true });
      const threadId = ThreadId.make("thread:stale-click");
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* createThread(threadId);

      const broker = new GuardGrantBroker({ socketPath: NodePath.join(dir, "guard.sock") });
      yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));
      yield* startServerApprovalBridge({ broker, shipQueueRootOverride: queueRoot });

      const staleId = guardNativeRequestId("t3r_lostbeforerestart00");
      yield* threads.dispatch({
        type: "server_approval.open",
        commandId: CommandId.make("open-stale"),
        threadId,
        requestId: staleId,
        requestKind: "command",
        appName: "Host guard (ship-queue)",
        prompt: "ship-queue submit",
        options: [
          { decision: "decline", label: "Deny" },
          { decision: "accept", label: "Approve" },
        ],
      });
      yield* threads.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond-stale"),
        threadId,
        requestId: staleId,
        decision: "accept",
        approvedVia: "browser-session-cookie:owner",
      });

      yield* awaitRequestStatus(threadId, staleId, (status) => status === "expired");
      const closed = yield* projections.getRuntimeRequest(threadId, staleId);
      expect(closed?.status).toBe("expired");
      expect(closed?.decision).toBeUndefined();
      const snap = yield* projections.getThreadSnapshot(threadId);
      const item = snap.projection.turnItems.find(
        (it) => it.type === "approval_request" && it.requestId === staleId,
      );
      expect(item?.status).toBe("cancelled");
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.live(
    "re-opens a restored job request as one pending card after shutdown closed the old one, and the approval reaches the worker",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-restart-card-");
        const queueRoot = mkTempDir("t3-restart-queue-");
        const worktree = mkTempDir("t3-restart-wt-");
        const socketPath = NodePath.join(dir, "guard.sock");
        const threadId = ThreadId.make("thread:restart-card");
        const threads = yield* ThreadManagement.ThreadManagementService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* createThread(threadId);

        const peer = { threadId: String(threadId), pid: SUBMIT_PID };
        const makeBroker = () =>
          new GuardGrantBroker({
            socketPath,
            signingStateDir: dir,
            resolvePeerThreadId: async () => ({
              verified: true,
              threadId: peer.threadId,
              peerPid: peer.pid,
            }),
            queueWorkerTrust: {
              queueRoot,
              isTrustedWorker: (pid) => pid === WORKER_PID,
              isTrustedSubmitter: (pid) => pid === SUBMIT_PID,
            },
          });

        const submittedAt = DateTime.formatIso(yield* DateTime.now);
        const branch = "feat/restart-card";
        const bundle = {
          repo: "example-org/example-repo",
          branch,
          pr_or_issue: "",
          gates: [{ gate_id: "playbook", reason: "PLAYBOOK.md modified" }],
          protected_paths: ["PLAYBOOK.md"],
          protected_diff_sha256: canonicalProtectedDiffSha256("diff --git a/PLAYBOOK.md\n+x"),
          body_sha256: "",
          commit_sha: "e".repeat(40),
        };
        const jobId = createJob(
          queueRoot,
          {
            repo: "example-org/example-repo",
            primary: worktree,
            worktree,
            branch,
            base_branch: "main",
            remote: "origin",
            title: "restart card",
            head_sha: "e".repeat(40),
            action_digest: protectedDiffDigest(bundle),
          },
          "body\n",
          { now: () => submittedAt },
        ).id;

        const first = makeBroker();
        yield* Effect.promise(() => first.start("linux"));
        yield* startServerApprovalBridge({ broker: first, shipQueueRootOverride: queueRoot });
        const bound = yield* Effect.promise(() =>
          rpc(socketPath, { v: 2, op: "bind_job", job_id: jobId, cwd: worktree, branch }),
        );
        expect(bound.ok).toBe(true);
        Object.assign(peer, { threadId: "", pid: WORKER_PID });
        const base = {
          v: 2,
          guard: "ship-queue",
          command: ["ship-queue", "submit", worktree, branch],
          cwd: worktree,
          job_id: jobId,
          bundle,
        };
        const asked = yield* Effect.promise(() =>
          rpc(socketPath, { ...base, op: "request", wait: false }),
        );
        const requestId = String(asked.request_id);
        const firstCard = guardNativeRequestId(requestId, 0);
        yield* awaitRequestStatus(threadId, firstCard, (status) => status === "pending");

        yield* Effect.promise(() => first.close());
        yield* awaitRequestStatus(threadId, firstCard, (status) => status !== "pending");

        const second = makeBroker();
        yield* Effect.addFinalizer(() => Effect.promise(() => second.close()));
        yield* Effect.promise(() => second.start("linux"));
        expect(second.listPending().map((req) => req.requestId)).toEqual([requestId]);
        const bridge = yield* startServerApprovalBridge({
          broker: second,
          shipQueueRootOverride: queueRoot,
        });
        yield* bridge!.reconcileNow;

        const reopened = guardNativeRequestId(requestId, 1);
        yield* awaitRequestStatus(threadId, reopened, (status) => status === "pending");
        const snap = yield* projections.getThreadSnapshot(threadId);
        expect(
          snap.projection.runtimeRequests.filter((req) => req.status === "pending"),
        ).toHaveLength(1);

        const approvedInBroker = new Promise<void>((resolve) => {
          second.subscribe((event) => {
            if (
              event.type === "pending_resolved" &&
              event.requestId === requestId &&
              event.decision === "approved"
            ) {
              resolve();
            }
          });
        });
        yield* threads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("respond-restored"),
          threadId,
          requestId: reopened,
          decision: "accept",
          approvedVia: "browser-session-cookie:owner",
        });
        yield* Effect.promise(() => approvedInBroker);
        const granted = yield* Effect.promise(() =>
          rpc(socketPath, { ...base, op: "check", request_id: requestId }),
        );
        expect(granted.ok).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );
});
