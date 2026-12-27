// oxlint-disable effecttsgo/node-builtin-import -- Unit tests for ship-queue CLI PeerLink forwarding client, bundle creation, fail-closed checks, and local pass-through.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { inspectConfiguredControllerPeer } from "@t3tools/guard-protocol/ship-queue-controller-state";
import {
  forwardShipQueueCommand,
  resolveShipQueueForwardSocketPath,
  type ShipQueueForwardEvent,
  type ShipQueueForwardRequest,
} from "@t3tools/guard-protocol/ship-queue-forward";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runShipQueueCli } from "./cli.ts";
import { createJob } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";

const cleanupDirs: string[] = [];
const cleanupServers: NodeNet.Server[] = [];
const cleanupSockets = new Set<NodeNet.Socket>();

afterEach(async () => {
  for (const socket of cleanupSockets) socket.destroy();
  cleanupSockets.clear();
  for (const server of cleanupServers.splice(0).toReversed()) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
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

function makeGitFixture() {
  const tmp = mkTempDir("sq-fwd-git-");
  const bare = NodePath.join(tmp, "origin.git");
  const primary = NodePath.join(tmp, "primary");
  const worktree = NodePath.join(tmp, "wt-feat");
  NodeFS.mkdirSync(bare, { recursive: true });
  runGit(bare, ["init", "--bare", "-b", "main"]);
  runGit(tmp, ["clone", bare, primary]);
  runGit(primary, ["config", "ship-queue.repo", "owner/sample-repo"]);
  runGit(primary, ["config", "user.name", "Test"]);
  runGit(primary, ["config", "user.email", "test@example.com"]);
  NodeFS.writeFileSync(NodePath.join(primary, "README.md"), "hello\n");
  runGit(primary, ["add", "README.md"]);
  runGit(primary, ["commit", "-m", "initial"]);
  runGit(primary, ["push", "-u", "origin", "main"]);
  runGit(primary, ["worktree", "add", "-b", "feat/remote-ship", worktree, "origin/main"]);
  NodeFS.writeFileSync(NodePath.join(worktree, "feature.txt"), "new feature\n");
  runGit(worktree, ["add", "feature.txt"]);
  runGit(worktree, ["commit", "-m", "add feature"]);
  const headSha = runGit(worktree, ["rev-parse", "HEAD"]);
  const bodyFile = NodePath.join(tmp, "body.md");
  NodeFS.writeFileSync(bodyFile, "Summary of change.\n\nCloses #42\n");
  const reviewFile = NodePath.join(tmp, "review.md");
  NodeFS.writeFileSync(reviewFile, "LGTM after careful inspection.\n");
  return { tmp, bare, primary, worktree, headSha, bodyFile, reviewFile };
}

async function startMockForwardServer(
  handler: (req: ShipQueueForwardRequest) => ReadonlyArray<ShipQueueForwardEvent>,
): Promise<{
  readonly socketPath: string;
  readonly requests: ShipQueueForwardRequest[];
}> {
  const dir = mkTempDir("sq-fwd-sock-");
  const socketPath = NodePath.join(dir, "t3-ship-queue-forward.sock");
  const requests: ShipQueueForwardRequest[] = [];
  const server = NodeNet.createServer((socket) => {
    cleanupSockets.add(socket);
    socket.once("close", () => cleanupSockets.delete(socket));
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl)) as ShipQueueForwardRequest;
      requests.push(req);
      const events = handler(req);
      for (const ev of events) {
        socket.write(`${JSON.stringify(ev)}\n`);
      }
      socket.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  NodeFS.chmodSync(socketPath, 0o600);
  cleanupServers.push(server);
  return { socketPath, requests };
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

describe("ship-queue CLI PeerLink forwarding", () => {
  it("ignores T3_SHIP_QUEUE_FORWARD_SOCKET unless allowTestOverride and HOST_GUARDS_TEST=1 are both set", () => {
    const dir = mkTempDir("sq-fwd-sec-");
    const sock = NodePath.join(dir, "custom.sock");
    expect(
      resolveShipQueueForwardSocketPath({
        T3_SHIP_QUEUE_FORWARD_SOCKET: sock,
        HOST_GUARDS_TEST: "1",
      }),
    ).toBeNull();
    expect(
      resolveShipQueueForwardSocketPath(
        { T3_SHIP_QUEUE_FORWARD_SOCKET: sock },
        { allowTestOverride: true },
      ),
    ).toBeNull();
  });

  it("reads configured controllerPeerId and treats self environment-id as local", () => {
    const stateDir = mkTempDir("sq-fwd-state-");
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "settings.json"),
      JSON.stringify({ plugins: { shipQueue: { enabled: true, controllerPeerId: "env-ctrl" } } }),
    );
    expect(inspectConfiguredControllerPeer({}, { t3StateDir: stateDir })).toEqual({
      kind: "configured",
      peerId: "env-ctrl",
    });
    NodeFS.writeFileSync(NodePath.join(stateDir, "environment-id"), "env-ctrl\n");
    expect(inspectConfiguredControllerPeer({}, { t3StateDir: stateDir })).toEqual({
      kind: "unconfigured",
    });
  });

  it("reads server-written controller state file and rejects unsafe permissions or corrupt JSON", () => {
    const dir = mkTempDir("sq-fwd-ctrl-");
    const statePath = NodePath.join(dir, "t3-ship-queue-controller.json");
    expect(inspectConfiguredControllerPeer({}, { controllerStatePath: statePath })).toEqual({
      kind: "unconfigured",
    });
    NodeFS.writeFileSync(
      statePath,
      JSON.stringify({ v: 1, controllerPeerId: "env-ctrl", selfEnvironmentId: "env-spoke" }),
      { mode: 0o600 },
    );
    expect(inspectConfiguredControllerPeer({}, { controllerStatePath: statePath })).toEqual({
      kind: "configured",
      peerId: "env-ctrl",
    });
    NodeFS.writeFileSync(
      statePath,
      JSON.stringify({ v: 1, controllerPeerId: "env-spoke", selfEnvironmentId: "env-spoke" }),
      { mode: 0o600 },
    );
    expect(inspectConfiguredControllerPeer({}, { controllerStatePath: statePath })).toEqual({
      kind: "unconfigured",
    });
    NodeFS.chmodSync(statePath, 0o644);
    expect(inspectConfiguredControllerPeer({}, { controllerStatePath: statePath }).kind).toBe(
      "error",
    );
    NodeFS.chmodSync(statePath, 0o600);
    NodeFS.writeFileSync(statePath, "{bad", { mode: 0o600 });
    expect(inspectConfiguredControllerPeer({}, { controllerStatePath: statePath }).kind).toBe(
      "error",
    );
  });

  it("fails closed when controllerPeerId is configured and the local server socket is unavailable", async () => {
    const root = mkTempDir("sq-fwd-root-");
    const stateDir = mkTempDir("sq-fwd-state-");
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "settings.json"),
      JSON.stringify({ plugins: { shipQueue: { enabled: true, controllerPeerId: "env-ctrl" } } }),
    );
    const res = await runCli(["status", "--json"], {
      deps: { root },
      forwardSocketPath: NodePath.join(root, "missing.sock"),
      t3StateDir: stateDir,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("env-ctrl");
    expect(res.stderr).toContain("unreachable");
  });

  it("falls through to local execution when the proxy responds with local", async () => {
    const root = mkTempDir("sq-fwd-root-");
    createJob(
      root,
      {
        repo: "owner/sample-repo",
        primary: root,
        worktree: root,
        branch: "feat/local",
        base_branch: "main",
        remote: "origin",
        title: "Local job",
        head_sha: "0".repeat(40),
      },
      "Closes #1\n",
      { now: () => "2026-12-24T12:00:00.000Z" },
    );
    const mock = await startMockForwardServer(() => [{ type: "local" }]);
    const res = await runCli(["status", "--json"], {
      deps: { root },
      forwardSocketPath: mock.socketPath,
    });
    expect(res.code).toBe(0);
    const payload = JSON.parse(res.stdout) as { total_count: number };
    expect(payload.total_count).toBe(1);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.op).toBe("probe");
  });

  it("forwards submit with a valid git bundle, resolved review log, and commit flag", async () => {
    const root = mkTempDir("sq-fwd-root-");
    const fx = makeGitFixture();
    NodeFS.writeFileSync(NodePath.join(fx.worktree, "extra.txt"), "extra change\n");
    const mock = await startMockForwardServer((req) => {
      if (req.op === "probe") return [{ type: "remote", controllerPeerId: "env-ctrl" }];
      return [
        { type: "stdout", text: "job=1042 log=/controller/jobs/1042/log\n" },
        { type: "exit", code: 0 },
      ];
    });
    const res = await runCli(
      [
        "submit",
        "--review",
        fx.reviewFile,
        "--commit",
        "add extra",
        "--add",
        "extra.txt",
        fx.worktree,
        "feat/remote-ship",
        "Remote ship test",
        fx.bodyFile,
      ],
      {
        deps: { root },
        forwardSocketPath: mock.socketPath,
        identifyThread: async () => "thread-spoke-1",
      },
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("committed feat/remote-ship");
    expect(res.stdout).toContain("job=1042");
    expect(mock.requests.map((r) => r.op)).toEqual(["probe", "submit"]);
    const submitReq = mock.requests[1]!;
    expect(submitReq.op).toBe("submit");
    if (submitReq.op === "submit") {
      expect(submitReq.repo).toBe("owner/sample-repo");
      expect(submitReq.branch).toBe("feat/remote-ship");
      expect(submitReq.baseBranch).toBe("main");
      expect(submitReq.review).toEqual({
        source: "file",
        log: "LGTM after careful inspection.\n",
      });
      const bundlePath = NodePath.join(fx.tmp, "received.bundle");
      NodeFS.writeFileSync(bundlePath, Buffer.from(submitReq.bundleBase64, "base64"));
      const verify = runGit(fx.primary, ["bundle", "verify", bundlePath]);
      expect(verify).toContain("refs/heads/feat/remote-ship");
      expect(verify).toContain("The bundle contains this ref:");
    }
  });

  it("forwards status, watch, cancel, and resume/override cleanly", async () => {
    const root = mkTempDir("sq-fwd-root-");
    const mock = await startMockForwardServer((req) => {
      if (req.op === "probe") {
        return [{ type: "remote", controllerPeerId: "env-ctrl" }];
      }
      if (req.op === "status") {
        return [
          { type: "stdout", text: '{"jobs":[]}\n' },
          { type: "exit", code: 0 },
        ];
      }
      if (req.op === "watch") {
        return [
          { type: "stdout", text: "DONE job=1042 pr=99\n" },
          { type: "ping" },
          { type: "exit", code: 0 },
        ];
      }
      if (req.op === "cancel") {
        return [
          { type: "stdout", text: "job 1042: cancelled\n" },
          { type: "exit", code: 0 },
        ];
      }
      if (req.op === "resume") {
        return [
          { type: "stdout", text: "job 1042: resume recorded; watching until completion\n" },
          { type: "stdout", text: "DONE job=1042 pr=99\n" },
          { type: "exit", code: 0 },
        ];
      }
      return [{ type: "local" }];
    });

    const st = await runCli(["status", "--json", "--limit", "5", "1042"], {
      deps: { root },
      forwardSocketPath: mock.socketPath,
    });
    expect(st.code).toBe(0);
    expect(st.stdout).toBe('{"jobs":[]}\n');

    const wt = await runCli(["watch", "1042"], {
      deps: { root },
      forwardSocketPath: mock.socketPath,
    });
    expect(wt.code).toBe(0);
    expect(wt.stdout).toBe("DONE job=1042 pr=99\n");

    const cn = await runCli(["cancel", "1042"], {
      deps: { root },
      forwardSocketPath: mock.socketPath,
    });
    expect(cn.code).toBe(0);
    expect(cn.stdout).toContain("cancelled");

    const rs = await runCli(["override", "1042", "--reason", "false positive"], {
      deps: { root },
      forwardSocketPath: mock.socketPath,
    });
    expect(rs.code).toBe(0);
    expect(rs.stdout).toContain("resume recorded");
    expect(mock.requests.at(-1)).toEqual({
      v: 1,
      op: "resume",
      jobId: "1042",
      reason: "false positive",
      verb: "override",
    });
  });

  it("resolves a local checkout dir to repo slug for forwarded deploy and rejects local path flags", async () => {
    const root = mkTempDir("sq-fwd-root-");
    const fx = makeGitFixture();
    const mock = await startMockForwardServer((req) => {
      if (req.op === "probe") return [{ type: "remote", controllerPeerId: "env-ctrl" }];
      return [
        { type: "stdout", text: '{"ok":true,"exitCode":0}\n' },
        { type: "exit", code: 0 },
      ];
    });
    const refused = await runCli(["deploy", fx.primary, "--log-file", "/tmp/spoke.log"], {
      deps: { root },
      forwardSocketPath: mock.socketPath,
    });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--log-file");

    const ok = await runCli(
      ["deploy", fx.primary, "--env", "prod", "--sha", fx.headSha, "--json"],
      { deps: { root }, forwardSocketPath: mock.socketPath },
    );
    expect(ok.code).toBe(0);
    const deployReq = mock.requests.at(-1)!;
    expect(deployReq).toEqual({
      v: 1,
      op: "deploy",
      where: "owner/sample-repo",
      env: "prod",
      sha: fx.headSha,
      json: true,
    });
  });

  it("handles probe timeout by falling back locally when unconfigured and failing closed when configured", async () => {
    const root = mkTempDir("sq-fwd-root-");
    const unconfiguredState = mkTempDir("sq-fwd-unconf-");
    const configuredState = mkTempDir("sq-fwd-conf-");
    NodeFS.writeFileSync(
      NodePath.join(configuredState, "settings.json"),
      JSON.stringify({ plugins: { shipQueue: { enabled: true, controllerPeerId: "env-ctrl" } } }),
    );
    const dir = mkTempDir("sq-fwd-hang-");
    const socketPath = NodePath.join(dir, "t3-ship-queue-forward.sock");
    const server = NodeNet.createServer((socket) => {
      // Hold connection open past probe timeout without replying.
      cleanupSockets.add(socket);
      socket.once("close", () => cleanupSockets.delete(socket));
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    NodeFS.chmodSync(socketPath, 0o600);
    cleanupServers.push(server);

    const unconfRes = await runCli(["status", "--json"], {
      deps: { root },
      forwardSocketPath: socketPath,
      t3StateDir: unconfiguredState,
    });
    expect(unconfRes.code).toBe(0);
    expect((JSON.parse(unconfRes.stdout) as { total_count: number }).total_count).toBe(0);

    const confRes = await runCli(["status", "--json"], {
      deps: { root },
      forwardSocketPath: socketPath,
      t3StateDir: configuredState,
    });
    expect(confRes.code).toBe(1);
    expect(confRes.stderr).toContain("env-ctrl");
    expect(confRes.stderr).toContain("probe in time");

    let stderr = "";
    const directTimeout = await forwardShipQueueCommand(
      { v: 1, op: "status", json: true, all: false, ids: [] },
      { stdout: () => {}, stderr: (t) => (stderr += t) },
      { socketPath, timeoutMs: 100 },
    );
    expect(directTimeout).toEqual({ kind: "forwarded", exitCode: 124 });
    expect(stderr).toContain("timed out");
  });

  it("fails closed on corrupt or bad-shape settings.json instead of treating it as unconfigured", async () => {
    const root = mkTempDir("sq-fwd-root-");
    const badJsonState = mkTempDir("sq-fwd-badjson-");
    NodeFS.writeFileSync(NodePath.join(badJsonState, "settings.json"), "{not valid json");
    expect(inspectConfiguredControllerPeer({}, { t3StateDir: badJsonState }).kind).toBe("error");

    const badShapeState = mkTempDir("sq-fwd-badshape-");
    NodeFS.writeFileSync(
      NodePath.join(badShapeState, "settings.json"),
      JSON.stringify({ plugins: { shipQueue: { controllerPeerId: 42 } } }),
    );
    expect(inspectConfiguredControllerPeer({}, { t3StateDir: badShapeState }).kind).toBe("error");

    const res = await runCli(["status", "--json"], {
      deps: { root },
      forwardSocketPath: NodePath.join(root, "missing.sock"),
      t3StateDir: badJsonState,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("cannot be verified");
  });

  it("treats empty T3_SHIP_QUEUE_FORWARD_SOCKET outside test mode as unavailable (fail-closed if configured, local if not)", () => {
    expect(
      resolveShipQueueForwardSocketPath({
        T3_SHIP_QUEUE_FORWARD_SOCKET: "",
        HOST_GUARDS_TEST: "1",
      }),
    ).toBeNull();
    expect(
      resolveShipQueueForwardSocketPath(
        { T3_SHIP_QUEUE_FORWARD_SOCKET: "", HOST_GUARDS_TEST: "1" },
        { allowTestOverride: true },
      ),
    ).toBeNull();
  });

  it("creates PeerLink submit bundles without overriding core.hooksPath", async () => {
    const root = mkTempDir("sq-fwd-root-");
    const fx = makeGitFixture();
    const seenArgs: string[][] = [];
    const mock = await startMockForwardServer((req) =>
      req.op === "probe"
        ? [{ type: "remote", controllerPeerId: "env-ctrl" }]
        : [{ type: "exit", code: 0 }],
    );
    const res = await runCli(
      [
        "submit",
        "--review",
        fx.reviewFile,
        fx.worktree,
        "feat/remote-ship",
        "Remote ship test",
        fx.bodyFile,
      ],
      {
        deps: {
          root,
          run: async (req) => {
            if (req.command === "git") seenArgs.push([...req.args]);
            return nodeProcessRunner(req);
          },
        },
        forwardSocketPath: mock.socketPath,
      },
    );
    expect(res.code, res.stderr).toBe(0);
    const bundleCall = seenArgs.find((a) => a.includes("bundle") && a.includes("create"));
    expect(bundleCall).toBeDefined();
    expect(bundleCall?.slice(0, 2)).toEqual(["bundle", "create"]);
    expect(bundleCall?.some((arg) => arg.toLowerCase().includes("hookspath"))).toBe(false);
  });
});
