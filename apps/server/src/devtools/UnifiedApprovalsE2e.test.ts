// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Real live-socket E2E test across GuardGrantBroker, host-guards CLI, and guard-protocol client.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { requestGuardGrant } from "@t3tools/guard-protocol/client";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runHostGuardCli } from "../../../../packages/host-guards/src/cli.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function initTempGitRepo(dir: string, remoteUrl = "git@github.com:example-org/example-app.git") {
  NodeChildProcess.spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  NodeChildProcess.spawnSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  NodeChildProcess.spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  NodeChildProcess.spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
  NodeFS.writeFileSync(
    NodePath.join(dir, "fleet-shape.json"),
    JSON.stringify(
      {
        services: {
          web: { fly_app: "app-web", deploy_drill: "scripts/deploy.sh" },
          worker: { fly_app: "app-worker", deploy_drill: "scripts/deploy.sh" },
          admin: { fly_app: "app-admin", deploy_drill: "scripts/deploy.sh" },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "# demo\n", "utf8");
  NodeChildProcess.spawnSync("git", ["add", "README.md", "fleet-shape.json"], { cwd: dir });
  NodeChildProcess.spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("Unified Approvals real Unix-socket E2E", () => {
  it("allows read-only cloud commands with 0 prompts, collapses 10+ multi-app deploys into 1 scoped 30m task grant, revokes cleanly, and suppresses Tier-1 modals", async () => {
    const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-e2e-")));
    tmpDirs.push(dir);
    const repoDir = NodePath.join(dir, "repo");
    const homeDir = NodePath.join(dir, "home");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.mkdirSync(homeDir, { recursive: true });
    initTempGitRepo(repoDir);

    const socketPath = NodePath.join(dir, "guard.sock");
    const pendingEvents: Array<{ readonly requestId: string; readonly guard: string }> = [];
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        peerPid: process.pid,
        threadId: "thread-e2e-deploy",
      }),
    });
    broker.subscribe((ev) => {
      if (ev.type === "pending_added") {
        pendingEvents.push({ requestId: ev.request.requestId, guard: ev.request.guard });
      }
    });
    await broker.start("linux");

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      HOST_GUARDS_TEST: "1",
      T3CODE_THREAD_ID: "thread-e2e-deploy",
      T3_AGENT_SESSION: "1",
      T3_GUARD_TIMEOUT_SECONDS: "1",
    };

    const configPath = NodePath.join(dir, "host-guards.json");
    NodeFS.writeFileSync(
      configPath,
      JSON.stringify(
        {
          orgs: ["example-org"],
          cloudCliPolicy: {
            blockDirectFlyDeploy: true,
            blockDirectFlySecrets: true,
          },
          protectedApps: [
            { name: "app-web", deployDrills: ["scripts/deploy.sh"] },
            { name: "app-worker", deployDrills: ["scripts/deploy.sh"] },
            { name: "app-admin", deployDrills: ["scripts/deploy.sh"] },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const runCli = async (
      args: ReadonlyArray<string>,
      extraEnv: NodeJS.ProcessEnv = {},
    ): Promise<{ readonly code: number; readonly out: string; readonly err: string }> => {
      let out = "";
      let err = "";
      const code = await runHostGuardCli(args, {
        cwd: repoDir,
        env: { ...baseEnv, ...extraEnv },
        configPath,
        socketPath,
        allowTestOverride: true,
        allowEnvThreadId: true,
        testMode: true,
        out: (s) => {
          out += s;
        },
        err: (s) => {
          err += s;
        },
      });
      return { code, out, err };
    };

    try {
      // 1. Read-only cloud & release commands: 0 prompts, immediate exit 0.
      const readOnlyCommands: ReadonlyArray<ReadonlyArray<string>> = [
        ["cloud-check", "--", "fly", "list"],
        ["cloud-check", "--", "fly", "-j", "m", "ls"],
        ["cloud-check", "--", "fly", "machines", "list", "-a", "app-web", "--json"],
        ["cloud-check", "--", "fly", "apps", "list"],
        ["cloud-check", "--", "fly", "secrets", "list", "-a", "app-web"],
        ["cloud-check", "--", "doppler", "secrets", "--json"],
        ["release-check", "--", "--profile", "prod", "build:list"],
      ];
      for (const cmd of readOnlyCommands) {
        const res = await runCli(cmd);
        expect(res.code, `expected 0 for ${cmd.join(" ")}: ${res.err}`).toBe(0);
      }
      expect(pendingEvents).toHaveLength(0);

      // 2. Without a grant, mutating protected fly deploy IS refused (exit 2).
      const beforeGrant = await runCli(["cloud-check", "--", "fly", "deploy", "-a", "app-web"], {
        T3_GUARD_NO_PROMPT: "1",
      });
      expect(beforeGrant.code).toBe(2);
      expect(beforeGrant.err).toContain("app-web");
      // Cancel any modal queued by beforeGrant before the task-grant section.
      for (const ev of pendingEvents.splice(0)) {
        broker.resolveRequest(ev.requestId, { decision: "deny", reason: "test pre-check" });
      }

      // 3. Request ONE scoped 30m task grant covering fly-deploy, cloud-cli, and release-guard.
      const queued = await requestGuardGrant({
        guard: "task",
        command: ["marscode-guard", "task-grant", "example-org/example-app"],
        cwd: repoDir,
        refusal: "Multi-app deploy task",
        proposedReason: "Deploy web, worker, and admin apps",
        task: {
          repo: "example-org/example-app",
          capabilities: ["fly-deploy", "cloud-cli", "release-guard"],
          targets: ["app-web", "app-worker", "app-admin"],
          env: "test",
          summary: "Deploy example-app services",
          ttlMs: 30 * 60_000,
        },
        wait: false,
        socketPath,
      });
      expect(queued.ok).toBe(true);
      expect(pendingEvents).toHaveLength(1);
      const taskReqId = pendingEvents[0]!.requestId;

      const approved = broker.resolveRequest(taskReqId, {
        decision: "approve",
        scope: "task",
        reason: "Approved once for entire deploy",
      });
      expect(approved.found).toBe(true);
      expect(approved.grantId).toMatch(/^t3t_/);

      // 4. Run 10 mutating multi-app deploy/secrets/machines commands: ZERO additional prompts!
      const deployCommands: ReadonlyArray<ReadonlyArray<string>> = [
        ["cloud-check", "--", "fly", "deploy", "-a", "app-web"],
        ["cloud-check", "--", "fly", "deploy", "-a", "app-worker"],
        ["cloud-check", "--", "fly", "deploy", "-a", "app-admin"],
        ["cloud-check", "--", "fly", "scale", "count", "2", "-a", "app-web"],
        ["cloud-check", "--", "fly", "secrets", "set", "FOO=bar", "-a", "app-web"],
        ["cloud-check", "--", "fly", "secrets", "set", "BAR=baz", "-a", "app-worker"],
        ["cloud-check", "--", "fly", "machines", "restart", "abc", "-a", "app-web"],
        ["cloud-check", "--", "fly", "machines", "restart", "def", "-a", "app-worker"],
        ["cloud-check", "--", "fly", "deploy", "-a", "app-web", "--ha=false"],
        ["cloud-check", "--", "fly", "deploy", "-a", "app-admin", "--ha=false"],
      ];
      for (const cmd of deployCommands) {
        const res = await runCli(cmd);
        expect(res.code, `expected task-grant pass for ${cmd.join(" ")}: ${res.err}`).toBe(0);
      }
      // Still ONLY the single task-grant modal!
      expect(pendingEvents).toHaveLength(1);

      // 5. Revoke task grant -> the very next deploy command is immediately refused (exit 2)!
      expect(await broker.revokeGrant(approved.grantId!)).toBe(true);
      const afterRevoke = await runCli(["cloud-check", "--", "fly", "deploy", "-a", "app-web"], {
        T3_GUARD_NO_PROMPT: "1",
      });
      expect(afterRevoke.code).toBe(2);

      // 6. Tier-1 self-fix refusals (git --no-verify) NEVER open an owner modal for agents.
      const countBeforeTier1 = pendingEvents.length;
      const tier1 = await runCli(["git-check", "--", "commit", "--no-verify", "-m", "skip"]);
      expect(tier1.code).toBe(2);
      expect(pendingEvents).toHaveLength(countBeforeTier1);

      const brokenFly = await runCli(
        ["cloud-check", "--", "fly", "deploy", "-a", "app-web", "-c", "missing/fly.toml"],
        { HOST_GUARD_OVERRIDE: "Attempt deploy with broken config path" },
      );
      expect(brokenFly.code).toBe(2);
      expect(brokenFly.err).toContain("host cloud preflight");
      expect(pendingEvents).toHaveLength(countBeforeTier1);

      const brokenEas = await runCli(["release-check", "--", "project:init", "--non-interactive"], {
        HOST_GUARD_OVERRIDE: "Attempt eas init before creating local config",
      });
      expect(brokenEas.code).toBe(2);
      expect(brokenEas.err).toContain("host release preflight");
      expect(pendingEvents).toHaveLength(countBeforeTier1);
    } finally {
      await broker.close();
    }
  });
});
