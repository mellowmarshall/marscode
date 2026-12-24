// oxlint-disable effecttsgo/node-builtin-import -- End-to-end integration tests for PeerLink ship-queue forwarding over real HTTP servers and Unix sockets (no SSH).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE,
  PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE,
  PEER_LINK_SHIP_QUEUE_STATUS_ROUTE,
  PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE,
} from "@t3tools/contracts/peerLink";
import { defaultDeps, runShipQueueCli } from "@t3tools/ship-queue/cli";
import {
  createJob,
  jobReviewPath,
  listJobIds,
  mark,
  readJob,
  readLog,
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
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerShipQueueDeploy from "./PeerShipQueueDeploy.ts";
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
        const primaryCtx = yield* Layer.build(
          PeerShipQueueProxy.makeProxyLayer({
            socketPath,
            shortTimeoutMs: 150,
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
      }),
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
});
