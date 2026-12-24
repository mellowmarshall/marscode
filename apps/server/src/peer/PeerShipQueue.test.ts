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
  PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE,
} from "@t3tools/contracts/peerLink";
import { defaultDeps, runShipQueueCli } from "@t3tools/ship-queue/cli";
import {
  createJob,
  jobReviewPath,
  mark,
  readJob,
  readLog,
  updateJob,
  writeRegistration,
} from "@t3tools/ship-queue/jobStore";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
          waitForChange: (_root, _id, signal) => () =>
            new Promise<void>((resolve) => {
              if (signal?.aborted) {
                resolve();
                return;
              }
              const onAbort = () => resolve();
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

        // 4b. WATCH abort cleanly disconnects without writing a spurious QUIET marker.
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
        const abortRes = yield* Effect.promise(() =>
          runCli(["watch", openJob.id], {
            deps: { root: fx.spokeQueue },
            forwardSocketPath: socketPath,
            signal: AbortSignal.abort(),
          }),
        );
        expect(abortRes.code).toBe(130);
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
