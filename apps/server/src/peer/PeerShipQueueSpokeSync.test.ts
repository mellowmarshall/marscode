// oxlint-disable effecttsgo/node-builtin-import -- End-to-end integration tests for first-class PeerLink spoke ship-queue thread holds, notices, remote approvals, cross-spoke isolation, and live log tails (#1042).
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PeerLinkError,
  PEER_LINK_SHIP_QUEUE_APPROVAL_DECIDE_ROUTE,
  PEER_LINK_SHIP_QUEUE_SPOKE_STATE_ROUTE,
} from "@t3tools/contracts/peerLink";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { argvSha256, computeOsvWaiverKey } from "@t3tools/guard-protocol/digests";
import { parseBundleSpec, type PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  createJob,
  jobDir,
  jobLogPath,
  jobReviewPath,
  updateJob,
} from "@t3tools/ship-queue/jobStore";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { bundleKeyOf } from "../devtools/GuardBrokerTypes.ts";
import { GuardGrantBroker } from "../devtools/GuardGrantBroker.ts";
import { GuardJobBindings } from "../devtools/GuardJobBindings.ts";
import { makeGuardThreadNotifier } from "../devtools/GuardThreadNotifier.ts";
import { startServerApprovalBridge } from "../devtools/ServerApprovalBridge.ts";
import { ServerApprovalActionError } from "../devtools/ServerApprovalGuardDecision.ts";
import { remoteGuardNativeRequestId } from "../devtools/ServerApprovalPresentation.ts";
import { SYSTEM_APPROVALS_THREAD_ID } from "../devtools/ServerApprovalThreadTarget.ts";
import {
  createShipQueueHoldCoordinator,
  makeShipQueueThreadHolds,
} from "../devtools/ShipQueueThreadHoldSync.ts";
import { ShipQueueBridge } from "../devtools/jobs/ShipQueueBridge.ts";
import type { JobSummary } from "../devtools/jobs/types.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerShipQueueReceiver from "./PeerShipQueueReceiver.ts";
import { createSpokeStateReader } from "./PeerShipQueueSpokeReceiver.ts";
import { fetchRemoteShipQueueLog } from "./PeerShipQueueSpokeClient.ts";
import {
  createSpokeNoticeRetryTracker,
  deliverSpokeJobNotices,
  SpokeNoticeLedger,
} from "./PeerShipQueueSpokeNotices.ts";
import { startPeerShipQueueSpokeSync } from "./PeerShipQueueSpokeSync.ts";
import * as ShipQueuePeerHttp from "./shipQueueHttp.ts";

const FIXED_NOW_ISO = "2026-12-27T12:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  NodeFS.chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

function mkSockPath(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join("/tmp", prefix));
  NodeFS.chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return NodePath.join(dir, "guard.sock");
}

function sendRawSocketLine(
  socketPath: string,
  payload: Record<string, unknown>,
): { readonly promise: Promise<Record<string, unknown>>; readonly socket: NodeNet.Socket } {
  const socket = NodeNet.createConnection(socketPath);
  const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
    let buf = "";
    socket.on("error", reject);
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        socket.end();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
  });
  return { promise, socket };
}

const instanceId = ProviderInstanceId.make("codex");
const fakeAdapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("unused"),
} as ProviderAdapter.ProviderAdapter["Service"];

const scratchProjectId = ProjectId.make("project:scratch");
const mockManagedFolders = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
  ensureScratchProject: Effect.succeed({ projectId: scratchProjectId }),
  isScratchProject: (id: ProjectId) => Effect.succeed(id === scratchProjectId),
  scratchRoot: Effect.succeed(undefined as never),
  resolveWorkspaceRoot: () => Effect.die("unused"),
  isManagedProjectRoot: () => Effect.succeed(false),
} as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);

const controllerDescriptor = descriptorOf("env-controller-1042", "Controller", {
  linkShipQueue: true,
});
const spokeADescriptor = descriptorOf("env-spoke-a-1042", "Spoke A", {
  linkShipQueue: true,
});
const spokeBDescriptor = descriptorOf("env-spoke-b-1042", "Spoke B", {
  linkShipQueue: true,
});

const serveShipQueueController = <E = never, R = never>(routes: Layer.Layer<never, E, R>) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(controllerDescriptor, Layer.empty, routes).pipe(Effect.provideContext(server)),
    ),
  );

describe("PeerLink spoke ship-queue lifecycle (#1042)", () => {
  it("persists remote job bindings across GuardJobBindings restarts and rejects mismatched origin", () => {
    const queueRoot = mkTempDir("t3-remote-bind-q-");
    const stateDir = mkTempDir("t3-remote-bind-s-");
    const worktree = NodePath.join(queueRoot, "wt");
    NodeFS.mkdirSync(worktree);
    const { id } = createJob(
      queueRoot,
      {
        repo: "example-org/example-repo",
        primary: worktree,
        worktree,
        branch: "feat/remote-bind",
        base_branch: "main",
        remote: "origin",
        title: "Remote bound job",
        head_sha: "a".repeat(40),
        thread_id: "thread:spoke-1",
        origin_environment_id: "env-spoke-a",
        origin_session_id: "sess-spoke-a",
      },
      "Closes #1042\n",
      { now: () => FIXED_NOW_ISO },
    );

    const bindings = new GuardJobBindings({ signingStateDir: stateDir });
    expect(
      bindings.bindRemote(
        queueRoot,
        {
          jobId: id,
          threadId: "thread:spoke-1",
          originEnvironmentId: "env-spoke-wrong",
          originSessionId: "sess-spoke-a",
          worktree,
          branch: "feat/remote-bind",
        },
        FIXED_NOW_MS,
      ).ok,
    ).toBe(false);
    expect(
      bindings.bindRemote(
        queueRoot,
        {
          jobId: id,
          threadId: "thread:spoke-1",
          originEnvironmentId: "env-spoke-a",
          originSessionId: "sess-spoke-wrong",
          worktree,
          branch: "feat/remote-bind",
        },
        FIXED_NOW_MS,
      ).ok,
    ).toBe(false);
    expect(
      bindings.bindRemote(
        queueRoot,
        {
          jobId: id,
          threadId: "thread:spoke-1",
          originEnvironmentId: "env-spoke-a",
          originSessionId: "sess-spoke-a",
          worktree,
          branch: "feat/remote-bind",
        },
        FIXED_NOW_MS,
      ),
    ).toEqual({ ok: true });

    const reloaded = new GuardJobBindings({ signingStateDir: stateDir });
    expect(reloaded.get(id, FIXED_NOW_MS)).toMatchObject({
      threadId: "thread:spoke-1",
      originEnvironmentId: "env-spoke-a",
      originSessionId: "sess-spoke-a",
      branch: "feat/remote-bind",
    });
  });

  it.live(
    "reconciles spoke thread holds, CHALLENGED/DONE notices across restarts, spoke-bound approval decisions with cross-spoke isolation, and live remote logs",
    () =>
      Effect.gen(function* () {
        const queueRoot = mkTempDir("t3-sq-spoke-q-");
        const controllerState = mkTempDir("t3-sq-spoke-cstate-");
        const spokeState = mkTempDir("t3-sq-spoke-sstate-");
        const worktree = NodePath.join(queueRoot, "wt");
        NodeFS.mkdirSync(worktree);

        const controllerSock = mkSockPath("t3-c-broker-");
        const controllerBroker = new GuardGrantBroker({
          socketPath: controllerSock,
          signingStateDir: controllerState,
          exceptionsPaths: [],
          resolvePeerThreadId: async () => ({ verified: true, threadId: "", peerPid: 4242 }),
          queueWorkerTrust: {
            queueRoot,
            isTrustedWorker: () => true,
            isTrustedSubmitter: () => true,
          },
        });
        yield* Effect.acquireRelease(
          Effect.promise(() => controllerBroker.start("linux")),
          () => Effect.promise(() => controllerBroker.close()),
        );

        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot,
          broker: controllerBroker,
        });
        const controller = yield* serveShipQueueController(
          ShipQueuePeerHttp.layer.pipe(
            Layer.provide(Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, receiver)),
          ),
        );
        yield* controller.settings.updateSettings({ plugins: { shipQueue: { enabled: true } } });

        const layerDatabase = SqlitePersistence.layerMemory;
        const spokeALayer = Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
          mockManagedFolders,
          ProviderReplayHarness.layerWithRegistry(
            { name: "spoke-a-ship-queue" },
            ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
            { databaseLayer: layerDatabase, runEffectWorker: true },
          ),
          layerLinkingEnvironment(spokeADescriptor),
          FetchHttpClient.layer,
        );
        const spokeACtx = yield* Layer.build(spokeALayer);
        const spokeBCtx = yield* Layer.build(layerLinkingEnvironment(spokeBDescriptor));

        const spokeALinks = Context.get(spokeACtx, PeerLinks.PeerLinks);
        const spokeBLinks = Context.get(spokeBCtx, PeerLinks.PeerLinks);
        yield* linkTo(spokeALinks, controller, "full-access");
        yield* linkTo(spokeBLinks, controller, "full-access");

        const resolvedSpokeA = yield* spokeALinks.resolve(controllerDescriptor.environmentId);
        const resolvedSpokeB = yield* spokeBLinks.resolve(controllerDescriptor.environmentId);
        const spokeASession = yield* controller.auth.authenticateMcpClient({
          headers: { authorization: `Bearer ${resolvedSpokeA.token}` },
        } as never);

        const spokeASettings = Context.get(spokeACtx, ServerSettings.ServerSettingsService);
        yield* spokeASettings.updateSettings({
          plugins: {
            hostGuards: { enabled: true },
            shipQueue: { enabled: true, controllerPeerId: controllerDescriptor.environmentId },
          },
        });

        const spokeAThreads = Context.get(spokeACtx, ThreadManagement.ThreadManagementService);
        const spokeAProjections = Context.get(spokeACtx, ProjectionStore.ProjectionStoreV2);
        const spokeAEnv = Context.get(spokeACtx, ServerEnvironment.ServerEnvironment);
        const httpClient = Context.get(spokeACtx, HttpClient.HttpClient);

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const threadId = ThreadId.make("thread:spoke-a-ship-1042");
        yield* spokeAThreads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-spoke-thread"),
          threadId,
          projectId: scratchProjectId,
          title: "MacBook Ship Thread",
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/mac-ship",
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const created = createJob(
          queueRoot,
          {
            repo: "example-org/example-repo",
            primary: worktree,
            worktree,
            branch: "feat/mac-ship",
            base_branch: "main",
            remote: "origin",
            title: "Ship from MacBook",
            head_sha: "b".repeat(40),
            thread_id: threadId,
            origin_environment_id: spokeADescriptor.environmentId,
            origin_session_id: spokeASession.sessionId,
          },
          "Closes #1042\n",
          { now: () => nowIso },
        );
        expect(
          controllerBroker.bindRemoteJob({
            jobId: created.id,
            threadId,
            originEnvironmentId: spokeADescriptor.environmentId,
            originSessionId: spokeASession.sessionId,
            worktree,
            branch: "feat/mac-ship",
          }),
        ).toEqual({ ok: true });

        // Controller-local pending request (no originSessionId) must never leak to spokes.
        const localCmd = ["git", "push", "--force"];
        let localApprovalReq!: ReturnType<typeof sendRawSocketLine>;
        const localPendingAdded = new Promise<PendingGuardRequest>((resolve, reject) => {
          const unsub = controllerBroker.subscribe((ev) => {
            if (ev.type === "pending_added" && ev.request.guard === "git") {
              unsub();
              resolve(ev.request);
            }
          });
          localApprovalReq = sendRawSocketLine(controllerSock, {
            v: 2,
            op: "request",
            guard: "git",
            command: localCmd,
            argv_sha256: argvSha256(localCmd),
            cwd: worktree,
            reason: "controller local only",
            timeout_ms: 30_000,
          });
          void localApprovalReq.promise.catch((err) => {
            unsub();
            reject(err);
          });
        });
        yield* Effect.promise(() => localPendingAdded);
        expect(controllerBroker.listPending().some((r) => r.guard === "git")).toBe(true);

        // Trigger a real protected-diff guard request on controllerBroker for Spoke A's remote-bound job.
        const rawBundle = {
          repo: "example-org/example-repo",
          branch: "feat/mac-ship",
          protected_diff_sha256: "d".repeat(64),
          summary: "Protected host-guards diff",
          gates: ["host-guards"],
          files: ["packages/host-guards/src/gitGuard.ts"],
        };
        const parsedBundle = parseBundleSpec(rawBundle, "ship-queue");
        expect(parsedBundle.ok).toBe(true);
        const actionDigest = bundleKeyOf(
          "ship-queue",
          parsedBundle.ok ? parsedBundle.bundle! : (undefined as never),
        );
        updateJob(queueRoot, created.id, {
          state: "waiting",
          waiting_for: "action",
          action_digest: actionDigest,
        });

        const sqCmd = ["ship-queue", "submit", worktree, "feat/mac-ship"];
        let workerReq!: ReturnType<typeof sendRawSocketLine>;
        const pendingAdded = new Promise<PendingGuardRequest>((resolve, reject) => {
          const unsub = controllerBroker.subscribe((ev) => {
            if (
              ev.type === "pending_added" &&
              ev.request.guard === "ship-queue" &&
              ev.request.jobId === created.id
            ) {
              unsub();
              resolve(ev.request);
            }
          });
          workerReq = sendRawSocketLine(controllerSock, {
            v: 2,
            op: "request",
            guard: "ship-queue",
            job_id: created.id,
            command: sqCmd,
            argv_sha256: argvSha256(sqCmd),
            cwd: worktree,
            reason: "Approve protected host-guards diff",
            timeout_ms: 30_000,
            bundle: rawBundle,
          });
          void workerReq.promise.then(
            (reply) => {
              if (reply.ok !== true) {
                unsub();
                reject(new Error(`worker request rejected: ${JSON.stringify(reply)}`));
              }
            },
            (err) => {
              unsub();
              reject(err);
            },
          );
        });
        const pendingForSpokeA = yield* Effect.promise(() => pendingAdded);
        expect(pendingForSpokeA.threadId).toBe(threadId);

        // Cross-spoke isolation: Spoke B must see zero jobs/approvals and get HTTP 403 when deciding Spoke A's approval.
        const spokeBStateResp = yield* Effect.scoped(
          httpClient.execute(
            HttpClientRequest.post(
              `${resolvedSpokeB.url}${PEER_LINK_SHIP_QUEUE_SPOKE_STATE_ROUTE}`,
            ).pipe(
              HttpClientRequest.bearerToken(resolvedSpokeB.token),
              HttpClientRequest.setHeader("content-type", "application/json"),
              HttpClientRequest.setBody(HttpBody.jsonUnsafe({})),
            ),
          ),
        );
        const spokeBState = (yield* spokeBStateResp.json) as {
          jobs: unknown[];
          pendingApprovals: unknown[];
        };
        expect(spokeBState.jobs).toEqual([]);
        expect(spokeBState.pendingApprovals).toEqual([]);

        const spokeBDecideResp = yield* Effect.scoped(
          httpClient.execute(
            HttpClientRequest.post(
              `${resolvedSpokeB.url}${PEER_LINK_SHIP_QUEUE_APPROVAL_DECIDE_ROUTE}`,
            ).pipe(
              HttpClientRequest.bearerToken(resolvedSpokeB.token),
              HttpClientRequest.setHeader("content-type", "application/json"),
              HttpClientRequest.setBody(
                HttpBody.jsonUnsafe({
                  requestId: pendingForSpokeA.requestId,
                  decision: "approve",
                }),
              ),
            ),
          ),
        );
        expect(spokeBDecideResp.status).toBe(403);

        // Start Spoke A's PeerShipQueueSpokeSync + ServerApprovalBridge (deterministic reconcileNow, no poll loop).
        const spokeBroker = new GuardGrantBroker({
          socketPath: mkSockPath("t3-s-broker-"),
          exceptionsPaths: [],
        });
        const spokeSync = (yield* startPeerShipQueueSpokeSync({
          stateDirOverride: spokeState,
          startLoop: false,
        }).pipe(Effect.provideContext(spokeACtx)))!;
        expect(spokeSync).toBeDefined();
        yield* startServerApprovalBridge({
          broker: spokeBroker,
          shipQueueRootOverride: mkTempDir("t3-spoke-empty-q-"),
          remoteGuardResponder: spokeSync.respondToRemoteApproval,
        }).pipe(Effect.provideContext(spokeACtx));

        // 1. Reconcile opens the sidebar thread hold AND the native remote-guard approval card directly in Spoke A's thread.
        yield* spokeSync.reconcileNow;
        const threadAfterOpen = yield* spokeAProjections.findThread(threadId);
        expect(threadAfterOpen?.shipQueueJobs).toEqual([
          { jobId: created.id, title: "Ship from MacBook" },
        ]);
        const shellAfterOpen = yield* spokeAThreads.getThreadShell(threadId);
        const expectedNativeReqId = remoteGuardNativeRequestId(pendingForSpokeA.requestId, 0);
        expect(shellAfterOpen?.pendingRuntimeRequest?.id).toBe(expectedNativeReqId);
        expect(shellAfterOpen?.pendingRuntimeRequest?.userOnly).toBe(true);
        const snapRequests = (yield* spokeAProjections.getThreadProjection(threadId))
          .runtimeRequests;
        expect(snapRequests.map((r) => r.id)).toEqual([expectedNativeReqId]);

        // 2. Owner approves on Spoke A via native runtime-request.respond -> routes over PeerLink -> resolves on controller broker -> wakes worker socket!
        yield* spokeAThreads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("cmd:respond-spoke-approval-1"),
          threadId,
          requestId: expectedNativeReqId,
          decision: "accept",
          approvedVia: "t3-spoke-ui",
        });
        const workerReply = yield* Effect.promise(() => workerReq.promise);
        expect(workerReply.ok).toBe(true);
        expect(String(workerReply.approved_via)).toMatch(/^t3-peer-approval:/);
        expect(String(workerReply.approved_via)).not.toBe("t3-spoke-ui");
        expect(
          controllerBroker.listPending().some((r) => r.requestId === pendingForSpokeA.requestId),
        ).toBe(false);

        // 2b. External resolution on controller closes the spoke's native card on next reconcile.
        const osvAdvisories = ["GHSA-test-0001-0002-0003"];
        updateJob(queueRoot, created.id, {
          action_digest: computeOsvWaiverKey(osvAdvisories),
        });
        let workerReq2!: ReturnType<typeof sendRawSocketLine>;
        const pendingAdded2 = new Promise<PendingGuardRequest>((resolve, reject) => {
          const unsub = controllerBroker.subscribe((ev) => {
            if (
              ev.type === "pending_added" &&
              ev.request.guard === "ship-queue" &&
              ev.request.jobId === created.id
            ) {
              unsub();
              resolve(ev.request);
            }
          });
          workerReq2 = sendRawSocketLine(controllerSock, {
            v: 2,
            op: "request",
            guard: "ship-queue",
            job_id: created.id,
            command: sqCmd,
            argv_sha256: argvSha256(sqCmd),
            cwd: worktree,
            reason: "Waive test OSV advisory",
            timeout_ms: 30_000,
            osv_advisories: osvAdvisories,
          });
          void workerReq2.promise.then(
            (reply) => {
              unsub();
              reject(
                new Error(`workerReq2 resolved before pending_added: ${JSON.stringify(reply)}`),
              );
            },
            (err) => {
              unsub();
              reject(err);
            },
          );
        });
        const pending2 = yield* Effect.promise(() => pendingAdded2);
        yield* spokeSync.reconcileNow;
        expect((yield* spokeAThreads.getThreadShell(threadId))?.pendingRuntimeRequest?.id).toBe(
          remoteGuardNativeRequestId(pending2.requestId, 0),
        );
        controllerBroker.dismissPending(pending2.requestId, "resolved-externally");
        yield* Effect.promise(() => workerReq2.promise);
        yield* spokeSync.reconcileNow;
        expect(
          (yield* spokeAThreads.getThreadShell(threadId))?.pendingRuntimeRequest ?? null,
        ).toBeNull();

        // 3. Job moves to CHALLENGED with a review file -> Spoke A delivers ONE notice (idempotent across restart).
        NodeFS.writeFileSync(
          jobReviewPath(queueRoot, created.id),
          "Playbook review finding: check retry bound.\n",
        );
        updateJob(queueRoot, created.id, {
          state: "waiting",
          waiting_for: "challenge",
          waiting_since: FIXED_NOW_ISO,
          challenged_tip: "b".repeat(40),
        });
        yield* spokeSync.reconcileNow;
        yield* spokeSync.reconcileNow;

        const spokeSyncRestarted = (yield* startPeerShipQueueSpokeSync({
          stateDirOverride: spokeState,
          startLoop: false,
        }).pipe(Effect.provideContext(spokeACtx)))!;
        yield* spokeSyncRestarted.reconcileNow;

        const messagesAfterChallenge = (yield* spokeAProjections.getThreadProjection(threadId))
          .messages;
        const challengeMsgs = messagesAfterChallenge.filter(
          (m) => m.text.includes(`job ${created.id}`) && m.text.includes("CHALLENGED"),
        );
        expect(challengeMsgs).toHaveLength(1);
        expect(challengeMsgs[0]?.text).toContain("Playbook review finding: check retry bound.");

        // 3b. Remote live log modal while running includes redacted main log + live CI output.
        NodeFS.writeFileSync(
          jobLogPath(queueRoot, created.id),
          "QUEUED job=1\nSTEP name=ci token=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(jobDir(queueRoot, created.id), "ci-live.log"),
          "running live check step\n",
        );
        const liveRemoteLog = yield* fetchRemoteShipQueueLog({
          jobId: created.id,
          includeLive: true,
          links: spokeALinks,
          settings: spokeASettings,
          environment: spokeAEnv,
          httpClient,
        });
        const shipBridge = new ShipQueueBridge(() => {}, {
          remoteDetail: {
            isRemoteConfigured: async () => true,
            fetchDetail: async () => liveRemoteLog,
          },
        });
        const runningSummary = {
          id: `ship:${created.id}`,
          revision: 1,
          state: "running",
        } as unknown as JobSummary;
        const liveDetail = yield* Effect.promise(() => shipBridge.getDetailAsync(runningSummary));
        expect(liveDetail.logState).toBe("attached");
        expect(liveDetail.logTail.join("\n")).toContain("QUEUED job=1");
        expect(liveDetail.logTail.join("\n")).toContain("--- live CI output ---");
        expect(liveDetail.logTail.join("\n")).toContain("running live check step");
        expect(liveDetail.logTail.join("\n")).not.toContain(
          "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        );

        // 4. Job finishes -> Spoke A clears sidebar hold and delivers ONE DONE notice (idempotent across restart).
        updateJob(queueRoot, created.id, {
          state: "done",
          waiting_for: undefined,
          pr: 1099,
        });
        yield* spokeSyncRestarted.reconcileNow;
        yield* spokeSyncRestarted.reconcileNow;

        const threadAfterDone = yield* spokeAProjections.findThread(threadId);
        expect(threadAfterDone?.shipQueueJobs ?? []).toEqual([]);
        const messagesAfterDone = (yield* spokeAProjections.getThreadProjection(threadId)).messages;
        const doneMsgs = messagesAfterDone.filter(
          (m) => m.text.includes(`job ${created.id}`) && m.text.includes("PR #1099 merged."),
        );
        expect(doneMsgs).toHaveLength(1);

        // 5. Restart orphan recovery: pre-existing stale sidebar hold and stale remote-guard approval card are swept on startup.
        yield* spokeAThreads.dispatch({
          type: "thread.ship-queue-hold.set",
          commandId: CommandId.make("cmd:seed-orphan-hold"),
          threadId,
          jobs: [{ jobId: "999999", title: "Stale hold from before restart" }],
        });
        const orphanCardId = remoteGuardNativeRequestId("orphan-guard-req-999", 0);
        yield* spokeAThreads.dispatch({
          type: "server_approval.open",
          commandId: CommandId.make("cmd:seed-orphan-card"),
          threadId,
          requestId: orphanCardId,
          requestKind: "command",
          appName: "Ship Queue",
          prompt: "Stale approval from before restart",
          options: [{ decision: "decline", label: "Deny" }],
        });
        expect((yield* spokeAProjections.findThread(threadId))?.shipQueueJobs).toHaveLength(1);
        expect((yield* spokeAThreads.getThreadShell(threadId))?.pendingRuntimeRequest?.id).toBe(
          orphanCardId,
        );

        const spokeSyncAfterCrash = (yield* startPeerShipQueueSpokeSync({
          stateDirOverride: spokeState,
          startLoop: false,
        }).pipe(Effect.provideContext(spokeACtx)))!;
        yield* spokeSyncAfterCrash.reconcileNow;
        expect((yield* spokeAProjections.findThread(threadId))?.shipQueueJobs ?? []).toEqual([]);
        expect(
          (yield* spokeAThreads.getThreadShell(threadId))?.pendingRuntimeRequest ?? null,
        ).toBeNull();

        // 6. Ended remote job log omits ci-live.log while keeping redacted main log.
        const endedRemoteLog = yield* fetchRemoteShipQueueLog({
          jobId: created.id,
          includeLive: true,
          links: spokeALinks,
          settings: spokeASettings,
          environment: spokeAEnv,
          httpClient,
        });
        expect(endedRemoteLog.mode).toBe("remote");
        if (endedRemoteLog.mode === "remote") {
          expect(endedRemoteLog.logState).toBe("attached");
          expect(endedRemoteLog.logTail.join("\n")).toContain("QUEUED job=1");
          expect(endedRemoteLog.logTail.join("\n")).not.toContain("--- live CI output ---");
          expect(endedRemoteLog.logTail.join("\n")).not.toContain(
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
          );
        }

        controllerBroker.dismissPending(
          controllerBroker.listPending().find((r) => r.guard === "git")?.requestId ?? "",
        );
        yield* Effect.promise(() => localApprovalReq.promise);
        yield* Effect.promise(() => spokeBroker.close());
      }),
  );

  it.live(
    "keeps controller ServerApprovalBridge and GuardThreadNotifier silent for remote-bound jobs even on colliding threadId",
    () =>
      Effect.gen(function* () {
        const queueRoot = mkTempDir("t3-sq-ctrl-iso-q-");
        const controllerState = mkTempDir("t3-sq-ctrl-iso-s-");
        const worktree = NodePath.join(queueRoot, "wt");
        NodeFS.mkdirSync(worktree);

        const layerDatabase = SqlitePersistence.layerMemory;
        const controllerAppLayer = Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
          mockManagedFolders,
          ProviderReplayHarness.layerWithRegistry(
            { name: "controller-isolation" },
            ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
            { databaseLayer: layerDatabase, runEffectWorker: true },
          ),
        );
        const ctrlCtx = yield* Layer.build(controllerAppLayer);
        const ctrlThreads = Context.get(ctrlCtx, ThreadManagement.ThreadManagementService);
        const ctrlProjections = Context.get(ctrlCtx, ProjectionStore.ProjectionStoreV2);

        // Existing controller-local user thread with the SAME ID a spoke attempts to submit.
        const collidingThreadId = ThreadId.make("thread:controller-user-thread");
        yield* ctrlThreads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-ctrl-user-thread"),
          threadId: collidingThreadId,
          projectId: scratchProjectId,
          title: "Controller User Thread",
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        const notifyThread = yield* makeGuardThreadNotifier({
          shipQueueRootOverride: queueRoot,
        }).pipe(Effect.provideContext(ctrlCtx));
        const sock = mkSockPath("t3-c-iso-");
        const broker = new GuardGrantBroker({
          socketPath: sock,
          signingStateDir: controllerState,
          exceptionsPaths: [],
          notifyThread,
          resolvePeerThreadId: async () => ({ verified: true, threadId: "", peerPid: 4242 }),
          queueWorkerTrust: {
            queueRoot,
            isTrustedWorker: () => true,
            isTrustedSubmitter: () => true,
          },
        });
        yield* Effect.acquireRelease(
          Effect.promise(() => broker.start("linux")),
          () => Effect.promise(() => broker.close()),
        );
        const bridge = (yield* startServerApprovalBridge({
          broker,
          shipQueueRootOverride: queueRoot,
        }).pipe(Effect.provideContext(ctrlCtx)))!;

        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const created = createJob(
          queueRoot,
          {
            repo: "example-org/example-repo",
            primary: worktree,
            worktree,
            branch: "feat/remote-collision",
            base_branch: "main",
            remote: "origin",
            title: "Remote job with colliding thread id",
            head_sha: "c".repeat(40),
            thread_id: collidingThreadId,
            origin_environment_id: spokeADescriptor.environmentId,
            origin_session_id: "sess-remote-1",
          },
          "Closes #1042\n",
          { now: () => nowIso },
        );
        expect(
          broker.bindRemoteJob({
            jobId: created.id,
            threadId: collidingThreadId,
            originEnvironmentId: spokeADescriptor.environmentId,
            originSessionId: "sess-remote-1",
            worktree,
            branch: "feat/remote-collision",
          }),
        ).toEqual({ ok: true });

        const osvAdvisories = ["GHSA-ctrl-iso-0001"];
        updateJob(queueRoot, created.id, {
          state: "waiting",
          waiting_for: "action",
          action_digest: computeOsvWaiverKey(osvAdvisories),
        });
        const sqCmd = ["ship-queue", "submit", worktree, "feat/remote-collision"];
        let workerReq!: ReturnType<typeof sendRawSocketLine>;
        const pendingAdded = new Promise<PendingGuardRequest>((resolve, reject) => {
          const unsub = broker.subscribe((ev) => {
            if (ev.type === "pending_added" && ev.request.jobId === created.id) {
              unsub();
              resolve(ev.request);
            }
          });
          workerReq = sendRawSocketLine(sock, {
            v: 2,
            op: "request",
            wait: false,
            guard: "ship-queue",
            job_id: created.id,
            command: sqCmd,
            argv_sha256: argvSha256(sqCmd),
            cwd: worktree,
            reason: "Approve remote OSV waiver",
            timeout_ms: 30_000,
            osv_advisories: osvAdvisories,
          });
          void workerReq.promise.catch(reject);
        });
        const pending = yield* Effect.promise(() => pendingAdded);
        yield* Effect.promise(() => workerReq.promise);
        yield* bridge.reconcileNow;

        // Neither the colliding controller user thread nor System Approvals may receive a card.
        expect(
          (yield* ctrlThreads.getThreadShell(collidingThreadId))?.pendingRuntimeRequest ?? null,
        ).toBeNull();
        expect(yield* ctrlProjections.findThread(SYSTEM_APPROVALS_THREAD_ID)).toBeNull();

        // Resolving on the broker must NOT inject a GuardThreadNotifier message into the controller thread.
        broker.resolveRequest(pending.requestId, {
          decision: "deny",
          reason: "Denied remotely",
          approvedVia: "t3-peer-approval:Spoke A",
        });
        yield* bridge.reconcileNow;
        expect(
          (yield* ctrlProjections.getThreadProjection(collidingThreadId)).messages,
        ).toHaveLength(0);
      }),
  );

  it.live(
    "preserves active holds/cards across transient PeerLinks unreachability, honors in-flight triggerWake, reopens failed approval clicks, coordinates local+remote holds, bounds notice retries/memory, and never falls back to local disk on remote log failure",
    () =>
      Effect.gen(function* () {
        const controllerQueueRoot = mkTempDir("t3-sq-resil-cq-");
        const localQueueRoot = mkTempDir("t3-sq-resil-lq-");
        const controllerState = mkTempDir("t3-sq-resil-cs-");
        const spokeState = mkTempDir("t3-sq-resil-ss-");
        const worktree = NodePath.join(controllerQueueRoot, "wt");
        NodeFS.mkdirSync(worktree);

        const controllerSock = mkSockPath("t3-c-resil-");
        const controllerBroker = new GuardGrantBroker({
          socketPath: controllerSock,
          signingStateDir: controllerState,
          exceptionsPaths: [],
          resolvePeerThreadId: async () => ({ verified: true, threadId: "", peerPid: 4242 }),
          queueWorkerTrust: {
            queueRoot: controllerQueueRoot,
            isTrustedWorker: () => true,
            isTrustedSubmitter: () => true,
          },
        });
        yield* Effect.acquireRelease(
          Effect.promise(() => controllerBroker.start("linux")),
          () => Effect.promise(() => controllerBroker.close()),
        );
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: controllerQueueRoot,
          broker: controllerBroker,
        });
        const controller = yield* serveShipQueueController(
          ShipQueuePeerHttp.layer.pipe(
            Layer.provide(Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, receiver)),
          ),
        );
        yield* controller.settings.updateSettings({ plugins: { shipQueue: { enabled: true } } });

        const layerDatabase = SqlitePersistence.layerMemory;
        const baseSpokeCtx = yield* Layer.build(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
            mockManagedFolders,
            ProviderReplayHarness.layerWithRegistry(
              { name: "spoke-resilience" },
              ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
              { databaseLayer: layerDatabase, runEffectWorker: true },
            ),
            layerLinkingEnvironment(spokeADescriptor),
            FetchHttpClient.layer,
          ),
        );

        const realLinks = Context.get(baseSpokeCtx, PeerLinks.PeerLinks);
        yield* linkTo(realLinks, controller, "full-access");
        const resolved = yield* realLinks.resolve(controllerDescriptor.environmentId);
        const spokeASession = yield* controller.auth.authenticateMcpClient({
          headers: { authorization: `Bearer ${resolved.token}` },
        } as never);

        let simulateUnreachable = false;
        let resolveCalls = 0;
        const resolveWaiters: Array<(calls: number) => void> = [];
        const awaitResolveCalls = (target: number) => {
          if (resolveCalls >= target) return Effect.void;
          const gate = Deferred.makeUnsafe<void>();
          resolveWaiters.push((calls) => {
            if (calls >= target) Deferred.doneUnsafe(gate, Exit.void);
          });
          return Deferred.await(gate);
        };
        let onResolveStart: (() => void) | null = null;
        const wrappedLinks: PeerLinks.PeerLinks["Service"] = {
          ...realLinks,
          resolve: (envId) =>
            Effect.suspend(() => {
              resolveCalls += 1;
              for (const waiter of resolveWaiters) waiter(resolveCalls);
              const hook = onResolveStart;
              onResolveStart = null;
              if (hook) hook();
              if (simulateUnreachable) {
                return Effect.fail(
                  new PeerLinkError({
                    reason: "unreachable",
                    message: "Transient controller outage",
                  }),
                );
              }
              return realLinks.resolve(envId);
            }),
        };
        const spokeCtx = Context.add(baseSpokeCtx, PeerLinks.PeerLinks, wrappedLinks);
        const spokeSettings = Context.get(spokeCtx, ServerSettings.ServerSettingsService);
        yield* spokeSettings.updateSettings({
          plugins: {
            hostGuards: { enabled: true },
            shipQueue: { enabled: true, controllerPeerId: controllerDescriptor.environmentId },
          },
        });
        const spokeThreads = Context.get(spokeCtx, ThreadManagement.ThreadManagementService);
        const spokeProjections = Context.get(spokeCtx, ProjectionStore.ProjectionStoreV2);
        const spokeEventSink = Context.get(spokeCtx, EventSink.EventSinkV2);

        const threadId = ThreadId.make("thread:spoke-resil-1042");
        yield* spokeThreads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-resil-thread"),
          threadId,
          projectId: scratchProjectId,
          title: "Resilience Thread",
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feat/resil",
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        // Create BOTH a local open job and a remote open job on the same thread to test hold coordination.
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const localJob = createJob(
          localQueueRoot,
          {
            repo: "example-org/local-repo",
            primary: localQueueRoot,
            worktree: localQueueRoot,
            branch: "feat/local-hold",
            base_branch: "main",
            remote: "origin",
            title: "Local hold job",
            head_sha: "1".repeat(40),
            thread_id: threadId,
          },
          "Local body\n",
          { now: () => nowIso },
        );
        const remoteJob = createJob(
          controllerQueueRoot,
          {
            repo: "example-org/example-repo",
            primary: worktree,
            worktree,
            branch: "feat/resil",
            base_branch: "main",
            remote: "origin",
            title: "Remote hold job",
            head_sha: "2".repeat(40),
            thread_id: threadId,
            origin_environment_id: spokeADescriptor.environmentId,
            origin_session_id: spokeASession.sessionId,
          },
          "Closes #1042\n",
          { now: () => nowIso },
        );
        expect(
          controllerBroker.bindRemoteJob({
            jobId: remoteJob.id,
            threadId,
            originEnvironmentId: spokeADescriptor.environmentId,
            originSessionId: spokeASession.sessionId,
            worktree,
            branch: "feat/resil",
          }),
        ).toEqual({ ok: true });

        const osvAdvisories = ["GHSA-resil-0001"];
        updateJob(controllerQueueRoot, remoteJob.id, {
          state: "waiting",
          waiting_for: "action",
          action_digest: computeOsvWaiverKey(osvAdvisories),
        });
        const sqCmd = ["ship-queue", "submit", worktree, "feat/resil"];
        let workerReq!: ReturnType<typeof sendRawSocketLine>;
        const pendingAdded = new Promise<PendingGuardRequest>((resolve, reject) => {
          const unsub = controllerBroker.subscribe((ev) => {
            if (ev.type === "pending_added" && ev.request.jobId === remoteJob.id) {
              unsub();
              resolve(ev.request);
            }
          });
          workerReq = sendRawSocketLine(controllerSock, {
            v: 2,
            op: "request",
            guard: "ship-queue",
            job_id: remoteJob.id,
            command: sqCmd,
            argv_sha256: argvSha256(sqCmd),
            cwd: worktree,
            reason: "Approve resilience waiver",
            timeout_ms: 30_000,
            osv_advisories: osvAdvisories,
          });
          void workerReq.promise.catch(reject);
        });
        const pending = yield* Effect.promise(() => pendingAdded);

        const holdCoordinator = createShipQueueHoldCoordinator();
        const localHolds = makeShipQueueThreadHolds({
          queueRoot: localQueueRoot,
          threads: spokeThreads,
          findThread: spokeProjections.findThread,
          holdCoordinator,
        });
        const spokeBroker = new GuardGrantBroker({
          socketPath: mkSockPath("t3-s-resil-"),
          exceptionsPaths: [],
        });
        const spokeSync = (yield* startPeerShipQueueSpokeSync({
          stateDirOverride: spokeState,
          holdCoordinator,
          activePollMs: 40,
          idlePollMs: 10_000,
          startLoop: true,
        }).pipe(Effect.provideContext(spokeCtx)))!;
        yield* startServerApprovalBridge({
          broker: spokeBroker,
          shipQueueRootOverride: localQueueRoot,
          holdCoordinator,
          remoteGuardResponder: spokeSync.respondToRemoteApproval,
        }).pipe(Effect.provideContext(spokeCtx));

        yield* localHolds.reconcile();
        yield* spokeSync.reconcileNow;

        // Coexistence: BOTH local and remote holds are present without clobbering each other.
        const combinedHolds = (yield* spokeProjections.findThread(threadId))?.shipQueueJobs ?? [];
        expect(combinedHolds.map((h) => h.title).toSorted()).toEqual([
          "Local hold job",
          "Remote hold job",
        ]);
        const card0 = remoteGuardNativeRequestId(pending.requestId, 0);
        expect((yield* spokeThreads.getThreadShell(threadId))?.pendingRuntimeRequest?.id).toBe(
          card0,
        );

        // Transient PeerLinks unreachability must NOT wipe active holds/cards OR park the loop forever.
        simulateUnreachable = true;
        yield* spokeSync.reconcileNow;
        expect(((yield* spokeProjections.findThread(threadId))?.shipQueueJobs ?? []).length).toBe(
          2,
        );
        expect((yield* spokeThreads.getThreadShell(threadId))?.pendingRuntimeRequest?.id).toBe(
          card0,
        );

        // failAndReopen: clicking Approve during transient outage reopens a retry card (attempt 1) instead of stranding!
        const card1 = remoteGuardNativeRequestId(pending.requestId, 1);
        const waitCard1 = spokeEventSink
          .stream({ threadId, afterSequence: 0, eventType: "runtime-request.updated" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "runtime-request.updated" &&
                stored.event.payload.id === card1 &&
                stored.event.payload.status === "pending",
            ),
            Stream.runHead,
          );
        yield* spokeThreads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("cmd:click-during-outage"),
          threadId,
          requestId: card0,
          decision: "accept",
        });
        yield* waitCard1;
        expect((yield* spokeThreads.getThreadShell(threadId))?.pendingRuntimeRequest?.id).toBe(
          card1,
        );

        // Controller recovers: polling loop automatically keeps running and clicking retry card 1 resolves the worker!
        const callsBeforeRecover = resolveCalls;
        simulateUnreachable = false;
        yield* awaitResolveCalls(callsBeforeRecover + 1);
        expect(resolveCalls).toBeGreaterThan(callsBeforeRecover);

        yield* spokeThreads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("cmd:click-retry-card-1"),
          threadId,
          requestId: card1,
          decision: "accept",
        });
        const workerReply = yield* Effect.promise(() => workerReq.promise);
        expect(workerReply.ok).toBe(true);

        // Finish remote job: remote hold clears while local hold stays intact; then verify lost-wakeup fix!
        updateJob(controllerQueueRoot, remoteJob.id, { state: "done", waiting_for: undefined });
        yield* spokeSync.reconcileNow;
        expect(
          ((yield* spokeProjections.findThread(threadId))?.shipQueueJobs ?? []).map((h) => h.title),
        ).toEqual(["Local hold job"]);

        // Lost-wakeup test: triggerWake fired WHILE reconcileOnce is in flight triggers an immediate follow-up reconcile.
        const callsAtStart = resolveCalls;
        onResolveStart = () => spokeSync.triggerWake();
        spokeSync.triggerWake();
        yield* awaitResolveCalls(callsAtStart + 2);
        expect(resolveCalls).toBeGreaterThanOrEqual(callsAtStart + 2);

        // Notice ledger: in-memory trim caps at 512 entries & retry tracker caps at 3 attempts on permanent failure.
        const ledgerDir = mkTempDir("t3-sq-ledger-cap-");
        const ledger = new SpokeNoticeLedger(ledgerDir);
        for (let i = 0; i < 530; i += 1) {
          ledger.markEndSent(String(1000 + i), "done");
        }
        expect(ledger.getEndSentCount()).toBe(512);
        const failingTracker = createSpokeNoticeRetryTracker();
        let sendCalls = 0;
        const failingThreads = {
          getThreadShell: () =>
            Effect.succeed({
              id: threadId,
              projectId: scratchProjectId,
              deletedAt: null,
              archivedAt: null,
            }),
          sendToThread: () =>
            Effect.suspend(() => {
              sendCalls += 1;
              return Effect.fail(
                new ServerApprovalActionError({ message: "permanent send failure" }),
              );
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"];
        const failedJobSnap = {
          id: "7777",
          repo: "example-org/example-repo",
          branch: "feat/x",
          title: "Retry cap test",
          state: "done" as const,
          threadId,
        };
        for (let i = 0; i < 5; i += 1) {
          yield* deliverSpokeJobNotices({
            jobs: [failedJobSnap],
            ledger,
            threads: failingThreads,
            retryTracker: failingTracker,
          });
        }
        expect(sendCalls).toBe(3);
        expect(ledger.hasEndSent("7777")).toBe(true);

        // ShipQueueBridge.getDetailAsync must NEVER fall back to local disk when remote controller fetch fails.
        NodeFS.writeFileSync(jobLogPath(localQueueRoot, localJob.id), "LOCAL SECRET LOG\n");
        const bridge = new ShipQueueBridge(() => {}, {
          remoteDetail: {
            isRemoteConfigured: async () => true,
            fetchDetail: async () => ({
              mode: "remote",
              logState: "unreadable",
              logTail: [],
            }),
          },
        });
        const detail = yield* Effect.promise(() =>
          bridge.getDetailAsync({
            id: `ship:${localJob.id}`,
            revision: 1,
            state: "running",
          } as unknown as JobSummary),
        );
        expect(detail.logState).toBe("unreadable");
        expect(detail.logTail).toEqual([]);

        yield* Effect.promise(() => spokeBroker.close());
      }),
  );

  it.live(
    "retains ended jobs seen while open in createSpokeStateReader, advances ShipQueueBridge revisions on live remote refreshes, handles cold-start approval clicks without local hostGuards, and sweeps un-ledgered archived orphan cards",
    () =>
      Effect.gen(function* () {
        // 1. createSpokeStateReader: job seen open by Spoke B (or before Spoke A restart) is STILL reported once ended with trackedJobIds: [].
        const readerQueue = mkTempDir("t3-sq-reader-q-");
        const readerWt = NodePath.join(readerQueue, "wt");
        NodeFS.mkdirSync(readerWt);
        const reader = createSpokeStateReader(readerQueue);
        const openJob = createJob(
          readerQueue,
          {
            repo: "example-org/example-repo",
            primary: readerWt,
            worktree: readerWt,
            branch: "feat/reader-open",
            base_branch: "main",
            remote: "origin",
            title: "Seen open then ended",
            head_sha: "3".repeat(40),
            thread_id: "thread:reader-1",
            origin_environment_id: spokeADescriptor.environmentId,
            origin_session_id: "sess-a",
          },
          "Closes #1042\n",
          { now: () => FIXED_NOW_ISO },
        );
        // Spoke B polls first while Spoke A's job is open (advancing seenMaxId).
        expect(reader({ originSessionId: "sess-b", trackedJobIds: [] }).jobs).toEqual([]);
        // Spoke A's job ends before Spoke A polls (or while Spoke A restarted with empty trackedJobIds).
        updateJob(readerQueue, openJob.id, { state: "done", pr: 1105 });
        const afterEnd = reader({ originSessionId: "sess-a", trackedJobIds: [] });
        expect(afterEnd.jobs.map((j) => ({ id: j.id, state: j.state, pr: j.pr }))).toEqual([
          { id: openJob.id, state: "done", pr: 1105 },
        ]);

        // 2. ShipQueueBridge.refresh advances summary.revision on live remote ticks even when a colliding local log file exists.
        const collidingLocalQ = mkTempDir("t3-sq-collide-lq-");
        NodeFS.mkdirSync(NodePath.join(collidingLocalQ, "jobs", openJob.id), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(collidingLocalQ, "jobs", openJob.id, "log"),
          "STEP name=local-unrelated-stage\n",
        );
        const revisions: number[] = [];
        const liveStatusRecord = {
          queue_root: collidingLocalQ,
          open_count: 1,
          total_count: 1,
          jobs: [
            {
              id: openJob.id,
              repo: "example-org/example-repo",
              branch: "feat/reader-open",
              title: "Live remote CI job",
              state: "running",
              stage: "ci",
              submitted_at: FIXED_NOW_ISO,
              updated_at: FIXED_NOW_ISO,
            },
          ],
        };
        const liveBridge = new ShipQueueBridge(
          (update) => {
            const job = update.jobs.get(`ship:${openJob.id}`);
            if (job) revisions.push(job.revision);
          },
          {
            remoteDetail: {
              isRemoteConfigured: async () => true,
              fetchDetail: async () => ({
                mode: "remote",
                logState: "attached",
                logTail: ["remote line"],
              }),
            },
            readStatus: async () => ({ ok: true, exitCode: 0, data: liveStatusRecord, error: "" }),
          },
        );
        yield* Effect.promise(() => liveBridge.refresh(true, true));
        yield* Effect.promise(() => liveBridge.refresh(true, true));
        expect(revisions).toEqual([1, 2]);
        const snapSummary = liveBridge.getSnapshot().jobs.get(`ship:${openJob.id}`);
        expect((snapSummary?.shipJob as { stage?: string } | undefined)?.stage).toBe("ci");

        // 3. Cold-start pre-reconcile click (with local hostGuards DISABLED) resolves without "superseded",
        //    AND un-ledgered archived thread with an orphaned remote-guard card is swept on startup!
        const controllerQueueRoot = mkTempDir("t3-sq-cold-cq-");
        const controllerState = mkTempDir("t3-sq-cold-cs-");
        const spokeState = mkTempDir("t3-sq-cold-ss-");
        const worktree = NodePath.join(controllerQueueRoot, "wt");
        NodeFS.mkdirSync(worktree);

        const controllerSock = mkSockPath("t3-c-cold-");
        const controllerBroker = new GuardGrantBroker({
          socketPath: controllerSock,
          signingStateDir: controllerState,
          exceptionsPaths: [],
          resolvePeerThreadId: async () => ({ verified: true, threadId: "", peerPid: 4242 }),
          queueWorkerTrust: {
            queueRoot: controllerQueueRoot,
            isTrustedWorker: () => true,
            isTrustedSubmitter: () => true,
          },
        });
        yield* Effect.acquireRelease(
          Effect.promise(() => controllerBroker.start("linux")),
          () => Effect.promise(() => controllerBroker.close()),
        );
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: controllerQueueRoot,
          broker: controllerBroker,
        });
        const controller = yield* serveShipQueueController(
          ShipQueuePeerHttp.layer.pipe(
            Layer.provide(Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, receiver)),
          ),
        );
        yield* controller.settings.updateSettings({ plugins: { shipQueue: { enabled: true } } });

        const layerDatabase = SqlitePersistence.layerMemory;
        const spokeCtx = yield* Layer.build(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
            mockManagedFolders,
            ProviderReplayHarness.layerWithRegistry(
              { name: "spoke-cold-start" },
              ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
              { databaseLayer: layerDatabase, runEffectWorker: true },
            ),
            layerLinkingEnvironment(spokeADescriptor),
            FetchHttpClient.layer,
          ),
        );
        const spokeLinks = Context.get(spokeCtx, PeerLinks.PeerLinks);
        yield* linkTo(spokeLinks, controller, "full-access");
        const resolved = yield* spokeLinks.resolve(controllerDescriptor.environmentId);
        const spokeASession = yield* controller.auth.authenticateMcpClient({
          headers: { authorization: `Bearer ${resolved.token}` },
        } as never);
        const spokeSettings = Context.get(spokeCtx, ServerSettings.ServerSettingsService);
        // Explicitly disable spoke-local hostGuards while shipQueue forwarding is enabled!
        yield* spokeSettings.updateSettings({
          plugins: {
            hostGuards: { enabled: false },
            shipQueue: { enabled: true, controllerPeerId: controllerDescriptor.environmentId },
          },
        });
        const spokeThreads = Context.get(spokeCtx, ThreadManagement.ThreadManagementService);
        const spokeProjections = Context.get(spokeCtx, ProjectionStore.ProjectionStoreV2);

        const activeThreadId = ThreadId.make("thread:cold-start-active");
        const archivedThreadId = ThreadId.make("thread:cold-start-archived");
        for (const [id, title] of [
          [activeThreadId, "Cold Start Active"],
          [archivedThreadId, "Cold Start Archived"],
        ] as const) {
          yield* spokeThreads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd:create-${id}`),
            threadId: id,
            projectId: scratchProjectId,
            title,
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        }

        // Seed an un-ledgered orphaned remote-guard card on an ARCHIVED thread.
        const archivedOrphanId = remoteGuardNativeRequestId("archived-orphan-req", 0);
        yield* spokeThreads.dispatch({
          type: "server_approval.open",
          commandId: CommandId.make("cmd:open-archived-orphan"),
          threadId: archivedThreadId,
          requestId: archivedOrphanId,
          requestKind: "command",
          appName: "Ship Queue",
          prompt: "Orphaned card on archived thread",
          options: [{ decision: "decline", label: "Deny" }],
        });
        yield* spokeThreads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd:archive-orphan-thread"),
          threadId: archivedThreadId,
        });

        // Create a real pending guard request on the controller and pre-seed attempt 0 in SQLite (simulating spoke restart before first reconcile).
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const coldJob = createJob(
          controllerQueueRoot,
          {
            repo: "example-org/example-repo",
            primary: worktree,
            worktree,
            branch: "feat/cold-click",
            base_branch: "main",
            remote: "origin",
            title: "Cold start click job",
            head_sha: "4".repeat(40),
            thread_id: activeThreadId,
            origin_environment_id: spokeADescriptor.environmentId,
            origin_session_id: spokeASession.sessionId,
          },
          "Closes #1042\n",
          { now: () => nowIso },
        );
        expect(
          controllerBroker.bindRemoteJob({
            jobId: coldJob.id,
            threadId: activeThreadId,
            originEnvironmentId: spokeADescriptor.environmentId,
            originSessionId: spokeASession.sessionId,
            worktree,
            branch: "feat/cold-click",
          }),
        ).toEqual({ ok: true });
        const coldOsv = ["GHSA-cold-0001"];
        updateJob(controllerQueueRoot, coldJob.id, {
          state: "waiting",
          waiting_for: "action",
          action_digest: computeOsvWaiverKey(coldOsv),
        });
        const coldCmd = ["ship-queue", "submit", worktree, "feat/cold-click"];
        let coldWorkerReq!: ReturnType<typeof sendRawSocketLine>;
        const coldPendingAdded = new Promise<PendingGuardRequest>((resolve, reject) => {
          const unsub = controllerBroker.subscribe((ev) => {
            if (ev.type === "pending_added" && ev.request.jobId === coldJob.id) {
              unsub();
              resolve(ev.request);
            }
          });
          coldWorkerReq = sendRawSocketLine(controllerSock, {
            v: 2,
            op: "request",
            guard: "ship-queue",
            job_id: coldJob.id,
            command: coldCmd,
            argv_sha256: argvSha256(coldCmd),
            cwd: worktree,
            reason: "Cold start approval",
            timeout_ms: 30_000,
            osv_advisories: coldOsv,
          });
          void coldWorkerReq.promise.catch(reject);
        });
        const coldPending = yield* Effect.promise(() => coldPendingAdded);
        const persistedCard0 = remoteGuardNativeRequestId(coldPending.requestId, 0);
        yield* spokeThreads.dispatch({
          type: "server_approval.open",
          commandId: CommandId.make("cmd:preseed-cold-card0"),
          threadId: activeThreadId,
          requestId: persistedCard0,
          requestKind: "command",
          appName: "OSV waiver (ship-queue)",
          prompt: "Cold start approval",
          options: [
            { decision: "decline", label: "Deny" },
            { decision: "accept", label: "Waive advisories (30m)" },
          ],
        });

        // Start spokeSync (startLoop: false -> zero reconciles have run yet!) + ServerApprovalBridge.
        const spokeBroker = new GuardGrantBroker({
          socketPath: mkSockPath("t3-s-cold-"),
          exceptionsPaths: [],
        });
        const coldSpokeSync = (yield* startPeerShipQueueSpokeSync({
          stateDirOverride: spokeState,
          startLoop: false,
        }).pipe(Effect.provideContext(spokeCtx)))!;
        yield* startServerApprovalBridge({
          broker: spokeBroker,
          shipQueueRootOverride: mkTempDir("t3-s-cold-empty-q-"),
          remoteGuardResponder: coldSpokeSync.respondToRemoteApproval,
        }).pipe(Effect.provideContext(spokeCtx));

        // User clicks persisted attempt 0 BEFORE any reconcile has run (and with hostGuards disabled!).
        yield* spokeThreads.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make("cmd:cold-start-click-card0"),
          threadId: activeThreadId,
          requestId: persistedCard0,
          decision: "accept",
        });
        const coldReply = yield* Effect.promise(() => coldWorkerReq.promise);
        expect(coldReply.ok).toBe(true);
        // No spurious attempt 1 card was opened!
        expect(
          (yield* spokeThreads.getThreadShell(activeThreadId))?.pendingRuntimeRequest ?? null,
        ).toBeNull();

        // Now run first reconcile -> must sweep the un-ledgered orphaned card on the ARCHIVED thread!
        yield* coldSpokeSync.reconcileNow;
        const archivedReq = yield* spokeProjections.getRuntimeRequest(
          archivedThreadId,
          archivedOrphanId,
        );
        expect(archivedReq?.status).toBe("cancelled");

        yield* Effect.promise(() => spokeBroker.close());
      }),
  );
});
