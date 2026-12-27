// oxlint-disable effecttsgo/node-builtin-import -- End-to-end tests for on-demand controller repo cloning and PeerLink CI worker discovery, bundle transfer, and isolated execution.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PEER_LINK_SHIP_QUEUE_CI_PROBE_ROUTE,
  PEER_LINK_SHIP_QUEUE_CI_RUN_ROUTE,
} from "@t3tools/contracts/peerLink";
import { discoverPeerLinkCiHosts } from "@t3tools/ship-queue/ciPeerDiscovery";
import { runPeerLinkCi } from "@t3tools/ship-queue/ciRemotePeer";
import { defaultDeps } from "@t3tools/ship-queue/cli";
import { parseShipDeclaration } from "@t3tools/ship-queue/declaration";
import { readRegistration } from "@t3tools/ship-queue/jobStore";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Toolkit from "effect/ai/Toolkit";

import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import { boundPeerStepEvent } from "./PeerShipQueueCiPrep.ts";
import { loadOrSynthesizeCiManifest } from "./PeerShipQueueCiProbe.ts";
import { PeerCiConcurrencyGate } from "./PeerShipQueueCiRunner.ts";
import * as PeerShipQueueProxy from "./PeerShipQueueProxy.ts";
import * as PeerShipQueueReceiver from "./PeerShipQueueReceiver.ts";
import * as ShipQueuePeerHttp from "./shipQueueHttp.ts";

const cleanupDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createSampleRepo(root: string): {
  readonly originBare: string;
  readonly worktree: string;
  readonly baseSha: string;
  readonly tipSha: string;
} {
  const originBare = NodePath.join(root, "origin.git");
  const worktree = NodePath.join(root, "dev-wt");
  NodeFS.mkdirSync(originBare, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(worktree, "scripts"), { recursive: true });
  runGit(originBare, ["init", "--bare", "-b", "main"]);
  runGit(worktree, ["init", "-b", "main"]);
  NodeFS.writeFileSync(
    NodePath.join(worktree, ".ship-queue.conf"),
    "base_ref=origin/main\nship_repo=sample-app\nship_gh_repo=acme/sample-app\nship_ci=scripts/ci.sh\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(worktree, "scripts", "ci.sh"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "test -f feature.txt",
      'echo "peer-ci-verified:$(cat feature.txt)"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(NodePath.join(worktree, "README.md"), "base\n");
  NodeFS.writeFileSync(NodePath.join(worktree, ".gitignore"), "ro-test-dir/\n");
  runGit(worktree, ["add", "."]);
  runGit(worktree, ["commit", "-m", "initial base"]);
  const baseSha = runGit(worktree, ["rev-parse", "HEAD"]);
  runGit(worktree, ["remote", "add", "origin", originBare]);
  runGit(worktree, ["push", "-u", "origin", "main"]);

  runGit(worktree, ["checkout", "-b", "feat/peer-ci-demo"]);
  NodeFS.writeFileSync(NodePath.join(worktree, "feature.txt"), "hello-from-bundle\n");
  // Modify scripts/ci.sh in the PR commit and create a chmod-0555 dir during CI to verify
  // stepTree executes tipSha (not ontoSha) and read-only dirs clean up without wedging slots.
  NodeFS.writeFileSync(
    NodePath.join(worktree, "scripts", "ci.sh"),
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "test -f feature.txt",
      "git --version >/dev/null",
      'case "$SHIP_QUEUE_BASE_REF" in refs/ci/*/base-*) ;; *) echo "non-isolated baseRef: $SHIP_QUEUE_BASE_REF" >&2; exit 1 ;; esac',
      'test "$(git rev-parse "$SHIP_QUEUE_BASE_REF")" = "$SHIP_QUEUE_ONTO"',
      'test -d "$SHIP_QUEUE_DATA_ROOT/cache/peer-demo"',
      "mkdir -p ro-test-dir && echo locked > ro-test-dir/file.txt && chmod 0555 ro-test-dir",
      'echo "peer-ci-tip-script:$(cat feature.txt)"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  runGit(worktree, ["add", "."]);
  runGit(worktree, ["commit", "-m", "add feature and update ci script"]);
  const tipSha = runGit(worktree, ["rev-parse", "HEAD"]);
  return { originBare, worktree, baseSha, tipSha };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    NodeFS.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PeerShipQueue on-demand clone & PeerLink CI worker", () => {
  it.live(
    "clones unregistered repo on controller submit, discovers spoke CI worker over PeerLink, transfers worktree bundle, runs CI, and rejects non-full-access/Origin callers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const root = mkTempDir("t3-peer-ci-e2e-");
          const { originBare, worktree, baseSha, tipSha } = createSampleRepo(root);

          // 1. Controller-side on-demand clone when repo is not yet registered
          const controllerQueue = NodePath.join(root, "ctrl-queue");
          const controllerHome = NodePath.join(root, "ctrl-home");
          NodeFS.mkdirSync(controllerQueue, { recursive: true });
          NodeFS.mkdirSync(controllerHome, { recursive: true });
          const bundlePath = NodePath.join(root, "submit.bundle");
          runGit(worktree, [
            "bundle",
            "create",
            bundlePath,
            "refs/heads/feat/peer-ci-demo",
            `^${baseSha}`,
          ]);
          const submitBundleB64 = NodeFS.readFileSync(bundlePath).toString("base64");

          const ctrlReceiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
            queueRoot: controllerQueue,
            homeDir: controllerHome,
            cloneUrlOverride: originBare,
            startWorker: () => "worker=test",
          });
          const submitRes = yield* Effect.promise(() =>
            ctrlReceiver.submit(
              {
                repo: "acme/sample-app",
                branch: "feat/peer-ci-demo",
                baseBranch: "main",
                headSha: tipSha,
                title: "feat: demo on-demand clone",
                body: "Closes #1\n\nDemo PR body.\n",
                review: { source: "body", log: "APPROVE" },
                originEnvironmentId: "env-spoke-1",
                noStart: true,
                skipPreflight: true,
                bundleBase64: submitBundleB64,
              },
              "Spoke",
            ),
          );
          expect(submitRes.httpStatus).toBe(200);
          expect(submitRes.exitCode).toBe(0);
          expect(readRegistration(controllerQueue, "acme/sample-app")?.primary).toBe(
            NodePath.join(controllerHome, "Dev", "sample-app"),
          );

          // 2. Spoke T3 server acting as a PeerLink CI worker (even WITH controllerPeerId set and NO local repo checkout!)
          const spokeQueue = NodePath.join(root, "spoke-queue");
          const spokeHome = NodePath.join(root, "spoke-home");
          NodeFS.mkdirSync(spokeQueue, { recursive: true });
          NodeFS.mkdirSync(spokeHome, { recursive: true });
          // Pre-existing developer checkout under ~/Dev/sample-app on the spoke must NEVER be mutated by PeerLink CI.
          const spokeDevRepo = NodePath.join(spokeHome, "Dev", "sample-app");
          NodeFS.mkdirSync(spokeDevRepo, { recursive: true });
          runGit(spokeDevRepo, ["init", "-b", "main"]);
          NodeFS.writeFileSync(NodePath.join(spokeDevRepo, "dev.txt"), "developer-local\n");
          runGit(spokeDevRepo, ["add", "."]);
          runGit(spokeDevRepo, ["commit", "-m", "local dev commit"]);
          const spokeDevMainBefore = runGit(spokeDevRepo, ["rev-parse", "refs/heads/main"]);

          const spokeDescriptor = descriptorOf("env-spoke-ci", "Spoke CI Worker", {
            linkShipQueue: true,
            linkShipQueueCi: true,
          });
          const controllerDescriptor = descriptorOf("env-ctrl", "Controller", {
            linkShipQueue: true,
            linkShipQueueCi: true,
          });

          const spokeReceiver = PeerShipQueueReceiver.makePeerShipQueueReceiver({
            queueRoot: spokeQueue,
            homeDir: spokeHome,
            manifestPath: NodePath.join(root, "nonexistent-ci-hosts.json"),
            cloneUrlOverride: NodePath.join(root, "offline-origin.git"),
          });
          const spokeRoutes = ShipQueuePeerHttp.layer.pipe(
            Layer.provide(
              Layer.succeed(PeerShipQueueReceiver.PeerShipQueueReceiver, spokeReceiver),
            ),
          );
          const httpServerCtx = yield* Layer.build(NodeHttpServer.layerTest);
          const spokePeer = yield* servePeer(
            spokeDescriptor,
            Toolkit.make().toLayer({}),
            spokeRoutes,
          ).pipe(Effect.provide(Layer.succeedContext(httpServerCtx)));

          // Configure spoke as forwarding to controller -> CI routes MUST STILL be admitted!
          yield* spokePeer.settings.updateSettings({
            plugins: {
              shipQueue: {
                enabled: true,
                controllerPeerId: EnvironmentId.make(controllerDescriptor.environmentId),
              },
            },
          });

          // Link controller -> spoke (full-access) plus a hung/offline peer (verifies H5: one dead peer never blinds online peers)
          const ctrlBase = yield* Layer.build(layerLinkingEnvironment(controllerDescriptor));
          const ctrlLinks = Context.get(ctrlBase, PeerLinks.PeerLinks);
          yield* linkTo(ctrlLinks, spokePeer, "full-access");
          const deadPeerDescriptor = descriptorOf("env-dead-ci", "Dead CI Worker", {
            linkShipQueue: true,
            linkShipQueueCi: true,
          });
          const deadHttpServerCtx = yield* Layer.build(NodeHttpServer.layerTest);
          const deadPeer = yield* servePeer(deadPeerDescriptor, Toolkit.make().toLayer({})).pipe(
            Effect.provide(Layer.succeedContext(deadHttpServerCtx)),
          );
          yield* linkTo(ctrlLinks, deadPeer, "full-access");
          const hangServer = NodeHttp.createServer(() => {
            // Intentionally never responds to simulate a hung offline peer.
          });
          yield* Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  hangServer.listen(0, "127.0.0.1", () => resolve());
                }),
            ),
            () =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    hangServer.closeAllConnections?.();
                    hangServer.close(() => resolve());
                  }),
              ),
          );
          const hangAddr = hangServer.address();
          expect(hangAddr && typeof hangAddr === "object").toBe(true);
          const hangPort = hangAddr && typeof hangAddr === "object" ? hangAddr.port : 0;
          const ctrlSql = Context.get(ctrlBase, SqlClient.SqlClient);
          yield* ctrlSql`
            UPDATE peer_environment_links
            SET urls_json = ${JSON.stringify([`http://127.0.0.1:${hangPort}`])}
            WHERE environment_id = ${deadPeerDescriptor.environmentId}
          `;
          // Also verify concurrency gate bounds and releases cleanly
          const gate = new PeerCiConcurrencyGate(1);
          const first = gate.tryAcquire();
          expect(first).not.toBeNull();
          expect(gate.tryAcquire()).toBeNull();
          first?.();
          const second = gate.tryAcquire();
          expect(second).not.toBeNull();
          second?.();

          // Verify loadOrSynthesizeCiManifest fails closed on an existing ci-hosts.json with out-of-range ipc_factor
          const badManifestPath = NodePath.join(root, "invalid-ipc-hosts.json");
          NodeFS.writeFileSync(
            badManifestPath,
            JSON.stringify({
              schema: 1,
              hosts: [
                { name: "bad-peer", ssh: null, role: "ci", data_root: "/data", ipc_factor: 99 },
              ],
              toolchain: {},
            }),
          );
          expect(() =>
            loadOrSynthesizeCiManifest({ homeDir: spokeHome, manifestPath: badManifestPath }),
          ).toThrow(/ipc_factor/);

          // Verify boundPeerStepEvent stays strictly below 1.5 MiB and retains both head and tail
          const heavyEvent = boundPeerStepEvent({
            name: "ship_ci",
            exitCode: 0,
            stdout: `HEAD_MARKER\n${'"\\'.repeat(400_000)}\nTAIL_MARKER`,
            stderr: '"\n'.repeat(400_000),
            durationMs: 12,
          });
          expect(Buffer.byteLength(JSON.stringify(heavyEvent), "utf8")).toBeLessThanOrEqual(
            1_500_000,
          );
          expect(heavyEvent.stdout).toContain("HEAD_MARKER");
          expect(heavyEvent.stdout).toContain("TAIL_MARKER");

          const sockDir = NodePath.join(root, "sock");
          NodeFS.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
          const socketPath = NodePath.join(sockDir, "forward.sock");
          yield* Layer.build(
            PeerShipQueueProxy.makeProxyLayer({
              socketPath,
              listen: true,
            }).pipe(
              Layer.provide(Layer.succeedContext(ctrlBase)),
              Layer.provide(FetchHttpClient.layer),
            ),
          );

          // 3. Discover spoke CI worker via local proxy socket (`op: "ci_peers"`) even with a hung peer linked
          const discovered = yield* Effect.promise(() =>
            discoverPeerLinkCiHosts({
              socketPath,
              env: { ...process.env, HOST_GUARDS_TEST: "1" },
              allowTestOverride: true,
              timeoutMs: 8_500,
            }),
          );
          expect(discovered.peers).toHaveLength(1);
          expect(discovered.peers[0]!.environmentId).toBe(spokeDescriptor.environmentId);
          expect(discovered.peers[0]!.cpus).toBeGreaterThanOrEqual(1);
          expect(discovered.peers[0]!.tools.__arch).toBeTruthy();

          // 4. Execute CI over PeerLink (`op: "ci_run"`) -> spoke bootstraps missing repo on demand,
          // requests full bundle automatically, creates isolated worktree, runs scripts/ci.sh, and returns passProof!
          const stepOutputs: Array<{
            readonly name: string;
            readonly exitCode: number;
            readonly stdout: string;
          }> = [];
          const logs: string[] = [];
          const decl = parseShipDeclaration(
            "base_ref=origin/main\nship_repo=sample-app\nship_gh_repo=acme/sample-app\nship_ci=scripts/ci.sh\nship_ci_tool=node\nship_ci_path=cache/peer-demo\n",
          );
          const deps = defaultDeps(controllerQueue);
          const ciRes = yield* Effect.promise(() =>
            runPeerLinkCi({
              host: {
                name: "spoke-ci",
                ssh: null,
                peerEnvironmentId: spokeDescriptor.environmentId,
                role: "ci",
                data_root: discovered.peers[0]!.dataRoot,
              },
              decl,
              ctx: {
                jobId: "job-peer-ci-1",
                repo: "sample-app",
                primary: worktree,
                worktree,
                branch: "feat/peer-ci-demo",
                baseRef: "origin/main",
                baseSha,
                ontoSha: baseSha,
                tipSha,
                ghRepo: "acme/sample-app",
                queueRoot: controllerQueue,
                stepTree: worktree,
                dataRoot: controllerQueue,
              },
              body: "Closes #1\n",
              steps: [
                {
                  name: "ship_ci",
                  cmdline: "scripts/ci.sh",
                  withholdSecrets: false,
                  timeoutMs: 90 * 60_000,
                },
              ],
              secrets: {},
              includePassProof: true,
              run: deps.run,
              log: (text) => logs.push(text),
              onStep: (step, res) => {
                stepOutputs.push({ name: step.name, exitCode: res.exitCode, stdout: res.stdout });
                return res.exitCode === 0;
              },
              socketPath,
              env: { ...process.env, HOST_GUARDS_TEST: "1" },
              allowTestOverride: true,
            }),
          );
          expect(ciRes.kind).toBe("ran");
          expect(stepOutputs).toHaveLength(1);
          expect(stepOutputs[0]!.exitCode).toBe(0);
          expect(stepOutputs[0]!.stdout).toContain("peer-ci-tip-script:hello-from-bundle");
          if (ciRes.kind === "ran") {
            expect(ciRes.passProof?.head).toBe(tipSha);
            expect(ciRes.passProof?.clean).toBe(true);
            expect(Object.keys(ciRes.passProof?.tools ?? {}).length).toBeGreaterThan(0);
          }
          // Spoke developer checkout under ~/Dev/sample-app and local spokeQueue/jobs were untouched
          expect(runGit(spokeDevRepo, ["rev-parse", "refs/heads/main"])).toBe(spokeDevMainBefore);
          expect(NodeFS.existsSync(NodePath.join(spokeQueue, "jobs", "job-peer-ci-1"))).toBe(false);
          // Read-only 0555 worktree directory was cleaned up completely
          const peerCiWorkBase = NodePath.join(
            discovered.peers[0]!.dataRoot,
            "peer-ci",
            "acme_sample-app",
          );
          if (NodeFS.existsSync(peerCiWorkBase)) {
            expect(NodeFS.readdirSync(peerCiWorkBase)).toEqual([]);
          }

          // 5. Security: reject browser Origin requests (403) and non-full-access links (403) on ci-probe & ci-run
          const httpClient = yield* Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer);
          const resolvedFull = yield* ctrlLinks.resolve(
            EnvironmentId.make(spokeDescriptor.environmentId),
          );
          const originRes = yield* Effect.scoped(
            httpClient.execute(
              HttpClientRequest.post(
                `${resolvedFull.url}${PEER_LINK_SHIP_QUEUE_CI_PROBE_ROUTE}`,
              ).pipe(
                HttpClientRequest.bearerToken(resolvedFull.token),
                HttpClientRequest.setHeader("origin", "https://evil.example"),
                HttpClientRequest.setHeader("content-type", "application/json"),
                HttpClientRequest.setBody(HttpBody.text("{}", "application/json")),
              ),
            ),
          );
          expect(originRes.status).toBe(403);

          const autoBase = yield* Layer.build(
            layerLinkingEnvironment(descriptorOf("env-auto-caller", "Auto Caller")),
          );
          const autoLinks = Context.get(autoBase, PeerLinks.PeerLinks);
          yield* linkTo(autoLinks, spokePeer, "auto");
          const resolvedAuto = yield* autoLinks.resolve(
            EnvironmentId.make(spokeDescriptor.environmentId),
          );
          const autoProbeRes = yield* Effect.scoped(
            httpClient.execute(
              HttpClientRequest.post(
                `${resolvedAuto.url}${PEER_LINK_SHIP_QUEUE_CI_PROBE_ROUTE}`,
              ).pipe(
                HttpClientRequest.bearerToken(resolvedAuto.token),
                HttpClientRequest.setHeader("content-type", "application/json"),
                HttpClientRequest.setBody(HttpBody.text("{}", "application/json")),
              ),
            ),
          );
          expect(autoProbeRes.status).toBe(403);

          const autoRunRes = yield* Effect.scoped(
            httpClient.execute(
              HttpClientRequest.post(
                `${resolvedAuto.url}${PEER_LINK_SHIP_QUEUE_CI_RUN_ROUTE}`,
              ).pipe(
                HttpClientRequest.bearerToken(resolvedAuto.token),
                HttpClientRequest.setHeader("content-type", "application/json"),
                HttpClientRequest.setBody(HttpBody.text("{}", "application/json")),
              ),
            ),
          );
          expect(autoRunRes.status).toBe(403);

          const badRefRes = yield* Effect.scoped(
            httpClient.execute(
              HttpClientRequest.post(
                `${resolvedFull.url}${PEER_LINK_SHIP_QUEUE_CI_RUN_ROUTE}`,
              ).pipe(
                HttpClientRequest.bearerToken(resolvedFull.token),
                HttpClientRequest.setHeader("content-type", "application/json"),
                HttpClientRequest.setBody(
                  HttpBody.text(
                    JSON.stringify({
                      jobId: "job-bad-ref",
                      repo: "acme/sample-app",
                      repoName: "sample-app",
                      branch: "feat/peer-ci-demo",
                      baseRef: "refs/heads/main",
                      baseSha,
                      ontoSha: baseSha,
                      tipSha,
                      bundleBase64: submitBundleB64,
                      body: "",
                      steps: [],
                      secrets: {},
                      ciEvidence: [],
                      passExcludes: [],
                      ciTools: [],
                      ciServices: [],
                    }),
                    "application/json",
                  ),
                ),
              ),
            ),
          );
          expect(badRefRes.status).toBe(400);

          const badSecretRes = yield* Effect.scoped(
            httpClient.execute(
              HttpClientRequest.post(
                `${resolvedFull.url}${PEER_LINK_SHIP_QUEUE_CI_RUN_ROUTE}`,
              ).pipe(
                HttpClientRequest.bearerToken(resolvedFull.token),
                HttpClientRequest.setHeader("content-type", "application/json"),
                HttpClientRequest.setBody(
                  HttpBody.text(
                    JSON.stringify({
                      jobId: "job-bad-secret",
                      repo: "acme/sample-app",
                      repoName: "sample-app",
                      branch: "feat/peer-ci-demo",
                      baseRef: "origin/main",
                      baseSha,
                      ontoSha: baseSha,
                      tipSha,
                      bundleBase64: submitBundleB64,
                      body: "",
                      steps: [],
                      secrets: { LD_PRELOAD: "/tmp/evil.so" },
                      ciEvidence: [],
                      passExcludes: [],
                      ciTools: [],
                      ciServices: [],
                    }),
                    "application/json",
                  ),
                ),
              ),
            ),
          );
          expect(badSecretRes.status).toBe(400);
        }),
      ),
  );
});
