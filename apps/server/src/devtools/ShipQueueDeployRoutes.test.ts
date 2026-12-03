// @effect-diagnostics nodeBuiltinImport:off - Server route and auth tests for Ship Queue deploy prompt endpoints.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import {
  createSignedDeployApprovalEnvelope,
  verifyDeployApproval,
} from "@t3tools/guard-protocol/deploy-approval";
import { generateGuardSigningKeyPair } from "@t3tools/guard-protocol/signing";
import { tempHomeEnv } from "@t3tools/guard-protocol/testing/cli-home";
import { parseShipDeclaration } from "@t3tools/ship-queue/declaration";
import { readRepoDeployState, recordPostMergeDeployState } from "@t3tools/ship-queue/deployState";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as DevtoolsHttp from "./DevtoolsHttp.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import * as JobRegistry from "./jobs/JobRegistry.ts";
import { listShipQueueDeploys, triggerShipQueueDeploy } from "./ShipQueueDeployService.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepoWithConf(confLines: ReadonlyArray<string>): {
  readonly queueRoot: string;
  readonly primary: string;
  readonly sha: string;
} {
  const base = mkTempDir("t3-sq-deploy-route-");
  const queueRoot = NodePath.join(base, "queue");
  const bare = NodePath.join(base, "origin.git");
  const primary = NodePath.join(base, "repo");
  NodeFS.mkdirSync(queueRoot, { recursive: true });
  runGit(base, ["init", "--bare", "--initial-branch=main", bare]);
  runGit(base, ["clone", bare, primary]);
  runGit(primary, ["config", "user.email", "test@example.com"]);
  runGit(primary, ["config", "user.name", "Test Runner"]);

  const conf =
    ["base_ref=origin/main", "ship_repo=demo", "ship_gh_repo=acme/demo", ...confLines].join("\n") +
    "\n";
  NodeFS.writeFileSync(NodePath.join(primary, ".tree-guard.conf"), conf, "utf8");
  NodeFS.mkdirSync(NodePath.join(primary, "scripts", "ship"), { recursive: true });
  const scriptPath = NodePath.join(primary, "scripts", "ship", "ship-steps.sh");
  NodeFS.writeFileSync(scriptPath, "#!/usr/bin/env bash\nexit 0\n", "utf8");
  NodeFS.chmodSync(scriptPath, 0o755);
  runGit(primary, ["add", ".tree-guard.conf", "scripts/ship/ship-steps.sh"]);
  runGit(primary, ["commit", "-m", "init"]);
  runGit(primary, ["push", "-u", "origin", "main"]);
  const sha = runGit(primary, ["rev-parse", "HEAD"]);
  return { queueRoot, primary, sha };
}

function runHttp<E, R>(
  handler: Effect.Effect<
    { readonly status: number; readonly body: unknown },
    E,
    HttpServerRequest.HttpServerRequest | EnvironmentAuth.EnvironmentAuth | R
  >,
  input: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly body?: unknown;
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly subject?: string;
  },
) {
  const request = HttpServerRequest.fromWeb(
    new Request(`http://127.0.0.1${input.url}`, {
      method: input.method,
      ...(input.body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(input.body) }
        : {}),
    }),
  );
  const authLayer = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: "sess-1" as never,
        method: "bearer" as const,
        subject: input.subject ?? "owner-ui",
        scopes: input.scopes,
        expiresAt: "2030-01-01T00:00:00.000Z",
      }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);
  const sessionStoreLayer = Layer.succeed(
    SessionStore.SessionStore,
    {} as unknown as SessionStore.SessionStore["Service"],
  );

  return handler.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(HttpServerRequest.HttpServerRequest, request),
        authLayer,
        sessionStoreLayer,
      ),
    ),
    Effect.match({
      onFailure: (left) => {
        const err = left as { status?: number; message?: string };
        return { status: err.status ?? 403, json: { error: err.message ?? String(err) } };
      },
      onSuccess: (right) => {
        const resp = right as {
          readonly status: number;
          readonly body: { readonly _tag?: string; readonly body?: Uint8Array };
        };
        const text =
          resp.body._tag === "Uint8Array" && resp.body.body
            ? new TextDecoder().decode(resp.body.body)
            : "";
        return {
          status: resp.status,
          json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
        };
      },
    }),
  );
}

describe("Devtools Ship Queue deploy HTTP routes", () => {
  it.effect(
    "lists prompts with prodGuard status, blocks MCP/peer callers, enforces prod-ahead-of-test, and dismisses",
    () =>
      Effect.gen(function* () {
        const { queueRoot, primary, sha } = createRepoWithConf([
          "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
          "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
        ]);
        const decl = parseShipDeclaration(
          NodeFS.readFileSync(NodePath.join(primary, ".tree-guard.conf"), "utf8"),
        );
        recordPostMergeDeployState({
          root: queueRoot,
          repo: "acme/demo",
          primary,
          baseRef: "origin/main",
          baseSha: sha,
          decl,
          jobId: "900",
          pr: 77,
          threadId: "thread-77",
          title: "Add feature",
          postMergeRan: false,
          now: "2026-11-29T18:00:00.000Z",
        });

        const broker = new GuardGrantBroker();
        const registry = JobRegistry.makeJobRegistry({ enableShipBridge: false });
        yield* Effect.addFinalizer(() => Effect.promise(() => registry.dispose()));
        const handler = DevtoolsHttp.makeHandler(broker, registry, undefined, queueRoot);

        const listRes = yield* runHttp(handler, {
          method: "GET",
          url: "/api/devtools/ship-queue/deploys",
          scopes: [AuthOrchestrationReadScope],
        });
        expect(listRes.status).toBe(200);
        const repos = (listRes.json as { repos: Array<Record<string, unknown>> }).repos;
        expect(repos).toHaveLength(1);
        const prompt = repos[0]!.prompt as {
          id: string;
          sha: string;
          prs: number[];
          prodGuard: { allowed: boolean; reason?: string };
        };
        expect(prompt.sha).toBe(sha);
        expect(prompt.prs).toEqual([77]);
        expect(prompt.prodGuard.allowed).toBe(false);
        expect(prompt.prodGuard.reason).toContain("Nothing has been deployed to Test yet");

        const mcpTrigger = yield* runHttp(handler, {
          method: "POST",
          url: "/api/devtools/ship-queue/deploys/trigger",
          body: { repo: "acme/demo", env: "test", sha },
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
          subject: "mcp-agent-1",
        });
        expect(mcpTrigger.status).toBe(403);

        const mcpDismiss = yield* runHttp(handler, {
          method: "POST",
          url: "/api/devtools/ship-queue/deploys/dismiss",
          body: { repo: "acme/demo", promptId: prompt.id },
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
          subject: "peer-link:remote",
        });
        expect(mcpDismiss.status).toBe(403);

        // Auto-deploy routes require owner scopes (reject MCP/peer) and block prod.
        const mcpAutoGet = yield* runHttp(handler, {
          method: "GET",
          url: "/api/devtools/guards/deploy-auto",
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
          subject: "mcp-agent-1",
        });
        expect(mcpAutoGet.status).toBe(403);

        const autoEnableTest = yield* runHttp(handler, {
          method: "POST",
          url: "/api/devtools/guards/deploy-auto",
          body: { repo: "acme/demo", env: "test", enabled: true },
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
        });
        expect(autoEnableTest.status).toBe(200);
        expect(autoEnableTest.json).toMatchObject({
          ok: true,
          rules: [expect.objectContaining({ repo: "acme/demo", env: "test" })],
        });

        const autoRejectProd = yield* runHttp(handler, {
          method: "POST",
          url: "/api/devtools/guards/deploy-auto",
          body: { repo: "acme/demo", env: "prod", enabled: true },
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
        });
        expect(autoRejectProd.status).toBe(400);
        expect(String(autoRejectProd.json.error)).toContain("blocked for prod");

        const autoList = yield* runHttp(handler, {
          method: "GET",
          url: "/api/devtools/guards/deploy-auto",
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
        });
        expect(autoList.status).toBe(200);
        expect(autoList.json).toMatchObject({
          rules: [expect.objectContaining({ repo: "acme/demo", env: "test" })],
        });

        const autoDisableTest = yield* runHttp(handler, {
          method: "POST",
          url: "/api/devtools/guards/deploy-auto",
          body: { repo: "acme/demo", env: "test", enabled: false },
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
        });
        expect(autoDisableTest.status).toBe(200);
        expect(autoDisableTest.json).toMatchObject({ ok: true, rules: [] });

        const blockedProd = yield* runHttp(handler, {
          method: "POST",
          url: "/api/devtools/ship-queue/deploys/trigger",
          body: { repo: "acme/demo", env: "prod", sha },
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
        });
        expect(blockedProd.status).toBe(400);
        expect(String(blockedProd.json.error)).toContain("Nothing has been deployed to Test yet");

        const spawnedCalls: Array<{ env: string; sha: string }> = [];
        const triggerRes = yield* Effect.promise(() =>
          triggerShipQueueDeploy(queueRoot, {
            repo: "acme/demo",
            env: "test",
            sha,
            threadId: "thread-77",
            actor: "bearer:owner-ui",
            spawnDeploy: (spawnInput) => {
              spawnedCalls.push({ env: spawnInput.env, sha: spawnInput.sha });
              return { pid: process.pid };
            },
          }),
        );
        expect(triggerRes.ok).toBe(true);
        expect(spawnedCalls).toEqual([{ env: "test", sha }]);

        const dismissRes = yield* runHttp(handler, {
          method: "POST",
          url: "/api/devtools/ship-queue/deploys/dismiss",
          body: { repo: "acme/demo", promptId: prompt.id },
          scopes: [AuthTerminalOperateScope, AuthAccessWriteScope],
        });
        expect(dismissRes.status).toBe(200);
        expect(dismissRes.json).toMatchObject({ ok: true, dismissed: true });
      }),
  );

  it("spawns a real background deploy child process, writes logs, and updates testSha on completion", async () => {
    const { queueRoot, primary, sha } = createRepoWithConf([
      "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
      "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
    ]);
    const decl = parseShipDeclaration(
      NodeFS.readFileSync(NodePath.join(primary, ".tree-guard.conf"), "utf8"),
    );
    recordPostMergeDeployState({
      root: queueRoot,
      repo: "acme/demo",
      primary,
      baseRef: "origin/main",
      baseSha: sha,
      decl,
      jobId: "950",
      pr: 88,
      threadId: "thread-88",
      title: "Real spawn test",
      postMergeRan: false,
      now: "2026-11-29T18:00:00.000Z",
    });

    const triggered = await triggerShipQueueDeploy(queueRoot, {
      repo: "acme/demo",
      env: "test",
      sha,
      threadId: "thread-88",
      actor: "bearer:owner-ui",
      spawnEnv: tempHomeEnv(),
    });
    expect(triggered.ok).toBe(true);
    const logPath = triggered.data!.logPath;

    await expect
      .poll(
        async () => {
          const listed = await listShipQueueDeploys(queueRoot);
          return listed.repos[0]?.lastRun?.status ?? listed.repos[0]?.activeRun?.status ?? null;
        },
        { timeout: 10_000, interval: 100 },
      )
      .toBe("done");

    const finalState = readRepoDeployState(queueRoot, "acme/demo");
    expect(finalState?.activeRun ?? null).toBeNull();
    expect(finalState?.lastRun?.status).toBe("done");
    expect(finalState?.testSha).toBe(sha);
    expect(NodeFS.existsSync(logPath)).toBe(true);
    expect(NodeFS.readFileSync(logPath, "utf8")).toContain("env=test");
  });

  it("mints an Ed25519 owner deploy approval via GuardGrantBroker, delivers it to the spawned deploy step, and cleans it up", async () => {
    const { queueRoot, primary } = createRepoWithConf([
      "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
      "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
    ]);
    // Override ship-steps.sh to capture the approval file contents during the real deploy run.
    NodeFS.writeFileSync(
      NodePath.join(primary, "scripts", "ship", "ship-steps.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'cp "$SHIP_QUEUE_DEPLOY_APPROVAL_FILE" "${SHIP_QUEUE_STATE}/captured-approval.json"',
        'printf "%s\\n" "$SHIP_QUEUE_DEPLOY_APPROVAL_FILE" > "${SHIP_QUEUE_STATE}/approval-path.txt"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    runGit(primary, ["add", "scripts/ship/ship-steps.sh"]);
    runGit(primary, ["commit", "-q", "-m", "capture deploy approval"]);
    runGit(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    const updatedSha = runGit(primary, ["rev-parse", "HEAD"]);

    const decl = parseShipDeclaration(
      NodeFS.readFileSync(NodePath.join(primary, ".tree-guard.conf"), "utf8"),
    );
    recordPostMergeDeployState({
      root: queueRoot,
      repo: "acme/demo",
      primary,
      baseRef: "origin/main",
      baseSha: updatedSha,
      decl,
      jobId: "960",
      pr: 89,
      threadId: "thread-89",
      title: "Signed deploy approval test",
      postMergeRan: false,
      now: "2026-11-29T18:00:00.000Z",
    });

    const broker = new GuardGrantBroker();
    const triggered = await triggerShipQueueDeploy(queueRoot, {
      repo: "acme/demo",
      env: "both",
      sha: updatedSha,
      threadId: "thread-89",
      actor: "bearer:owner-ui",
      signApproval: (req) => broker.signDeployApproval(req),
      spawnEnv: tempHomeEnv(),
    });
    expect(triggered.ok).toBe(true);
    expect(triggered.data?.approvalId).toMatch(/^t3d_/);

    await expect
      .poll(
        async () => {
          const listed = await listShipQueueDeploys(queueRoot);
          return listed.repos[0]?.lastRun?.status ?? listed.repos[0]?.activeRun?.status ?? null;
        },
        { timeout: 10_000, interval: 100 },
      )
      .toBe("done");

    const capturedPath = NodePath.join(
      queueRoot,
      "repos",
      "acme",
      "demo",
      "captured-approval.json",
    );
    const envelope = JSON.parse(NodeFS.readFileSync(capturedPath, "utf8")) as unknown;
    const verifiedTest = verifyDeployApproval(envelope, broker.publicKeyPem, {
      repo: "acme/demo",
      env: "test",
      commitSha: updatedSha,
    });
    expect(verifiedTest).toMatchObject({
      ok: true,
      payload: {
        approvalId: triggered.data!.approvalId,
        repo: "acme/demo",
        env: "both",
        commitSha: updatedSha,
        threadId: "thread-89",
        approvedBy: "human",
      },
    });
    expect(
      verifyDeployApproval(envelope, broker.publicKeyPem, {
        repo: "acme/demo",
        env: "prod",
        commitSha: updatedSha,
      }).ok,
    ).toBe(true);

    // Managed approval file was removed once the deploy finished.
    const approvalPath = NodeFS.readFileSync(
      NodePath.join(queueRoot, "repos", "acme", "demo", "approval-path.txt"),
      "utf8",
    ).trim();
    expect(NodeFS.existsSync(approvalPath)).toBe(false);

    // Fail-closed 503 when signer refuses, leaving activeRun cleared.
    const failedSign = await triggerShipQueueDeploy(queueRoot, {
      repo: "acme/demo",
      env: "test",
      sha: updatedSha,
      signApproval: () => ({ ok: false, error: "guard signing keypair unavailable" }),
    });
    expect(failedSign).toMatchObject({
      ok: false,
      status: 503,
      error: "guard signing keypair unavailable",
    });
    expect(readRepoDeployState(queueRoot, "acme/demo")?.activeRun ?? null).toBeNull();
  });

  it("real deploy gate step enforces signed deploy approval and refuses missing or forged approvals", async () => {
    const { queueRoot, primary } = createRepoWithConf([
      "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
    ]);
    const broker = new GuardGrantBroker();
    const pubKeyPath = NodePath.join(queueRoot, "broker.pub");
    NodeFS.writeFileSync(pubKeyPath, broker.publicKeyPem, { mode: 0o644 });

    const verifierScript = NodePath.join(primary, "scripts", "ship", "verify-gate.mjs");
    NodeFS.writeFileSync(
      verifierScript,
      [
        'import crypto from "node:crypto";',
        'import fs from "node:fs";',
        'const file = process.env.SHIP_QUEUE_DEPLOY_APPROVAL_FILE || "";',
        'if (!file || !fs.existsSync(file)) { console.error("missing deploy approval"); process.exit(1); }',
        'const env = JSON.parse(fs.readFileSync(file, "utf8"));',
        'const pub = fs.readFileSync(process.argv[2], "utf8");',
        'const bytes = Buffer.from(`marscode-deploy-approval-v1\\n${JSON.stringify(env.payload)}`, "utf8");',
        'const ok = crypto.verify(null, bytes, pub, Buffer.from(env.signature, "base64"));',
        'if (!ok || env.payload.repo !== "acme/demo" || env.payload.commitSha !== process.env.SHIP_QUEUE_DEPLOY_SHA) {',
        '  console.error("forged or mismatched deploy approval");',
        "  process.exit(1);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    NodeFS.writeFileSync(
      NodePath.join(primary, "scripts", "ship", "ship-steps.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `exec ${JSON.stringify(process.execPath)} "$SHIP_QUEUE_DEPLOY_TREE/scripts/ship/verify-gate.mjs" ${JSON.stringify(pubKeyPath)}`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    runGit(primary, ["add", "scripts/ship/verify-gate.mjs", "scripts/ship/ship-steps.sh"]);
    runGit(primary, ["commit", "-q", "-m", "require signed deploy approval"]);
    runGit(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    const gatedSha = runGit(primary, ["rev-parse", "HEAD"]);
    const decl = parseShipDeclaration(
      NodeFS.readFileSync(NodePath.join(primary, ".tree-guard.conf"), "utf8"),
    );
    recordPostMergeDeployState({
      root: queueRoot,
      repo: "acme/demo",
      primary,
      baseRef: "origin/main",
      baseSha: gatedSha,
      decl,
      jobId: "970",
      pr: 90,
      threadId: "thread-90",
      title: "Gate enforcement test",
      postMergeRan: false,
      now: "2026-11-29T18:00:00.000Z",
    });

    // 1. Missing approval fails the deploy step and does NOT advance testSha.
    const noApproval = await triggerShipQueueDeploy(queueRoot, {
      repo: "acme/demo",
      env: "test",
      sha: gatedSha,
      spawnEnv: tempHomeEnv(),
    });
    expect(noApproval.ok).toBe(true);
    await expect
      .poll(async () => (await listShipQueueDeploys(queueRoot)).repos[0]?.lastRun?.status ?? null, {
        timeout: 10_000,
        interval: 100,
      })
      .toBe("failed");
    expect(readRepoDeployState(queueRoot, "acme/demo")?.testSha).toBeUndefined();

    // 2. Forged approval signed by another key fails the deploy step and does NOT advance testSha.
    const attackerPair = generateGuardSigningKeyPair();
    const forgedRes = await triggerShipQueueDeploy(queueRoot, {
      repo: "acme/demo",
      env: "test",
      sha: gatedSha,
      signApproval: (req) =>
        createSignedDeployApprovalEnvelope({ ...req, privateKeyPem: attackerPair.privateKeyPem }),
      spawnEnv: tempHomeEnv(),
    });
    expect(forgedRes.ok).toBe(true);
    await expect
      .poll(
        async () => {
          const r = (await listShipQueueDeploys(queueRoot)).repos[0]?.lastRun;
          return r && r.runId === forgedRes.data?.runId ? r.status : null;
        },
        { timeout: 10_000, interval: 100 },
      )
      .toBe("failed");
    expect(readRepoDeployState(queueRoot, "acme/demo")?.testSha).toBeUndefined();

    // 3. Broker-signed owner approval passes the gate and advances testSha.
    const validRes = await triggerShipQueueDeploy(queueRoot, {
      repo: "acme/demo",
      env: "test",
      sha: gatedSha,
      signApproval: (req) => broker.signDeployApproval(req),
      spawnEnv: tempHomeEnv(),
    });
    expect(validRes.ok).toBe(true);
    await expect
      .poll(
        async () => {
          const r = (await listShipQueueDeploys(queueRoot)).repos[0]?.lastRun;
          return r && r.runId === validRes.data?.runId ? r.status : null;
        },
        { timeout: 10_000, interval: 100 },
      )
      .toBe("done");
    expect(readRepoDeployState(queueRoot, "acme/demo")?.testSha).toBe(gatedSha);
  });
});
