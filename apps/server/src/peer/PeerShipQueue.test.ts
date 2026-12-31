// oxlint-disable effecttsgo/node-builtin-import -- End-to-end integration tests for PeerLink ship-queue forwarding over real HTTP servers and Unix sockets (no SSH).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE,
  PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE,
  PEER_LINK_SHIP_QUEUE_STATUS_ROUTE,
  PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE,
} from "@t3tools/contracts/peerLink";
import { defaultDeps, runShipQueueCli, watcherBlock } from "@t3tools/ship-queue/cli";
import {
  createJob,
  hasRemoteBranchTip,
  jobReviewPath,
  listJobIds,
  mark,
  readJob,
  readLog,
  recordRemoteBranchTip,
  repoKey,
  updateJob,
  writeRegistration,
} from "@t3tools/ship-queue/jobStore";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";

import { makeShipQueueJobEndNotices } from "../devtools/ShipQueueJobEndNotice.ts";
import { makeShipQueueThreadHolds } from "../devtools/ShipQueueThreadHoldSync.ts";
import * as TrustedProviderRegistry from "../devtools/TrustedProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import { defaultStartControllerWorker } from "./PeerShipQueueWorkerStart.ts";
import * as PeerShipQueueDeploy from "./PeerShipQueueDeploy.ts";
import * as PeerShipQueuePreflight from "./PeerShipQueuePreflight.ts";
import * as PeerShipQueueProxy from "./PeerShipQueueProxy.ts";
import * as PeerShipQueueReceiver from "./PeerShipQueueReceiver.ts";
import * as ShipQueuePeerHttp from "./shipQueueHttp.ts";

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
  return NodePath.join(dir, "sq.sock");
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function makeControllerAndSpokeGit() {
  const tmp = mkTempDir("t3-peer-sq-git-");
  const bare = NodePath.join(tmp, "origin.git");
  const controllerPrimary = NodePath.join(tmp, "controller-repo");
  const spokePrimary = NodePath.join(tmp, "spoke-repo");
  const spokeWorktree = NodePath.join(tmp, "spoke-wt");
  const controllerQueue = NodePath.join(tmp, "controller-queue");
  const spokeQueue = NodePath.join(tmp, "spoke-queue");
  NodeFS.mkdirSync(bare, { recursive: true });
  NodeFS.mkdirSync(controllerQueue, { recursive: true });
  NodeFS.mkdirSync(spokeQueue, { recursive: true });
  runGit(bare, ["init", "--bare", "-b", "main"]);
  runGit(tmp, ["clone", bare, controllerPrimary]);
  runGit(controllerPrimary, ["config", "ship-queue.repo", "owner/my_app"]);
  NodeFS.writeFileSync(NodePath.join(controllerPrimary, "README.md"), "base\n");
  runGit(controllerPrimary, ["add", "README.md"]);
  runGit(controllerPrimary, ["commit", "-m", "init"]);
  runGit(controllerPrimary, ["push", "-u", "origin", "main"]);
  writeRegistration(controllerQueue, "owner/my_app", {
    primary: controllerPrimary,
    remoteUrl: bare,
  });

  runGit(tmp, ["clone", bare, spokePrimary]);
  runGit(spokePrimary, ["config", "ship-queue.repo", "owner/my_app"]);
  runGit(spokePrimary, ["worktree", "add", "-b", "feat/peer-ship", spokeWorktree, "origin/main"]);
  NodeFS.writeFileSync(NodePath.join(spokeWorktree, "hello.ts"), "export const x = 1;\n");
  runGit(spokeWorktree, ["add", "hello.ts"]);
  runGit(spokeWorktree, ["commit", "-m", "feat: peer ship"]);
  const headSha = runGit(spokeWorktree, ["rev-parse", "HEAD"]);
  const bodyFile = NodePath.join(tmp, "body.md");
  NodeFS.writeFileSync(bodyFile, "Ships via PeerLink.\n\nCloses #1006\n");
  const reviewFile = NodePath.join(tmp, "review.md");
  NodeFS.writeFileSync(reviewFile, "Reviewed carefully.\n");
  return {
    tmp,
    bare,
    controllerPrimary,
    spokePrimary,
    spokeWorktree,
    controllerQueue,
    spokeQueue,
    headSha,
    bodyFile,
    reviewFile,
  };
}

async function runCli(
  argv: ReadonlyArray<string>,
  opts: Parameters<typeof runShipQueueCli>[1] = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await runShipQueueCli(argv, {
    ...opts,
    io: {
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
      env: {},
      cwd: process.cwd(),
      ...opts.io,
    },
  });
  return { code, stdout, stderr };
}

const controllerDescriptor = descriptorOf("env-controller", "Controller", {
  linkShipQueue: true,
});
const spokeDescriptor = descriptorOf("env-spoke", "Spoke", {
  linkShipQueue: true,
});

const serveShipQueuePeer = <E = never, R = never>(
  descriptor: typeof controllerDescriptor,
  routes: Layer.Layer<never, E, R> = Layer.empty,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(descriptor, Layer.empty, routes).pipe(Effect.provideContext(server)),
    ),
  );

describe("PeerLink ship-queue forwarding", () => {
  it.effect(
    "forwards submit, status, watch, cancel, resume, and deploy end-to-end with no SSH",
    () =>
      Effect.gen(function* () {
        const fx = makeControllerAndSpokeGit();
        const startedWorkers: string[] = [];
        const deployCalls: Array<{ primary: string; args: ReadonlyArray<string> }> = [];
        let resumeStartedResolve!: () => void;
        const resumeStarted = new Promise<void>((resolve) => {
          resumeStartedResolve = resolve;
        });
        let notifyWatch!: () => void;
        let watchTick = new Promise<void>((resolve) => {
          notifyWatch = resolve;
        });
        let liveWatchEntered!: () => void;
        let liveWatchAborted!: () => void;
        const watchAbortEntered = new Promise<void>((resolve) => {
          liveWatchEntered = resolve;
        });
        const watchAbortFired = new Promise<void>((resolve) => {
          liveWatchAborted = resolve;
        });
        const pulseWatch = () => {
          const prev = notifyWatch;
          watchTick = new Promise<void>((resolve) => {
            notifyWatch = resolve;
          });
          prev();
        };
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: fx.controllerQueue,
          makeDeps: (root) => ({
            ...defaultDeps(root),
            clock: { now: () => "2026-12-24T12:00:00.000Z" },
          }),
          startWorker: (_root, jobId) => {
            if (jobId) startedWorkers.push(jobId);
            if (jobId && readJob(fx.controllerQueue, jobId)?.branch === "feat/challenged") {
              resumeStartedResolve();
            }
            return "worker=mock";
          },
          runDeploy: async ({ primary, args, write }) => {
            deployCalls.push({ primary, args });
            write({ type: "stdout", text: "deploying on controller\n" });
            write({ type: "stdout", text: JSON.stringify({ ok: true, exitCode: 0 }) + "\n" });
            return 0;
          },
          waitForChange: (_root, id, signal) => () =>
            new Promise<void>((resolve) => {
              const isAbortJob = readJob(fx.controllerQueue, id)?.branch === "feat/watch-abort";
              if (isAbortJob) liveWatchEntered();
              if (signal?.aborted) {
                if (isAbortJob) liveWatchAborted();
                resolve();
                return;
              }
              const onAbort = () => {
                if (isAbortJob) liveWatchAborted();
                resolve();
              };
              signal?.addEventListener("abort", onAbort, { once: true });
              void watchTick.then(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
              });
            }),
        });

        const controller = yield* serveShipQueuePeer(
          controllerDescriptor,
          ShipQueuePeerHttp.layer.pipe(
            Layer.provide(Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, receiver)),
          ),
        );

        const socketPath = mkSockPath("t3sq-");
        const linkingCtx = yield* Layer.build(
          PeerShipQueueProxy.makeProxyLayer({
            socketPath,
            resolvePeerThreadId: async () => ({
              verified: true,
              threadId: "11111111-1111-4111-8111-111111111111",
              peerPid: process.pid,
            }),
          }).pipe(
            Layer.provideMerge(layerLinkingEnvironment(spokeDescriptor)),
            Layer.provide(FetchHttpClient.layer),
          ),
        );
        const links = Context.get(linkingCtx, PeerLinks.PeerLinks);
        const settings = Context.get(linkingCtx, ServerSettings.ServerSettingsService);
        yield* linkTo(links, controller, "full-access");
        yield* settings.updateSettings({
          plugins: {
            shipQueue: { controllerPeerId: controllerDescriptor.environmentId },
          },
        });

        // 1. SUBMIT (transfers git bundle, creates controller worktree, verifies thread from socket peer)
        const submitRes = yield* Effect.promise(() =>
          runCli(
            [
              "submit",
              "--skip-preflight",
              "--review",
              fx.reviewFile,
              fx.spokeWorktree,
              "feat/peer-ship",
              "Ship over PeerLink",
              fx.bodyFile,
            ],
            {
              deps: { root: fx.spokeQueue },
              forwardSocketPath: socketPath,
              identifyThread: async () => "spoofed-cli-thread",
            },
          ),
        );
        expect(submitRes.code, `stderr=${submitRes.stderr} stdout=${submitRes.stdout}`).toBe(0);
        expect(submitRes.stdout).toContain("worker=mock");
        expect(submitRes.stdout).toContain("remote controller");
        expect(submitRes.stdout).not.toContain("T3 tells your thread");
        expect(submitRes.stderr).toContain("reason=unbound");
        const jobMatch = /job=(\d+)/.exec(submitRes.stdout);
        expect(jobMatch?.[1]).toBeTruthy();
        const jobId = jobMatch![1]!;
        const stored = readJob(fx.controllerQueue, jobId)!;
        expect(stored.repo).toBe("owner/my_app");
        expect(stored.branch).toBe("feat/peer-ship");
        expect(stored.head_sha).toBe(fx.headSha);
        expect(stored.thread_id).toBe("11111111-1111-4111-8111-111111111111");
        expect(stored.origin_environment_id).toBe(spokeDescriptor.environmentId);
        expect(stored.adversarial_review).toBe("file");
        expect(stored.worktree.startsWith(NodePath.join(fx.controllerQueue, "repos"))).toBe(true);
        expect(startedWorkers).toContain(jobId);

        // 2. Duplicate open branch submit is rejected cleanly.
        const dupRes = yield* Effect.promise(() =>
          runCli(
            [
              "submit",
              "--skip-preflight",
              "--review",
              fx.reviewFile,
              fx.spokeWorktree,
              "feat/peer-ship",
              "Duplicate submit",
              fx.bodyFile,
            ],
            {
              deps: { root: fx.spokeQueue },
              forwardSocketPath: socketPath,
            },
          ),
        );
        expect(dupRes.code).toBe(1);
        expect(dupRes.stderr).toContain("already queued or running");

        // 3. STATUS
        const statusRes = yield* Effect.promise(() =>
          runCli(["status", "--json", jobId], {
            deps: { root: fx.spokeQueue },
            forwardSocketPath: socketPath,
          }),
        );
        expect(statusRes.code).toBe(0);
        const parsedStatus = JSON.parse(statusRes.stdout) as {
          jobs: Array<{ id: string; repo: string }>;
        };
        expect(parsedStatus.jobs.map((j) => j.id)).toEqual([jobId]);

        // 4. WATCH (streams DONE marker and exits 0)
        mark(fx.controllerQueue, jobId, `DONE job=${jobId} pr=77 at=2026-12-24T12:00:01.000Z`);
        const watchRes = yield* Effect.promise(() =>
          runCli(["watch", jobId], {
            deps: { root: fx.spokeQueue },
            forwardSocketPath: socketPath,
          }),
        );
        expect(watchRes.code).toBe(0);
        expect(watchRes.stdout).toContain(`DONE job=${jobId} pr=77`);

        // 4b. WATCH live disconnect aborts the controller watcher promptly without writing QUIET.
        const openJob = createJob(
          fx.controllerQueue,
          {
            repo: "owner/my_app",
            primary: fx.controllerPrimary,
            worktree: fx.controllerPrimary,
            branch: "feat/watch-abort",
            base_branch: "main",
            remote: "origin",
            title: "Watch abort test",
            head_sha: fx.headSha,
          },
          "Closes #4\n",
          { now: () => "2026-12-24T12:00:00.000Z" },
        );
        const watchFiber = yield* Effect.forkChild(
          Effect.promise((signal) =>
            runCli(["watch", openJob.id], {
              deps: { root: fx.spokeQueue },
              forwardSocketPath: socketPath,
              signal,
            }),
          ),
        );
        yield* Effect.promise(() => watchAbortEntered);
        yield* Fiber.interrupt(watchFiber);
        const abortedInTime = yield* Effect.promise(() => watchAbortFired).pipe(
          Effect.timeoutOption(Duration.seconds(2)),
        );
        expect(abortedInTime._tag).toBe("Some");
        expect(readLog(fx.controllerQueue, openJob.id)).not.toContain("QUIET");

        // 5. CANCEL a queued job on controller
        const cancelTarget = createJob(
          fx.controllerQueue,
          {
            repo: "owner/my_app",
            primary: fx.controllerPrimary,
            worktree: fx.controllerPrimary,
            branch: "feat/to-cancel",
            base_branch: "main",
            remote: "origin",
            title: "Cancel me",
            head_sha: fx.headSha,
          },
          "Closes #2\n",
          { now: () => "2026-12-24T12:00:00.000Z" },
        );
        const cancelRes = yield* Effect.promise(() =>
          runCli(["cancel", cancelTarget.id], {
            deps: { root: fx.spokeQueue },
            forwardSocketPath: socketPath,
          }),
        );
        expect(cancelRes.code).toBe(0);
        expect(readJob(fx.controllerQueue, cancelTarget.id)?.reason).toBe("cancelled");

        // 6. RESUME a CHALLENGED job on controller
        const challenged = createJob(
          fx.controllerQueue,
          {
            repo: "owner/my_app",
            primary: fx.controllerPrimary,
            worktree: fx.controllerPrimary,
            branch: "feat/challenged",
            base_branch: "main",
            remote: "origin",
            title: "Challenged job",
            head_sha: fx.headSha,
          },
          "Closes #3\n",
          { now: () => "2026-12-24T12:00:00.000Z" },
        );
        updateJob(fx.controllerQueue, challenged.id, {
          state: "waiting",
          waiting_for: "challenge",
          waiting_since: "2026-12-24T12:00:00.000Z",
        });
        NodeFS.writeFileSync(
          jobReviewPath(fx.controllerQueue, challenged.id),
          "PLAYBOOK REVIEW: CHALLENGED\n",
        );
        const resumePromise = runCli(["resume", challenged.id, "--reason", "accepted tradeoff"], {
          deps: { root: fx.spokeQueue },
          forwardSocketPath: socketPath,
        });
        yield* Effect.promise(async () => {
          await resumeStarted;
          mark(
            fx.controllerQueue,
            challenged.id,
            `DONE job=${challenged.id} pr=88 at=2026-12-24T12:00:02.000Z`,
          );
          pulseWatch();
        });
        const resumeRes = yield* Effect.promise(() => resumePromise);
        expect(resumeRes.code).toBe(0);
        expect(resumeRes.stdout).toContain("resume recorded");
        expect(resumeRes.stdout).toContain(`DONE job=${challenged.id} pr=88`);

        // 7. DEPLOY (resolves spoke local dir -> slug, handles underscore repo name on controller)
        const deployRes = yield* Effect.promise(() =>
          runCli(["deploy", fx.spokePrimary, "--env", "test", "--sha", fx.headSha, "--json"], {
            deps: { root: fx.spokeQueue },
            forwardSocketPath: socketPath,
          }),
        );
        expect(deployRes.code).toBe(0);
        expect(deployRes.stdout).toContain("deploying on controller");
        expect(deployCalls).toHaveLength(1);
        expect(deployCalls[0]?.primary).toBe(fx.controllerPrimary);
        expect(deployCalls[0]?.args).toContain("--env");
        expect(deployCalls[0]?.args).toContain("test");

        // 8. When controllerPeerId points at self, CLI executes locally (returns local).
        yield* settings.updateSettings({
          plugins: { shipQueue: { controllerPeerId: spokeDescriptor.environmentId } },
        });
        const localSelfRes = yield* Effect.promise(() =>
          runCli(["status", "--json"], {
            deps: { root: fx.spokeQueue },
            forwardSocketPath: socketPath,
          }),
        );
        expect(localSelfRes.code).toBe(0);
        expect((JSON.parse(localSelfRes.stdout) as { total_count: number }).total_count).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces full-access auth, rejects browser origins, checks linkShipQueue capability, and refuses disabled shipQueue",
    () =>
      Effect.gen(function* () {
        const controllerQueue = mkTempDir("t3-peer-sq-auth-");
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: controllerQueue,
        });
        const controller = yield* serveShipQueuePeer(
          controllerDescriptor,
          ShipQueuePeerHttp.layer.pipe(
            Layer.provide(Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, receiver)),
          ),
        );

        // Non-full-access link is rejected with 403.
        const autoSocket = mkSockPath("t3sqa-");
        const autoCtx = yield* Layer.build(
          PeerShipQueueProxy.makeProxyLayer({ socketPath: autoSocket }).pipe(
            Layer.provideMerge(layerLinkingEnvironment(spokeDescriptor)),
            Layer.provide(FetchHttpClient.layer),
          ),
        );
        const autoLinks = Context.get(autoCtx, PeerLinks.PeerLinks);
        const autoSettings = Context.get(autoCtx, ServerSettings.ServerSettingsService);
        yield* linkTo(autoLinks, controller, "auto");
        yield* autoSettings.updateSettings({
          plugins: { shipQueue: { controllerPeerId: controllerDescriptor.environmentId } },
        });
        const deniedRes = yield* Effect.promise(() =>
          runCli(["status", "--json"], { forwardSocketPath: autoSocket }),
        );
        expect(deniedRes.code).toBe(1);
        expect(deniedRes.stderr).toContain("full-access");

        // Direct HTTP checks: missing auth -> 401, browser Origin -> 403, path traversal deploy -> exit 1.
        const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
        const noAuth = yield* http.execute(
          HttpClientRequest.post(`${controller.url}${PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE}`).pipe(
            HttpClientRequest.setHeader("content-type", "application/json"),
            HttpClientRequest.setBody(
              HttpBody.text(JSON.stringify({ jobId: "1000" }), "application/json"),
            ),
          ),
        );
        expect(noAuth.status).toBe(401);

        const fullSocket = mkSockPath("t3sqf-");
        const fullCtx = yield* Layer.build(
          PeerShipQueueProxy.makeProxyLayer({ socketPath: fullSocket }).pipe(
            Layer.provideMerge(layerLinkingEnvironment(spokeDescriptor)),
            Layer.provide(FetchHttpClient.layer),
          ),
        );
        const fullLinks = Context.get(fullCtx, PeerLinks.PeerLinks);
        const fullSettings = Context.get(fullCtx, ServerSettings.ServerSettingsService);
        yield* linkTo(fullLinks, controller, "full-access");
        yield* fullSettings.updateSettings({
          plugins: { shipQueue: { controllerPeerId: controllerDescriptor.environmentId } },
        });
        const resolved = yield* fullLinks.resolve(controllerDescriptor.environmentId);

        const browserOrigin = yield* http.execute(
          HttpClientRequest.post(`${controller.url}${PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE}`).pipe(
            HttpClientRequest.bearerToken(resolved.token),
            HttpClientRequest.setHeader("content-type", "application/json"),
            HttpClientRequest.setHeader("origin", "https://evil.example"),
            HttpClientRequest.setBody(HttpBody.text("{}", "application/json")),
          ),
        );
        expect(browserOrigin.status).toBe(403);

        const traversal = yield* http.execute(
          HttpClientRequest.post(`${controller.url}${PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE}`).pipe(
            HttpClientRequest.bearerToken(resolved.token),
            HttpClientRequest.setHeader("content-type", "application/json"),
            HttpClientRequest.setBody(
              HttpBody.text(
                JSON.stringify({ where: "../../etc", json: false }),
                "application/json",
              ),
            ),
          ),
        );
        const travText = yield* traversal.text;
        expect(traversal.status, `body=${travText}`).toBe(200);
        expect(travText).toContain("invalid deploy repository identifier");
        expect(travText).toContain('"code":1');

        // Disabled shipQueue plugin on controller returns 503.
        yield* controller.settings.updateSettings({
          plugins: { hostGuards: { enabled: false }, shipQueue: { enabled: false } },
        });
        const disabledRes = yield* Effect.promise(() =>
          runCli(["status", "--json"], { forwardSocketPath: fullSocket }),
        );
        expect(disabledRes.code).toBe(1);
        expect(disabledRes.stderr).toContain("disabled");

        // Older controller without linkShipQueue capability is rejected cleanly.
        const oldPeer = yield* serveShipQueuePeer(
          descriptorOf("env-old", "OldController", { linkShipQueue: false }),
        );
        yield* linkTo(fullLinks, oldPeer, "full-access");
        yield* fullSettings.updateSettings({
          plugins: { shipQueue: { controllerPeerId: EnvironmentId.make("env-old") } },
        });
        const oldRes = yield* Effect.promise(() =>
          runCli(["status", "--json"], { forwardSocketPath: fullSocket }),
        );
        expect(oldRes.code).toBe(1);
        expect(oldRes.stderr).toContain("does not support ship-queue forwarding");

        // Unlinked controllerPeerId fails cleanly.
        yield* fullSettings.updateSettings({
          plugins: { shipQueue: { controllerPeerId: EnvironmentId.make("env-missing") } },
        });
        const missingRes = yield* Effect.promise(() =>
          runCli(["status", "--json"], { forwardSocketPath: fullSocket }),
        );
        expect(missingRes.code).toBe(1);
        expect(missingRes.stderr).toContain("not linked");
      }).pipe(Effect.scoped),
  );

  it.live(
    "survives proxy bind failure, enforces non-streaming timeouts, blocks mutual controllers, and forces remote origin on missing senderEnvironmentId",
    () =>
      Effect.gen(function* () {
        const fx = makeControllerAndSpokeGit();
        let markHangEntered!: () => void;
        let releaseHang!: () => void;
        const hangEntered = new Promise<void>((resolve) => {
          markHangEntered = resolve;
        });
        const hangGate = new Promise<void>((resolve) => {
          releaseHang = resolve;
        });
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: fx.controllerQueue,
          makeDeps: (root) => ({
            ...defaultDeps(root),
            clock: { now: () => "2026-12-24T12:00:00.000Z" },
          }),
          startWorker: () => "worker=mock",
        });
        const slowReceiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"] = {
          ...receiver,
          status: async () => {
            markHangEntered();
            await hangGate;
            return {
              httpStatus: 200,
              exitCode: 0,
              stdout: '{"jobs":[]}\n',
              stderr: "",
            };
          },
        };
        const controller = yield* serveShipQueuePeer(
          controllerDescriptor,
          ShipQueuePeerHttp.layer.pipe(
            Layer.provide(Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, slowReceiver)),
          ),
        );

        const socketPath = mkSockPath("t3sqb-");
        const statePath = NodePath.join(NodePath.dirname(socketPath), "t3-sq-ctrl.json");
        const primaryCtx = yield* Layer.build(
          PeerShipQueueProxy.makeProxyLayer({
            socketPath,
            statePath,
            shortTimeoutMs: 150,
            submitTimeoutMs: 150,
            resolvePeerThreadId: async () => ({
              verified: true,
              threadId: "11111111-1111-4111-8111-111111111111",
              peerPid: process.pid,
            }),
          }).pipe(
            Layer.provideMerge(layerLinkingEnvironment(spokeDescriptor)),
            Layer.provide(FetchHttpClient.layer),
          ),
        );
        expect(Context.get(primaryCtx, PeerShipQueueProxy.PeerShipQueueProxy).socketPath).toBe(
          socketPath,
        );
        expect(JSON.parse(NodeFS.readFileSync(statePath, "utf8"))).toEqual({
          v: 1,
          controllerPeerId: null,
          selfEnvironmentId: spokeDescriptor.environmentId,
        });
        expect(NodeFS.statSync(statePath).mode & 0o077).toBe(0);

        // Second proxy on the same live socket must degrade cleanly instead of stopping the server.
        const secondCtx = yield* Layer.build(
          PeerShipQueueProxy.makeProxyLayer({ socketPath }).pipe(
            Layer.provideMerge(layerLinkingEnvironment(spokeDescriptor)),
            Layer.provide(FetchHttpClient.layer),
          ),
        );
        expect(Context.get(secondCtx, PeerShipQueueProxy.PeerShipQueueProxy).socketPath).toBeNull();

        // Real proxy timeout interrupts FetchHttpClient and exits 124.
        const links = Context.get(primaryCtx, PeerLinks.PeerLinks);
        const settings = Context.get(primaryCtx, ServerSettings.ServerSettingsService);
        yield* linkTo(links, controller, "full-access");
        yield* settings.updateSettings({
          plugins: { shipQueue: { controllerPeerId: controllerDescriptor.environmentId } },
        });
        yield* Effect.yieldNow;
        expect(JSON.parse(NodeFS.readFileSync(statePath, "utf8"))).toEqual({
          v: 1,
          controllerPeerId: controllerDescriptor.environmentId,
          selfEnvironmentId: spokeDescriptor.environmentId,
        });
        const timeoutRes = yield* Effect.promise(() =>
          runCli(["status", "--json"], {
            deps: { root: fx.spokeQueue },
            forwardSocketPath: socketPath,
          }),
        );
        yield* Effect.promise(() => hangEntered);
        releaseHang();
        expect(timeoutRes.code).toBe(124);
        expect(timeoutRes.stderr).toContain('timed out talking to controller peer "Controller"');

        // Omitting senderEnvironmentId still marks the submitted job as remote via peer session.
        const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
        const resolved = yield* links.resolve(controllerDescriptor.environmentId);
        const bundlePath = NodePath.join(fx.tmp, "missing-origin.bundle");
        runGit(fx.spokeWorktree, [
          "bundle",
          "create",
          bundlePath,
          "^origin/main",
          "refs/heads/feat/peer-ship",
        ]);
        const noOriginSubmit = yield* http.execute(
          HttpClientRequest.post(`${controller.url}${PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE}`).pipe(
            HttpClientRequest.bearerToken(resolved.token),
            HttpClientRequest.setHeader("content-type", "application/json"),
            HttpClientRequest.setBody(
              HttpBody.text(
                JSON.stringify({
                  repo: "owner/my_app",
                  branch: "feat/peer-ship",
                  baseBranch: "main",
                  headSha: fx.headSha,
                  title: "No origin header",
                  body: "Tests session fallback.\n\nCloses #10\n",
                  review: { source: "file", log: "Reviewed.\n" },
                  noStart: true,
                  skipPreflight: true,
                  bundleBase64: NodeFS.readFileSync(bundlePath).toString("base64"),
                }),
                "application/json",
              ),
            ),
          ),
        );
        const noOriginJson = (yield* noOriginSubmit.json) as { exitCode: number; jobId?: string };
        expect(noOriginSubmit.status).toBe(200);
        expect(noOriginJson.exitCode).toBe(0);
        const storedNoOrigin = readJob(fx.controllerQueue, noOriginJson.jobId!)!;
        expect(storedNoOrigin.origin_environment_id).toMatch(/^peer-session:/);

        // Mutual controller configuration refuses all inbound forwarding with HTTP 409.
        yield* controller.settings.updateSettings({
          plugins: {
            shipQueue: {
              enabled: true,
              controllerPeerId: spokeDescriptor.environmentId,
            },
          },
        });
        const loopStatus = yield* http.execute(
          HttpClientRequest.post(`${controller.url}${PEER_LINK_SHIP_QUEUE_STATUS_ROUTE}`).pipe(
            HttpClientRequest.bearerToken(resolved.token),
            HttpClientRequest.setHeader("content-type", "application/json"),
            HttpClientRequest.setBody(
              HttpBody.text(
                JSON.stringify({ json: true, all: false, ids: [] }),
                "application/json",
              ),
            ),
          ),
        );
        expect(loopStatus.status).toBe(409);
        const loopDeploy = yield* http.execute(
          HttpClientRequest.post(`${controller.url}${PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE}`).pipe(
            HttpClientRequest.bearerToken(resolved.token),
            HttpClientRequest.setHeader("content-type", "application/json"),
            HttpClientRequest.setBody(
              HttpBody.text(
                JSON.stringify({ where: "owner/my_app", json: false }),
                "application/json",
              ),
            ),
          ),
        );
        expect(loopDeploy.status).toBe(409);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "protects CHALLENGED jobs on failed resubmit, checks ancestry, serializes concurrent submits, rolls back failures, and runs detached preflight",
    () =>
      Effect.gen(function* () {
        const fx = makeControllerAndSpokeGit();
        const makeBundle = (branch: string, baseRef = "origin/main") => {
          const p = NodePath.join(fx.tmp, `${branch.replace(/\//g, "_")}.bundle`);
          runGit(fx.spokeWorktree, ["bundle", "create", p, `^${baseRef}`, `refs/heads/${branch}`]);
          return NodeFS.readFileSync(p).toString("base64");
        };
        const makeTestDeps = (root: string) => ({
          ...defaultDeps(root),
          clock: { now: () => "2026-12-24T12:00:00.000Z" },
          secretScan: async () => [],
          vulnerabilityScan: async () => ({ kind: "pass" as const, log: "" }),
          hygieneScan: async () => ({ kind: "pass" as const, log: "" }),
          commentHygieneScan: async () => ({ ok: true as const }),
          declarationChallenge: async () => ({ output: "", report: null }),
        });
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: fx.controllerQueue,
          homeDir: NodePath.join(fx.tmp, "ctrl-home"),
          cloneUrlOverride: NodePath.join(fx.tmp, "missing-origin.git"),
          makeDeps: makeTestDeps,
          startWorker: () => "worker=mock",
        });

        // Unregistered repository returns 404.
        const unreg = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/unknown",
              branch: "feat/peer-ship",
              baseBranch: "main",
              headSha: fx.headSha,
              title: "Unknown repo",
              body: "Body.\n\nCloses #1\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: makeBundle("feat/peer-ship"),
            },
            "Spoke",
          ),
        );
        expect(unreg.httpStatus).toBe(404);

        // Controller-only non-ancestor commits on the same branch name are refused.
        const localOnlyBranch = "feat/controller-owned";
        runGit(fx.controllerPrimary, ["branch", localOnlyBranch, "origin/main"]);
        const ctrlTip = runGit(fx.controllerPrimary, ["rev-parse", localOnlyBranch]);
        const otherWt = NodePath.join(fx.tmp, "spoke-ctrl-owned");
        runGit(fx.spokePrimary, ["worktree", "add", "-b", localOnlyBranch, otherWt, "origin/main"]);
        NodeFS.writeFileSync(NodePath.join(otherWt, "a.txt"), "diverged\n");
        runGit(otherWt, ["add", "a.txt"]);
        runGit(otherWt, ["commit", "-m", "spoke commit"]);
        // Advance controller-owned branch to a different commit so spoke commit is not a descendant.
        const ctrlWt = NodePath.join(fx.tmp, "ctrl-local-wt");
        runGit(fx.controllerPrimary, ["worktree", "add", ctrlWt, localOnlyBranch]);
        NodeFS.writeFileSync(NodePath.join(ctrlWt, "ctrl.txt"), "controller-only\n");
        runGit(ctrlWt, ["add", "ctrl.txt"]);
        runGit(ctrlWt, ["commit", "-m", "controller commit"]);
        const newCtrlTip = runGit(ctrlWt, ["rev-parse", "HEAD"]);
        runGit(fx.controllerPrimary, ["worktree", "remove", "--force", ctrlWt]);
        const spokeDivergedSha = runGit(otherWt, ["rev-parse", "HEAD"]);
        const divergedBundlePath = NodePath.join(fx.tmp, "diverged.bundle");
        runGit(otherWt, [
          "bundle",
          "create",
          divergedBundlePath,
          "^origin/main",
          `refs/heads/${localOnlyBranch}`,
        ]);
        const divergedRes = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: localOnlyBranch,
              baseBranch: "main",
              headSha: spokeDivergedSha,
              title: "Overwrite attempt",
              body: "Should fail.\n\nCloses #1\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: NodeFS.readFileSync(divergedBundlePath).toString("base64"),
            },
            "Spoke",
          ),
        );
        expect(divergedRes.exitCode).toBe(1);
        expect(divergedRes.stderr).toContain("commits not in");
        expect(runGit(fx.controllerPrimary, ["rev-parse", `refs/heads/${localOnlyBranch}`])).toBe(
          newCtrlTip,
        );
        expect(newCtrlTip).not.toBe(ctrlTip);

        // Missing prerequisite commits are refused cleanly.
        const childWt = NodePath.join(fx.tmp, "spoke-child");
        runGit(fx.spokePrimary, [
          "worktree",
          "add",
          "-b",
          "feat/missing-prereq",
          childWt,
          fx.headSha,
        ]);
        NodeFS.writeFileSync(NodePath.join(childWt, "child.txt"), "child\n");
        runGit(childWt, ["add", "child.txt"]);
        runGit(childWt, ["commit", "-m", "child commit"]);
        const childSha = runGit(childWt, ["rev-parse", "HEAD"]);
        const prereqBundle = NodePath.join(fx.tmp, "prereq.bundle");
        runGit(childWt, [
          "bundle",
          "create",
          prereqBundle,
          `^${fx.headSha}`,
          "refs/heads/feat/missing-prereq",
        ]);
        const missingPrereq = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/missing-prereq",
              baseBranch: "main",
              headSha: childSha,
              title: "Missing prereq",
              body: "Should fail.\n\nCloses #1\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: NodeFS.readFileSync(prereqBundle).toString("base64"),
            },
            "Spoke",
          ),
        );
        expect(missingPrereq.exitCode).toBe(1);
        expect(missingPrereq.stderr).toContain("missing prerequisite commits");

        // Non-skipPreflight submit runs detached preflight and succeeds.
        const validBundle = makeBundle("feat/peer-ship");
        const firstSubmit = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/peer-ship",
              baseBranch: "main",
              headSha: fx.headSha,
              title: "With preflight",
              body: "Runs real detached preflight.\n\nCloses #20\n",
              review: { source: "file", log: "Reviewed.\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: false,
              bundleBase64: validBundle,
            },
            "Spoke",
          ),
        );
        expect(firstSubmit.exitCode, `stderr=${firstSubmit.stderr}`).toBe(0);
        const jobId = firstSubmit.jobId!;

        // Park the job on CHALLENGED; a failing preflight resubmit must leave it untouched.
        updateJob(fx.controllerQueue, jobId, {
          state: "waiting",
          waiting_for: "challenge",
          waiting_since: "2026-12-24T12:00:00.000Z",
        });
        const failingReceiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: fx.controllerQueue,
          makeDeps: (root) => {
            const base = makeTestDeps(root);
            return {
              ...base,
              run: async (input) =>
                input.command === "gitleaks"
                  ? { exitCode: 1, stdout: "", stderr: "leaked fake secret" }
                  : base.run(input),
            };
          },
          startWorker: () => "worker=mock",
        });
        const failedResubmit = yield* Effect.promise(() =>
          failingReceiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/peer-ship",
              baseBranch: "main",
              headSha: fx.headSha,
              title: "Failing resubmit",
              body: "Fixed.\n\n## Premise\nAdjusted approach.\n\nCloses #20\n",
              review: { source: "file", log: "Reviewed again.\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: false,
              bundleBase64: validBundle,
            },
            "Spoke",
          ),
        );
        expect(failedResubmit.exitCode).toBe(1);
        expect(readJob(fx.controllerQueue, jobId)?.state).toBe("waiting");
        expect(readJob(fx.controllerQueue, jobId)?.waiting_for).toBe("challenge");

        // Valid resubmit with ## Premise supersedes the CHALLENGED job cleanly.
        const goodResubmit = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/peer-ship",
              baseBranch: "main",
              headSha: fx.headSha,
              title: "Passing resubmit",
              body: "Fixed.\n\n## Premise\nAdjusted approach.\n\nCloses #20\n",
              review: { source: "file", log: "Reviewed again.\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: false,
              bundleBase64: validBundle,
            },
            "Spoke",
          ),
        );
        expect(goodResubmit.exitCode, `stderr=${goodResubmit.stderr}`).toBe(0);
        expect(readJob(fx.controllerQueue, jobId)?.reason).toBe("superseded");
        expect(goodResubmit.jobId).not.toBe(jobId);

        // Concurrent submits on the same branch serialize via branch lock: one succeeds, one is refused.
        const raceWt = NodePath.join(fx.tmp, "spoke-race");
        runGit(fx.spokePrimary, ["worktree", "add", "-b", "feat/race", raceWt, "origin/main"]);
        NodeFS.writeFileSync(NodePath.join(raceWt, "race.txt"), "race\n");
        runGit(raceWt, ["add", "race.txt"]);
        runGit(raceWt, ["commit", "-m", "race commit"]);
        const raceSha = runGit(raceWt, ["rev-parse", "HEAD"]);
        const raceBundlePath = NodePath.join(fx.tmp, "race.bundle");
        runGit(raceWt, [
          "bundle",
          "create",
          raceBundlePath,
          "^origin/main",
          "refs/heads/feat/race",
        ]);
        const racePayload = {
          repo: "owner/my_app",
          branch: "feat/race",
          baseBranch: "main",
          headSha: raceSha,
          title: "Race submit",
          body: "Race.\n\nCloses #30\n",
          review: { source: "file" as const, log: "Reviewed.\n" },
          originEnvironmentId: "env-spoke",
          noStart: true,
          skipPreflight: true,
          bundleBase64: NodeFS.readFileSync(raceBundlePath).toString("base64"),
        };
        const [r1, r2] = yield* Effect.promise(() =>
          Promise.all([
            receiver.submit(racePayload, "Spoke"),
            receiver.submit(racePayload, "Spoke"),
          ]),
        );
        expect([r1.exitCode, r2.exitCode].toSorted()).toEqual([0, 1]);
        expect((r1.exitCode === 1 ? r1 : r2).stderr).toContain("already queued or running");

        // Rollback removes temporary remote worktrees on failed submit (bad review sha mismatch via bundle).
        const wtDir = NodePath.join(
          fx.controllerQueue,
          "repos",
          repoKey("owner/my_app"),
          "remote-worktrees",
        );
        const beforeCount = listJobIds(fx.controllerQueue).length;
        const mismatch = yield* Effect.promise(() =>
          receiver.submit(
            {
              ...racePayload,
              branch: "feat/mismatch",
              headSha: "f".repeat(40),
            },
            "Spoke",
          ),
        );
        expect(mismatch.exitCode).toBe(1);
        expect(listJobIds(fx.controllerQueue)).toHaveLength(beforeCount);
        const lingeringPreflight = NodeFS.readdirSync(wtDir).filter((name) =>
          name.startsWith("preflight-"),
        );
        expect(lingeringPreflight).toEqual([]);
      }),
  );

  it.effect(
    "runs detached deploy via executable script, separates log/stdout/stderr, disables forward socket, and preserves exit code",
    () =>
      Effect.gen(function* () {
        const fx = makeControllerAndSpokeGit();
        const fakeBin = NodePath.join(fx.tmp, "fake-ship-queue.mjs");
        NodeFS.writeFileSync(
          fakeBin,
          [
            "#!/usr/bin/env node",
            'import * as fs from "node:fs";',
            "const args = process.argv.slice(2);",
            'const logIdx = args.indexOf("--log-file");',
            'const logFile = logIdx >= 0 ? args[logIdx + 1] : "";',
            'const fwdVal = Object.prototype.hasOwnProperty.call(process.env, "T3_SHIP_QUEUE_FORWARD_SOCKET") ? JSON.stringify(process.env.T3_SHIP_QUEUE_FORWARD_SOCKET) : "MISSING";',
            "fs.appendFileSync(logFile, `STEP_LOG fwd=${fwdVal}\\n`);",
            'process.stdout.write(`STDOUT_JSON ${args.join(" ")}\\n`);',
            'process.stderr.write("STDERR_WARN\\n");',
            'process.exit(args.includes("--env") && args.includes("prod") ? 7 : 0);',
            "",
          ].join("\n"),
        );
        NodeFS.chmodSync(fakeBin, 0o755);

        const okEvents: PeerShipQueueDeploy.PeerShipQueueDeployEvent[] = [];
        const okCode = yield* Effect.promise(() =>
          PeerShipQueueDeploy.runDetachedDeployFromLog({
            root: fx.controllerQueue,
            primary: fx.controllerPrimary,
            repoSlug: "owner/my_app",
            runId: "dep-test-ok",
            args: ["--env", "test"],
            bin: fakeBin,
            write: (ev) => okEvents.push(ev),
          }),
        );
        expect(okCode).toBe(0);
        const stdoutText = okEvents
          .filter((ev) => ev.type === "stdout")
          .map((ev) => ev.text)
          .join("");
        const stderrText = okEvents
          .filter((ev) => ev.type === "stderr")
          .map((ev) => ev.text)
          .join("");
        expect(stdoutText).toContain('STEP_LOG fwd=""');
        expect(stdoutText).toContain("--run-id dep-test-ok");
        expect(stderrText).toBe("STDERR_WARN\n");

        const failEvents: PeerShipQueueDeploy.PeerShipQueueDeployEvent[] = [];
        const failCode = yield* Effect.promise(() =>
          PeerShipQueueDeploy.runDetachedDeployFromLog({
            root: fx.controllerQueue,
            primary: fx.controllerPrimary,
            repoSlug: "owner/my_app",
            runId: "dep-test-fail",
            args: ["--env", "prod"],
            bin: fakeBin,
            write: (ev) => failEvents.push(ev),
          }),
        );
        expect(failCode).toBe(7);

        // Linux systemd user scope wraps deploy outside T3's KillMode=mixed unit.
        const spec = PeerShipQueueDeploy.buildDeploySpawnSpec({
          bin: fakeBin,
          fullArgs: ["deploy", fx.controllerPrimary, "--run-id", "dep-scope"],
          runId: "dep-scope",
          root: fx.controllerQueue,
          platform: "linux",
          baseEnv: {
            HOST_GUARDS_TEST: "1",
            LD_LIBRARY_PATH: "/tmp/.mount_t3abc/usr/lib",
            PATH: "/tmp/.mount_t3abc/usr/bin:/usr/bin:/bin",
          },
          resolveScope: () => ({
            bin: "/usr/bin/systemd-run",
            runtimeDir: "/run/user/1000",
            dbusAddress: "unix:path=/run/user/1000/bus",
          }),
        });
        expect(spec.env.HOST_GUARDS_TEST).toBeUndefined();
        expect(spec.env.LD_LIBRARY_PATH).toBeUndefined();
        expect(spec.env.PATH).toBe("/usr/bin:/bin");
        expect(spec.command).toBe("/usr/bin/systemd-run");
        expect(spec.args).toEqual([
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          "--description=ship-queue-deploy-dep-scope",
          "-p",
          "TimeoutStopSec=5s",
          "--",
          fakeBin,
          "deploy",
          fx.controllerPrimary,
          "--run-id",
          "dep-scope",
        ]);
        expect(spec.env.T3_SHIP_QUEUE_FORWARD_SOCKET).toBe("");
        expect(spec.env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
        expect(spec.env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");

        // Remote watcherBlock warns unverified (e.g. macOS) peers that the job requires a watcher.
        expect(watcherBlock("1001", false, { remote: true })).toContain(
          "the job does not start without one",
        );
        expect(watcherBlock("1001", true, { remote: true })).not.toContain(
          "the job does not start without one",
        );
      }),
  );

  it.live(
    "protects in-flight multi-branch worktrees from sweep, accepts rebased_head_sha resubmit, preserves CHALLENGED jobs on skipPreflight refusal, and warns on submit timeout",
    () =>
      Effect.gen(function* () {
        const fx = makeControllerAndSpokeGit();
        const makeBranch = (name: string, file: string, fromRef = "origin/main") => {
          const wt = NodePath.join(fx.tmp, `wt-${name.replace(/\//g, "_")}`);
          runGit(fx.spokePrimary, ["worktree", "add", "-b", name, wt, fromRef]);
          NodeFS.writeFileSync(NodePath.join(wt, file), `${name}\n`);
          runGit(wt, ["add", file]);
          runGit(wt, ["commit", "-m", `feat: ${name}`]);
          const sha = runGit(wt, ["rev-parse", "HEAD"]);
          const bp = NodePath.join(fx.tmp, `${name.replace(/\//g, "_")}.bundle`);
          runGit(wt, ["bundle", "create", bp, `^${fromRef}`, `refs/heads/${name}`]);
          return { sha, bundleBase64: NodeFS.readFileSync(bp).toString("base64") };
        };

        // H1: Concurrent submits on 3 distinct branches with slow repoVisibility keep all 3 worktrees.
        let enteredVis = 0;
        let markOneInVis!: () => void;
        let markThreeInVis!: () => void;
        let releaseVis!: () => void;
        const oneInVis = new Promise<void>((resolve) => {
          markOneInVis = resolve;
        });
        const threeInVis = new Promise<void>((resolve) => {
          markThreeInVis = resolve;
        });
        const visGate = new Promise<void>((resolve) => {
          releaseVis = resolve;
        });
        const slowReceiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: fx.controllerQueue,
          makeDeps: (root) => {
            const base = defaultDeps(root);
            return {
              ...base,
              clock: { now: () => "2026-12-24T12:00:00.000Z" },
              forge: {
                ...base.forge,
                repoVisibility: async () => {
                  enteredVis += 1;
                  if (enteredVis === 1) markOneInVis();
                  if (enteredVis === 3) markThreeInVis();
                  await visGate;
                  return "private" as const;
                },
              },
            };
          },
          startWorker: () => "worker=mock",
        });
        const b1 = makeBranch("feat/par-1", "p1.txt");
        const b2 = makeBranch("feat/par-2", "p2.txt");
        const b3 = makeBranch("feat/par-3", "p3.txt");
        const submitPar = (b: { branch: string; sha: string; bundleBase64: string }, idx: number) =>
          Effect.promise(() =>
            slowReceiver.submit(
              {
                repo: "owner/my_app",
                branch: b.branch,
                baseBranch: "main",
                headSha: b.sha,
                title: `Parallel ${idx}`,
                body: `Parallel submit.\n\nCloses #${40 + idx}\n`,
                review: { source: "file", log: "OK\n" },
                originEnvironmentId: "env-spoke",
                noStart: true,
                skipPreflight: true,
                bundleBase64: b.bundleBase64,
              },
              "Spoke",
            ),
          );
        const firstParFiber = yield* Effect.forkChild(
          submitPar({ branch: "feat/par-1", ...b1 }, 0),
        );
        // Hold submit 1 inside repoVisibility so submits 2 & 3 sweep while its worktree exists with no job record.
        yield* Effect.promise(() => oneInVis).pipe(Effect.timeoutOption(Duration.seconds(20)));
        expect(enteredVis).toBe(1);
        const restParFiber = yield* Effect.forkChild(
          Effect.forEach(
            [
              { branch: "feat/par-2", ...b2 },
              { branch: "feat/par-3", ...b3 },
            ],
            (b, idx) => submitPar(b, idx + 1),
            { concurrency: "unbounded" },
          ),
        );
        yield* Effect.promise(() => threeInVis).pipe(Effect.timeoutOption(Duration.seconds(20)));
        expect(enteredVis).toBe(3);
        releaseVis();
        const [firstParRes, restParRes] = yield* Effect.all([
          Fiber.join(firstParFiber),
          Fiber.join(restParFiber),
        ]);
        const results = [firstParRes, ...restParRes];
        for (const r of results) {
          expect(r.exitCode, `stderr=${r.stderr}`).toBe(0);
          const rec = readJob(fx.controllerQueue, r.jobId!)!;
          expect(NodeFS.existsSync(rec.worktree)).toBe(true);
        }

        // H2: Resubmit after worker rebase + failed gate succeeds because rebased_head_sha is recognized.
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: fx.controllerQueue,
          makeDeps: (root) => ({
            ...defaultDeps(root),
            clock: { now: () => "2026-12-24T12:00:00.000Z" },
          }),
          startWorker: () => "worker=mock",
        });
        const reb = makeBranch("feat/rebased-retry", "rr.txt");
        const firstReb = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/rebased-retry",
              baseBranch: "main",
              headSha: reb.sha,
              title: "Rebased retry",
              body: "First.\n\nCloses #50\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: reb.bundleBase64,
            },
            "Spoke",
          ),
        );
        expect(firstReb.exitCode).toBe(0);
        const firstRebJob = readJob(fx.controllerQueue, firstReb.jobId!)!;
        runGit(firstRebJob.worktree, ["commit", "--allow-empty", "-m", "simulated rebase"]);
        const rebasedTip = runGit(firstRebJob.worktree, ["rev-parse", "HEAD"]);
        updateJob(fx.controllerQueue, firstReb.jobId!, {
          state: "failed",
          reason: "house",
          rebased_head_sha: rebasedTip,
        });
        recordRemoteBranchTip(fx.controllerQueue, "owner/my_app", "feat/rebased-retry", rebasedTip);
        const secondReb = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/rebased-retry",
              baseBranch: "main",
              headSha: reb.sha,
              title: "Rebased retry 2",
              body: "Second.\n\nCloses #50\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: reb.bundleBase64,
            },
            "Spoke",
          ),
        );
        expect(secondReb.exitCode, `stderr=${secondReb.stderr}`).toBe(0);

        // H3: Refused resubmit with skipPreflight=true (stacked branch) preserves CHALLENGED job and its worktree.
        const baseOpen = makeBranch("feat/open-base", "ob.txt");
        const baseOpenRes = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/open-base",
              baseBranch: "main",
              headSha: baseOpen.sha,
              title: "Open base",
              body: "Base.\n\nCloses #51\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: baseOpen.bundleBase64,
            },
            "Spoke",
          ),
        );
        expect(baseOpenRes.exitCode).toBe(0);
        const stackedTarget = makeBranch("feat/stacked-ch", "st.txt");
        const stackedInit = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/stacked-ch",
              baseBranch: "main",
              headSha: stackedTarget.sha,
              title: "Initial unstacked",
              body: "Init.\n\nCloses #52\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: stackedTarget.bundleBase64,
            },
            "Spoke",
          ),
        );
        expect(stackedInit.exitCode).toBe(0);
        const heldJob = readJob(fx.controllerQueue, stackedInit.jobId!)!;
        updateJob(fx.controllerQueue, stackedInit.jobId!, {
          state: "waiting",
          waiting_for: "challenge",
          waiting_since: "2026-12-24T12:00:00.000Z",
        });
        const stackedResubmitWt = NodePath.join(fx.tmp, "wt-feat_stacked-ch");
        runGit(stackedResubmitWt, ["reset", "--hard", baseOpen.sha]);
        NodeFS.writeFileSync(NodePath.join(stackedResubmitWt, "st2.txt"), "stacked\n");
        runGit(stackedResubmitWt, ["add", "st2.txt"]);
        runGit(stackedResubmitWt, ["commit", "-m", "stacked commit"]);
        const stackedResubSha = runGit(stackedResubmitWt, ["rev-parse", "HEAD"]);
        const stackedBundle = NodePath.join(fx.tmp, "stacked-ch-2.bundle");
        runGit(stackedResubmitWt, [
          "bundle",
          "create",
          stackedBundle,
          "^origin/main",
          "refs/heads/feat/stacked-ch",
        ]);
        const refusedStacked = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/stacked-ch",
              baseBranch: "main",
              headSha: stackedResubSha,
              title: "Stacked resubmit",
              body: "Oops stacked.\n\nCloses #52\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: NodeFS.readFileSync(stackedBundle).toString("base64"),
            },
            "Spoke",
          ),
        );
        expect(refusedStacked.exitCode).toBe(1);
        expect(refusedStacked.stderr).toContain("stacked branches do not ship");
        expect(readJob(fx.controllerQueue, stackedInit.jobId!)?.state).toBe("waiting");
        expect(readJob(fx.controllerQueue, stackedInit.jobId!)?.waiting_for).toBe("challenge");
        expect(NodeFS.existsSync(heldJob.worktree)).toBe(true);

        // H1 (symlink root): concurrent submits through a symlinked queue root preserve both worktrees.
        const realSymQueue = NodePath.join(fx.tmp, "real-sym-queue");
        const symQueue = NodePath.join(fx.tmp, "sym-queue");
        NodeFS.mkdirSync(realSymQueue, { recursive: true });
        NodeFS.symlinkSync(realSymQueue, symQueue);
        writeRegistration(symQueue, "owner/my_app", {
          primary: fx.controllerPrimary,
          remoteUrl: fx.bare,
        });
        let symEntered = 0;
        let markSymOne!: () => void;
        let markSymTwo!: () => void;
        let symRelease!: () => void;
        const symOneInVis = new Promise<void>((resolve) => {
          markSymOne = resolve;
        });
        const symTwoInVis = new Promise<void>((resolve) => {
          markSymTwo = resolve;
        });
        const symGate = new Promise<void>((resolve) => {
          symRelease = resolve;
        });
        const symReceiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: symQueue,
          makeDeps: (root) => {
            const base = defaultDeps(root);
            return {
              ...base,
              clock: { now: () => "2026-12-24T12:00:00.000Z" },
              forge: {
                ...base.forge,
                repoVisibility: async () => {
                  symEntered += 1;
                  if (symEntered === 1) markSymOne();
                  if (symEntered === 2) markSymTwo();
                  await symGate;
                  return "private" as const;
                },
              },
            };
          },
          startWorker: () => "worker=mock",
        });
        const sym1 = makeBranch("feat/sym-1", "s1.txt");
        const sym2 = makeBranch("feat/sym-2", "s2.txt");
        const symAFiber = yield* Effect.forkChild(
          Effect.promise(() =>
            symReceiver.submit(
              {
                repo: "owner/my_app",
                branch: "feat/sym-1",
                baseBranch: "main",
                headSha: sym1.sha,
                title: "Symlink A",
                body: "Symlink A.\n\nCloses #60\n",
                review: { source: "file", log: "OK\n" },
                originEnvironmentId: "env-spoke",
                noStart: true,
                skipPreflight: true,
                bundleBase64: sym1.bundleBase64,
              },
              "Spoke",
            ),
          ),
        );
        // Wait until A holds its unrecorded worktree inside repoVisibility before B sweeps.
        yield* Effect.promise(() => symOneInVis).pipe(Effect.timeoutOption(Duration.seconds(5)));
        expect(symEntered).toBe(1);
        const symBFiber = yield* Effect.forkChild(
          Effect.promise(() =>
            symReceiver.submit(
              {
                repo: "owner/my_app",
                branch: "feat/sym-2",
                baseBranch: "main",
                headSha: sym2.sha,
                title: "Symlink B",
                body: "Symlink B.\n\nCloses #61\n",
                review: { source: "file", log: "OK\n" },
                originEnvironmentId: "env-spoke",
                noStart: true,
                skipPreflight: true,
                bundleBase64: sym2.bundleBase64,
              },
              "Spoke",
            ),
          ),
        );
        yield* Effect.promise(() => symTwoInVis).pipe(Effect.timeoutOption(Duration.seconds(5)));
        expect(symEntered).toBe(2);
        symRelease();
        const [symARes, symBRes] = yield* Effect.all([
          Fiber.join(symAFiber),
          Fiber.join(symBFiber),
        ]);
        expect(symARes.exitCode, `stderr=${symARes.stderr}`).toBe(0);
        expect(symBRes.exitCode, `stderr=${symBRes.stderr}`).toBe(0);
        expect(NodeFS.existsSync(readJob(symQueue, symARes.jobId!)!.worktree)).toBe(true);
        expect(NodeFS.existsSync(readJob(symQueue, symBRes.jobId!)!.worktree)).toBe(true);

        // Dirty inactive remote worktrees (e.g. LEFT_DIRTY retention) must survive sweepStaleRemoteWorktrees.
        const dirtyWtDir = NodePath.join(
          fx.controllerQueue,
          "repos",
          repoKey("owner/my_app"),
          "remote-worktrees",
          "dirty-kept-worktree",
        );
        runGit(fx.controllerPrimary, ["worktree", "add", "--detach", dirtyWtDir, "origin/main"]);
        runGit(dirtyWtDir, ["config", "--local", "status.showUntrackedFiles", "no"]);
        NodeFS.writeFileSync(NodePath.join(dirtyWtDir, "uncommitted.txt"), "keep me\n");
        const cleanSweepBranch = makeBranch("feat/after-dirty-sweep", "ds.txt");
        const afterDirtyRes = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/after-dirty-sweep",
              baseBranch: "main",
              headSha: cleanSweepBranch.sha,
              title: "Sweep skips dirty",
              body: "Ensures dirty inactive worktrees stay intact.\n\nCloses #62\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: cleanSweepBranch.bundleBase64,
            },
            "Spoke",
          ),
        );
        expect(afterDirtyRes.exitCode, `stderr=${afterDirtyRes.stderr}`).toBe(0);
        expect(NodeFS.existsSync(NodePath.join(dirtyWtDir, "uncommitted.txt"))).toBe(true);

        // L2: submit timeout tells the user to check ship-queue status before resubmitting.
        const slowSubmitReceiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"] = {
          ...receiver,
          submit: () =>
            new Promise(() => {
              // Hang past submitTimeoutMs.
            }),
        };
        const timeoutCtrl = yield* serveShipQueuePeer(
          controllerDescriptor,
          ShipQueuePeerHttp.layer.pipe(
            Layer.provide(
              Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, slowSubmitReceiver),
            ),
          ),
        );
        const submitSock = mkSockPath("t3sqs-");
        const submitCtx = yield* Layer.build(
          PeerShipQueueProxy.makeProxyLayer({
            socketPath: submitSock,
            submitTimeoutMs: 150,
            resolvePeerThreadId: async () => ({
              verified: false,
              error: "not Linux",
            }),
          }).pipe(
            Layer.provideMerge(layerLinkingEnvironment(spokeDescriptor)),
            Layer.provide(FetchHttpClient.layer),
          ),
        );
        const links = Context.get(submitCtx, PeerLinks.PeerLinks);
        const settings = Context.get(submitCtx, ServerSettings.ServerSettingsService);
        yield* linkTo(links, timeoutCtrl, "full-access");
        yield* settings.updateSettings({
          plugins: { shipQueue: { controllerPeerId: controllerDescriptor.environmentId } },
        });
        const submitTimeoutRes = yield* Effect.promise(() =>
          runCli(
            [
              "submit",
              "--skip-preflight",
              "--review",
              fx.reviewFile,
              fx.spokeWorktree,
              "feat/peer-ship",
              "Slow submit",
              fx.bodyFile,
            ],
            {
              deps: { root: fx.spokeQueue },
              forwardSocketPath: submitSock,
            },
          ),
        );
        expect(submitTimeoutRes.code).toBe(124);
        expect(submitTimeoutRes.stderr).toContain("check ship-queue status before resubmitting");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "skips controller-local job notices and thread holds for jobs carrying origin_environment_id",
    () =>
      Effect.gen(function* () {
        const queueRoot = mkTempDir("t3-peer-sq-notice-");
        const created = createJob(
          queueRoot,
          {
            repo: "owner/my_app",
            primary: queueRoot,
            worktree: queueRoot,
            branch: "feat/remote",
            base_branch: "main",
            remote: "origin",
            title: "Remote job",
            head_sha: "a".repeat(40),
            thread_id: "11111111-1111-4111-8111-111111111111",
            origin_environment_id: "env-spoke",
          },
          "Closes #9\n",
          { now: () => DateTime.formatIso(DateTime.makeUnsafe("2026-12-24T12:00:00.000Z")) },
        );
        let noticed = 0;
        let held = 0;
        const fakeThreads = {
          sendToThread: () =>
            Effect.sync(() => {
              noticed += 1;
            }),
          dispatch: () =>
            Effect.sync(() => {
              held += 1;
            }),
          getThreadShell: () =>
            Effect.succeed({
              id: "11111111-1111-4111-8111-111111111111",
              projectId: "proj-1",
              archivedAt: null,
              deletedAt: null,
              shipQueueJobs: [],
            }),
        } as never;
        const notices = makeShipQueueJobEndNotices({ queueRoot, threads: fakeThreads });
        const holds = makeShipQueueThreadHolds({
          queueRoot,
          threads: fakeThreads,
          findThread: () =>
            Effect.succeed({
              id: "11111111-1111-4111-8111-111111111111",
              projectId: "proj-1",
              archivedAt: null,
              deletedAt: null,
              shipQueueJobs: [],
            } as never),
        });
        yield* holds.reconcile();
        updateJob(queueRoot, created.id, { state: "done", pr: 12 });
        yield* notices.reconcile();
        expect(noticed).toBe(0);
        expect(held).toBe(0);
      }),
  );

  it.live(
    "refuses dirty existing branch holders, rejects status --all, and bounds repo/open-job/tip tracking",
    () =>
      Effect.gen(function* () {
        const fx = makeControllerAndSpokeGit();
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: fx.controllerQueue,
          makeDeps: (root) => ({
            ...defaultDeps(root),
            clock: { now: () => "2026-12-24T12:00:00.000Z" },
          }),
          startWorker: () => "worker=mock",
        });

        const statusAll = yield* Effect.promise(() =>
          receiver.status({ json: true, all: true, ids: [] }),
        );
        expect(statusAll.httpStatus).toBe(400);
        expect(statusAll.exitCode).toBe(64);
        expect(statusAll.stderr).toContain("--limit");

        const dirtyBranch = "feat/dirty-holder";
        runGit(fx.spokeWorktree, ["checkout", "-B", dirtyBranch, "main"]);
        NodeFS.writeFileSync(NodePath.join(fx.spokeWorktree, "holder.txt"), "v1\n");
        runGit(fx.spokeWorktree, ["add", "holder.txt"]);
        runGit(fx.spokeWorktree, ["commit", "-m", "holder v1"]);
        const sha1 = runGit(fx.spokeWorktree, ["rev-parse", "HEAD"]);
        const bundle1 = NodePath.join(fx.spokeWorktree, "..", "dirty1.bundle");
        runGit(fx.spokeWorktree, ["bundle", "create", bundle1, dirtyBranch, "^main"]);
        const firstRes = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: dirtyBranch,
              baseBranch: "main",
              headSha: sha1,
              title: "Dirty holder 1",
              body: "First.\n\nCloses #60\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: NodeFS.readFileSync(bundle1).toString("base64"),
            },
            "Spoke",
          ),
        );
        expect(firstRes.exitCode, `stderr=${firstRes.stderr}`).toBe(0);
        const firstJob = readJob(fx.controllerQueue, firstRes.jobId!)!;
        runGit(firstJob.worktree, ["config", "status.showUntrackedFiles", "no"]);
        NodeFS.writeFileSync(NodePath.join(firstJob.worktree, "holder.txt"), "dirty-tracked\n");
        NodeFS.writeFileSync(NodePath.join(firstJob.worktree, "holder-untracked.txt"), "keep\n");
        updateJob(fx.controllerQueue, firstRes.jobId!, { state: "failed", reason: "left_dirty" });

        NodeFS.writeFileSync(NodePath.join(fx.spokeWorktree, "holder.txt"), "v2\n");
        runGit(fx.spokeWorktree, ["add", "holder.txt"]);
        runGit(fx.spokeWorktree, ["commit", "-m", "holder v2"]);
        const sha2 = runGit(fx.spokeWorktree, ["rev-parse", "HEAD"]);
        const bundle2 = NodePath.join(fx.spokeWorktree, "..", "dirty2.bundle");
        runGit(fx.spokeWorktree, ["bundle", "create", bundle2, dirtyBranch, "^main"]);
        const secondRes = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: dirtyBranch,
              baseBranch: "main",
              headSha: sha2,
              title: "Dirty holder 2",
              body: "Second.\n\nCloses #60\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: NodeFS.readFileSync(bundle2).toString("base64"),
            },
            "Spoke",
          ),
        );
        expect(secondRes.exitCode).toBe(1);
        expect(secondRes.stderr).toContain("uncommitted or unreadable changes");
        expect(NodeFS.readFileSync(NodePath.join(firstJob.worktree, "holder.txt"), "utf8")).toBe(
          "dirty-tracked\n",
        );
        expect(
          NodeFS.readFileSync(NodePath.join(firstJob.worktree, "holder-untracked.txt"), "utf8"),
        ).toBe("keep\n");

        const committedChBranch = "feat/challenged-commit";
        runGit(fx.spokeWorktree, ["checkout", "-B", committedChBranch, "main"]);
        NodeFS.writeFileSync(NodePath.join(fx.spokeWorktree, "ch.txt"), "v1\n");
        runGit(fx.spokeWorktree, ["add", "ch.txt"]);
        runGit(fx.spokeWorktree, ["commit", "-m", "ch v1"]);
        const chSha1 = runGit(fx.spokeWorktree, ["rev-parse", "HEAD"]);
        const chBundle1 = NodePath.join(fx.spokeWorktree, "..", "ch1.bundle");
        runGit(fx.spokeWorktree, ["bundle", "create", chBundle1, committedChBranch, "^main"]);
        const chFirst = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: committedChBranch,
              baseBranch: "main",
              headSha: chSha1,
              title: "Challenged commit 1",
              body: "First.\n\nCloses #61\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: NodeFS.readFileSync(chBundle1).toString("base64"),
            },
            "Spoke",
          ),
        );
        expect(chFirst.exitCode, `stderr=${chFirst.stderr}`).toBe(0);
        const chJob = readJob(fx.controllerQueue, chFirst.jobId!)!;
        updateJob(fx.controllerQueue, chFirst.jobId!, {
          state: "waiting",
          waiting_for: "challenge",
          waiting_since: "2026-12-24T12:00:00.000Z",
        });
        NodeFS.writeFileSync(NodePath.join(chJob.worktree, "controller-commit.txt"), "keep\n");
        runGit(chJob.worktree, ["add", "controller-commit.txt"]);
        runGit(chJob.worktree, ["commit", "-m", "controller commit"]);
        const controllerCommitSha = runGit(chJob.worktree, ["rev-parse", "HEAD"]);

        NodeFS.writeFileSync(NodePath.join(fx.spokeWorktree, "ch.txt"), "v2\n");
        runGit(fx.spokeWorktree, ["add", "ch.txt"]);
        runGit(fx.spokeWorktree, ["commit", "-m", "ch v2"]);
        const chSha2 = runGit(fx.spokeWorktree, ["rev-parse", "HEAD"]);
        const chBundle2 = NodePath.join(fx.spokeWorktree, "..", "ch2.bundle");
        runGit(fx.spokeWorktree, ["bundle", "create", chBundle2, committedChBranch, "^main"]);
        const chSecond = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: committedChBranch,
              baseBranch: "main",
              headSha: chSha2,
              title: "Challenged commit 2",
              body: "Second.\n\nCloses #61\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: NodeFS.readFileSync(chBundle2).toString("base64"),
            },
            "Spoke",
          ),
        );
        expect(chSecond.exitCode).toBe(1);
        expect(chSecond.stderr).toContain("already exists on controller with commits not in");
        expect(runGit(chJob.worktree, ["rev-parse", "HEAD"])).toBe(controllerCommitSha);
        expect(NodeFS.existsSync(chJob.worktree)).toBe(true);

        const boundedRoot = mkTempDir("t3-peer-sq-bounds-");
        const openDir = NodePath.join(boundedRoot, "jobs", "open");
        NodeFS.mkdirSync(openDir, { recursive: true });
        for (let i = 0; i < 257; i += 1) {
          NodeFS.writeFileSync(NodePath.join(openDir, String(1000 + i)), "");
        }
        const openCheck = PeerShipQueuePreflight.findOpenJobsForBranchBounded(
          boundedRoot,
          "owner/my_app",
          "feat/any",
        );
        expect(openCheck.ok).toBe(false);

        const reposDir = NodePath.join(boundedRoot, "repos");
        for (let i = 0; i < 5; i += 1) {
          const primary = NodePath.join(boundedRoot, `primary-${i}`);
          NodeFS.mkdirSync(primary, { recursive: true });
          const regDir = NodePath.join(reposDir, `owner_repo-${i}`);
          NodeFS.mkdirSync(regDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(regDir, "registration.json"),
            JSON.stringify({ primary, remoteUrl: `https://example.invalid/owner/repo-${i}.git` }),
          );
        }
        expect(PeerShipQueuePreflight.listRegisteredReposBounded(boundedRoot, 2)).toHaveLength(2);

        for (let i = 0; i < 20; i += 1) {
          recordRemoteBranchTip(
            boundedRoot,
            "Owner/My_App",
            "feat/tip",
            i.toString(16).padStart(40, "0"),
          );
        }
        expect(
          hasRemoteBranchTip(
            boundedRoot,
            "owner/my_app",
            "feat/tip",
            (0).toString(16).padStart(40, "0"),
          ),
        ).toBe(false);
        expect(
          hasRemoteBranchTip(
            boundedRoot,
            "owner/my_app",
            "feat/tip",
            (19).toString(16).padStart(40, "0"),
          ),
        ).toBe(true);
      }),
  );

  it.effect("verifies incoming submit bundles without overriding core.hooksPath", () =>
    Effect.gen(function* () {
      const fx = makeControllerAndSpokeGit();
      const bundlePath = NodePath.join(fx.tmp, "no-hook-override.bundle");
      runGit(fx.spokeWorktree, [
        "bundle",
        "create",
        bundlePath,
        "^origin/main",
        "refs/heads/feat/peer-ship",
      ]);
      const seenGitArgs: string[][] = [];
      const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
        queueRoot: fx.controllerQueue,
        makeDeps: (root) => {
          const base = defaultDeps(root);
          return {
            ...base,
            clock: { now: () => "2026-12-24T12:00:00.000Z" },
            run: async (req) => {
              if (req.command === "git") seenGitArgs.push([...req.args]);
              return base.run(req);
            },
          };
        },
        startWorker: () => "worker=mock",
        runDeploy: async () => 0,
        waitForChange: () => () => Promise.resolve(),
      });
      const res = yield* Effect.promise(() =>
        receiver.submit(
          {
            repo: "owner/my_app",
            branch: "feat/peer-ship",
            baseBranch: "main",
            headSha: fx.headSha,
            title: "Bundle verify without hook override",
            body: "Closes #1036\n",
            review: { source: "file", log: "OK\n" },
            originEnvironmentId: "env-spoke",
            noStart: true,
            skipPreflight: true,
            bundleBase64: NodeFS.readFileSync(bundlePath).toString("base64"),
          },
          "Spoke",
        ),
      );
      expect(res.exitCode, res.stderr).toBe(0);
      const verifyCall = seenGitArgs.find((a) => a.includes("bundle") && a.includes("verify"));
      expect(verifyCall).toBeDefined();
      expect(verifyCall?.slice(0, 2)).toEqual(["bundle", "verify"]);
      expect(verifyCall?.some((arg) => arg.toLowerCase().includes("hookspath"))).toBe(false);
      // Temp peer-bundle ref cleanup keeps core.hooksPath=/dev/null so repo reference-transaction hooks never run.
      const deleteTempRefCall = seenGitArgs.find(
        (a) =>
          a.includes("update-ref") &&
          a.includes("-d") &&
          a.some((arg) => arg.startsWith("refs/remotes/peer-bundle/")),
      );
      expect(deleteTempRefCall).toBeDefined();
      expect(deleteTempRefCall?.slice(0, 2)).toEqual(["-c", "core.hooksPath=/dev/null"]);
    }),
  );

  it.effect(
    "surfaces non-prerequisite git bundle verify failures directly without retrying fetch",
    () =>
      Effect.gen(function* () {
        const fx = makeControllerAndSpokeGit();
        const bundlePath = NodePath.join(fx.tmp, "guard-refusal.bundle");
        runGit(fx.spokeWorktree, [
          "bundle",
          "create",
          bundlePath,
          "^origin/main",
          "refs/heads/feat/peer-ship",
        ]);
        const seenGitArgs: string[][] = [];
        const receiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot: fx.controllerQueue,
          makeDeps: (root) => {
            const base = defaultDeps(root);
            return {
              ...base,
              clock: { now: () => "2026-12-24T12:00:00.000Z" },
              run: async (req) => {
                if (req.command === "git") seenGitArgs.push([...req.args]);
                if (req.command === "git" && req.args[0] === "bundle" && req.args[1] === "verify") {
                  return {
                    exitCode: 1,
                    stdout: "",
                    stderr:
                      "host git guard: refusing a git bundle whose hooks directory is overridden\n",
                  };
                }
                return base.run(req);
              },
            };
          },
          startWorker: () => "worker=mock",
          runDeploy: async () => 0,
          waitForChange: () => () => Promise.resolve(),
        });
        const res = yield* Effect.promise(() =>
          receiver.submit(
            {
              repo: "owner/my_app",
              branch: "feat/peer-ship",
              baseBranch: "main",
              headSha: fx.headSha,
              title: "Bundle guard refusal surfacing",
              body: "Closes #1041\n",
              review: { source: "file", log: "OK\n" },
              originEnvironmentId: "env-spoke",
              noStart: true,
              skipPreflight: true,
              bundleBase64: NodeFS.readFileSync(bundlePath).toString("base64"),
            },
            "Spoke",
          ),
        );
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("could not verify git bundle for feat/peer-ship");
        expect(res.stderr).toContain("host git guard");
        expect(res.stderr).not.toContain("missing prerequisite commits");
        expect(seenGitArgs.some((a) => a.includes("fetch") && a.includes("origin"))).toBe(false);
      }),
  );

  it.effect(
    "returns worker=unavailable instead of throwing when detached worker launch fails",
    () =>
      Effect.sync(() => {
        const queueRoot = mkTempDir("t3-peer-worker-unavail-");
        const versionDir = NodePath.join(queueRoot, "versions", "v-test-1");
        NodeFS.mkdirSync(versionDir, { recursive: true });
        const entryPath = NodePath.join(versionDir, "bin.mjs");
        NodeFS.writeFileSync(entryPath, "export {};\n");
        NodeFS.writeFileSync(
          NodePath.join(queueRoot, "versions", "current.json"),
          JSON.stringify({ version: "v-test-1", entryPath, stagedAt: "2026-12-27T00:00:00.000Z" }),
        );
        const status = defaultStartControllerWorker(queueRoot, "linux", "99", {
          launch: () => {
            throw new Error("no trusted host node binary");
          },
        });
        expect(status).toBe("worker=unavailable");
      }),
  );

  it.live.skipIf(
    HostProcess.Platform.defaultValue() !== "linux" &&
      HostProcess.Platform.defaultValue() !== "darwin",
  )(
    "forwards verified threadId from registered shared provider processes through PeerShipQueueProxy",
    () =>
      Effect.gen(function* () {
        const controllerDescriptor = descriptorOf(
          EnvironmentId.make("env-controller-shared-proxy"),
          "Controller",
          { linkShipQueue: true },
        );
        const spokeDescriptor = descriptorOf(EnvironmentId.make("env-spoke-shared-proxy"), "Spoke");
        const queueRoot = mkTempDir("t3-peer-sq-shared-queue-");
        const receivedThreadIds: Array<string | undefined> = [];
        const baseReceiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
          queueRoot,
          startWorker: () => "worker=mock",
        });
        const receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"] = {
          ...baseReceiver,
          submit: async (req) => {
            receivedThreadIds.push(req.threadId);
            return {
              httpStatus: 200,
              exitCode: 0,
              stdout: "job=777\n",
              stderr: "",
            };
          },
        };

        const controller = yield* serveShipQueuePeer(
          controllerDescriptor,
          ShipQueuePeerHttp.layer.pipe(
            Layer.provide(Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, receiver)),
          ),
        );

        const sockPath = mkSockPath("t3sqsp-");
        const trustedRegistry = TrustedProviderRegistry.makeTrustedProviderRegistry();
        const proxyCtx = yield* Layer.build(
          PeerShipQueueProxy.makeProxyLayer({ socketPath: sockPath }).pipe(
            Layer.provideMerge(layerLinkingEnvironment(spokeDescriptor)),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(
              Layer.succeed(TrustedProviderRegistry.TrustedProviderRegistry, trustedRegistry),
            ),
          ),
        );
        const links = Context.get(proxyCtx, PeerLinks.PeerLinks);
        const settings = Context.get(proxyCtx, ServerSettings.ServerSettingsService);
        yield* linkTo(links, controller, "full-access");
        yield* settings.updateSettings({
          plugins: { shipQueue: { controllerPeerId: controllerDescriptor.environmentId } },
        });

        const dir = mkTempDir("t3-peer-sq-shared-sim-");
        const clientScript = NodePath.join(dir, "submit_client.mjs");
        NodeFS.writeFileSync(
          clientScript,
          `import * as net from "node:net";
const sock = process.argv[2];
const c = net.connect(sock);
let buf = "";
let stderr = "";
c.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const ev = JSON.parse(line);
    if (ev.type === "stderr") stderr += ev.data ?? "";
    if (ev.type === "exit") {
      c.end();
      process.stdout.write(JSON.stringify({ ...ev, ...(stderr ? { stderr } : {}) }));
    }
  }
});
c.write(JSON.stringify({
  v: 1,
  op: "submit",
  repo: "owner/app",
  branch: "feat/shared-proxy",
  headSha: "1111111111111111111111111111111111111111",
  title: "Test shared proxy submit",
  body: "Closes #1\\n",
  review: { source: "file", log: "OK\\n" },
  noStart: true,
  skipPreflight: true,
  bundleBase64: "QQ==",
}) + "\\n");
`,
          "utf8",
        );

        const simScript = NodePath.join(dir, "shared_sim.mjs");
        NodeFS.writeFileSync(
          simScript,
          `import * as cp from "node:child_process";
import * as readline from "node:readline";
const client = process.argv[2];
const sock = process.argv[3];
process.stdout.write("READY\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  const env = { ...process.env, T3CODE_THREAD_ID: req.tid };
  const out = cp.execFileSync(process.execPath, [client, sock], { env, encoding: "utf8" });
  process.stdout.write(out.trim() + "\\n");
});
`,
          "utf8",
        );

        const untaggedEnv: NodeJS.ProcessEnv = { ...process.env };
        delete untaggedEnv.T3CODE_THREAD_ID;
        yield* Effect.promise(async () => {
          const sim = NodeChildProcess.spawn(
            process.execPath,
            [simScript, clientScript, sockPath],
            {
              env: untaggedEnv,
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          let simStderr = "";
          sim.stderr.on("data", (chunk: Buffer) => {
            simStderr += chunk.toString("utf8");
          });
          const readLine = (): Promise<string> =>
            new Promise((resolve, reject) => {
              let buf = "";
              const cleanup = () => {
                sim.stdout.off("data", onData);
                sim.off("error", onError);
                sim.off("exit", onExit);
              };
              const onData = (chunk: Buffer) => {
                buf += chunk.toString("utf8");
                const idx = buf.indexOf("\n");
                if (idx !== -1) {
                  cleanup();
                  resolve(buf.slice(0, idx).trim());
                }
              };
              const onError = (err: Error) => {
                cleanup();
                reject(err);
              };
              const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
                cleanup();
                reject(
                  new Error(
                    `shared proxy simulator exited early (code=${code}, signal=${signal}): ${simStderr.trim()}`,
                  ),
                );
              };
              sim.stdout.on("data", onData);
              sim.once("error", onError);
              sim.once("exit", onExit);
            });
          try {
            expect(await readLine()).toBe("READY");
            const ask = async (tid: string) => {
              const linePromise = readLine();
              sim.stdin.write(`${JSON.stringify({ tid })}\n`);
              return JSON.parse(await linePromise) as { type: string; code: number };
            };

            const before = await ask("thread-spoke-shared-agy");
            expect(before).toEqual({ type: "exit", code: 0 });
            expect(receivedThreadIds).toEqual([undefined]);

            const release = trustedRegistry.registerSharedProvider(sim.pid!);
            try {
              const during = await ask("thread-spoke-shared-agy");
              expect(during).toEqual({ type: "exit", code: 0 });
              expect(receivedThreadIds).toEqual([undefined, "thread-spoke-shared-agy"]);
            } finally {
              release();
            }

            const after = await ask("thread-spoke-shared-agy");
            expect(after).toEqual({ type: "exit", code: 0 });
            expect(receivedThreadIds).toEqual([undefined, "thread-spoke-shared-agy", undefined]);
          } finally {
            sim.kill("SIGTERM");
          }
        });
      }).pipe(Effect.scoped),
  );
});
