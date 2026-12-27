// oxlint-disable effecttsgo/node-builtin-import -- The ported subcommands through the real CLI entry: ci-busy, ci-turn, ci-status, deploy, plan, review, the idle step, and daemon-unit, over temporary git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { cleanupTempHomes, tempHomeEnv } from "@t3tools/guard-protocol/testing/cli-home";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runShipQueueCli } from "./cli.ts";
import { repoLockPath, writeRegistration } from "./jobStore.ts";
import { processStartTicks } from "./processIdentity.ts";
import { claimLock } from "./processLocks.ts";
import { resolveDaemonCliPath, startIdleSteps } from "./queueDaemon.ts";
import { fixtureCleanups, makeFixture, sh } from "./testing/shipStepsFixture.ts";

const children: NodeChildProcess.ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
  cleanupTempHomes();
});

type Fixture = ReturnType<typeof makeFixture>;

function addToMain(fx: Fixture, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const path = NodePath.join(fx.primary, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, text, { mode: file.endsWith(".sh") ? 0o755 : 0o644 });
  }
  sh(fx.primary, ["add", "-A"]);
  sh(fx.primary, ["commit", "-q", "-m", "base change"]);
  sh(fx.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  sh(fx.primary, ["fetch", "-q", "origin"]);
}

async function cli(
  fx: Fixture,
  argv: ReadonlyArray<string>,
  env: Record<string, string> = {},
  cwd: string = fx.primary,
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runShipQueueCli(argv, {
    deps: fx.deps,
    forwardSocketPath: "",
    t3StateDir: fx.root,
    io: {
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
      env: { ...process.env, ...env },
      cwd,
    },
  });
  return { code, out: out.join(""), err: err.join("") };
}

/** A live process that is not this one, holding nothing: a hand run, or another holder. */
function liveProcess(): {
  readonly pid: number;
  readonly startTicks: string;
  readonly exited: Promise<unknown>;
} {
  const child = NodeChildProcess.spawn("sleep", ["60"], { stdio: "ignore" });
  children.push(child);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  return { pid: child.pid!, startTicks: processStartTicks(child.pid!)!, exited };
}

describe("the CI turn by hand", () => {
  it("ci-busy names a holder, takes a free turn for the guard's run, and answers by hand without taking it", async () => {
    const fx = makeFixture();
    const slug = "acme-fixture/sample-repo";
    const run = liveProcess();
    const guard = { TREE_GUARD_RUN_PID: String(run.pid), TREE_GUARD_RUN_REPO: slug };

    // Free: the guard's run takes the turn (exit 1: run), and holds it until it exits.
    expect((await cli(fx, ["ci-busy"], guard)).code).toBe(1);
    const other = liveProcess();
    const asked = await cli(fx, ["ci-busy"], {
      TREE_GUARD_RUN_PID: String(other.pid),
      TREE_GUARD_RUN_REPO: slug,
    });
    expect(asked.code).toBe(0);
    expect(asked.out).toMatch(new RegExp(`^pid ${run.pid} \\(held \\d+s\\)`));

    // ci-status names it; ci-turn is refused while it holds.
    expect((await cli(fx, ["ci-status"])).out).toContain("ci turn ");
    const turn = await cli(fx, ["ci-turn", "--repo", slug, "unit", "--", "true"]);
    expect(turn.code).toBe(1);
    expect(turn.err).toContain(`the CI turn of ${slug} is held by pid ${run.pid}`);

    // The run ends: the turn is free again, and a hand question takes nothing.
    process.kill(run.pid, "SIGKILL");
    await run.exited;
    const byHand = await cli(fx, ["ci-busy"], { TREE_GUARD_RUN_REPO: slug });
    expect(byHand.code).toBe(1);
    expect(NodeFS.existsSync(repoLockPath(fx.root, slug)) && byHand.out).toBeFalsy();
  });

  it("ci-turn runs a command holding the turn, and ci-busy refuses a run whose process is gone", async () => {
    const fx = makeFixture();
    const marker = NodePath.join(fx.tmp, "ran");
    const slug = "acme-fixture/sample-repo";
    // No --repo: the checkout's own repo, as its jobs name it (origin's owner/name).
    const turn = await cli(fx, ["ci-turn", "unit", "--", "bash", "-c", `touch ${marker}`]);
    expect(turn.code).toBe(0);
    expect(NodeFS.existsSync(marker)).toBe(true);
    const gone = await cli(fx, ["ci-busy"], { TREE_GUARD_RUN_PID: "999999999" });
    expect(gone.code).toBe(2);
    expect(gone.err).toContain("ci-busy: no live run process '999999999'");
    // A turn another live process holds is named for the guard's run.
    const holder = liveProcess();
    claimLock(repoLockPath(fx.root, slug), holder, () => true);
    const run = liveProcess();
    const busy = await cli(fx, ["ci-busy"], {
      TREE_GUARD_RUN_PID: String(run.pid),
      TREE_GUARD_RUN_REPO: slug,
    });
    expect(busy.code).toBe(0);
  });

  it("ci-busy validates flags/PIDs, supports --take/--pid/--repo, and rejects bare SHIP_QUEUE_CI=1 spoofing", async () => {
    const fx = makeFixture();
    const slug = "acme-fixture/sample-repo";
    const run = liveProcess();
    const taken = await cli(fx, ["ci-busy", "--take", "--pid", String(run.pid), "--repo", slug]);
    expect(taken.code).toBe(1);
    const other = liveProcess();
    const blocked = await cli(fx, [
      "ci-busy",
      "--take",
      "--pid",
      String(other.pid),
      "--repo",
      slug,
    ]);
    expect(blocked.code).toBe(0);
    expect(blocked.out).toContain(`pid ${run.pid}`);
    const spoofed = await cli(
      fx,
      ["ci-busy", "--take", "--pid", String(other.pid), "--repo", slug],
      { SHIP_QUEUE_CI: "1" },
    );
    expect(spoofed.code).toBe(0);
    expect(spoofed.out).toContain(`pid ${run.pid}`);
    expect((await cli(fx, ["ci-busy", "--take", "--pid="])).code).toBe(64);
    expect((await cli(fx, ["ci-busy", "--repo="])).code).toBe(64);
    expect(
      (await cli(fx, ["ci-busy", "--take", "--pid", `${other.pid}foo`, "--repo", slug])).code,
    ).toBe(2);
    const envFallback = await cli(fx, ["ci-busy", "--pid", String(other.pid)], {
      SHIP_QUEUE_TURN_REPO: "",
      TREE_GUARD_RUN_REPO: slug,
    });
    expect(envFallback.code).toBe(0);
    expect(envFallback.out).toContain(`pid ${run.pid}`);
  });

  it("ci-turn is re-entrant for an ancestor lock holder, rejects SHIP_QUEUE_CI=1 spoofing, and preserves signal exit codes", async () => {
    const fx = makeFixture();
    const slug = "acme-fixture/sample-repo";
    const marker1 = NodePath.join(fx.tmp, "reentrant-ancestor");
    const marker2 = NodePath.join(fx.tmp, "spoofed-ci");

    const selfTicks = processStartTicks(process.pid);
    claimLock(repoLockPath(fx.root, slug), { pid: process.pid, startTicks: selfTicks }, () => true);
    const nested = await cli(fx, [
      "ci-turn",
      "--repo",
      slug,
      "nested",
      "--",
      "bash",
      "-c",
      `touch ${marker1}`,
    ]);
    expect(nested.code).toBe(0);
    expect(NodeFS.existsSync(marker1)).toBe(true);
    expect(NodeFS.existsSync(repoLockPath(fx.root, slug))).toBe(true);

    const killed = await cli(fx, [
      "ci-turn",
      "--repo",
      slug,
      "sigterm",
      "--",
      "bash",
      "-c",
      "kill -TERM $$",
    ]);
    expect(killed.code).toBe(128 + NodeOS.constants.signals.SIGTERM);

    const foreign = liveProcess();
    NodeFS.rmSync(repoLockPath(fx.root, slug), { force: true });
    claimLock(repoLockPath(fx.root, slug), foreign, () => true);
    const spoofed = await cli(
      fx,
      ["ci-turn", "--repo", slug, "ci", "--", "bash", "-c", `touch ${marker2}`],
      { SHIP_QUEUE_CI: "1" },
    );
    expect(spoofed.code).toBe(1);
    expect(NodeFS.existsSync(marker2)).toBe(false);
  });
});

describe("deploy", () => {
  it("runs the deploy gate, then ship_deploy from the base's scripts with the caller's environment", async () => {
    const fx = makeFixture({
      declaration: "ship_deploy=scripts/ship/deploy.sh\nship_deploy_gate=scripts/ship/gate.sh\n",
    });
    addToMain(fx, {
      "scripts/ship/gate.sh":
        '#!/usr/bin/env bash\n[ -z "${DEPLOY_TOKEN:-}" ] || exit 5\necho gate >> "$SHIP_QUEUE_STATE/deploy.log"\n[ ! -f "$SHIP_QUEUE_STATE/fail" ]\n',
      "scripts/ship/deploy.sh":
        '#!/usr/bin/env bash\necho "deploy $SHIP_QUEUE_REPO $DEPLOY_TOKEN" >> "$SHIP_QUEUE_STATE/deploy.log"\n',
    });
    // The gate gets a step's environment (no caller token); the deploy gets the caller's.
    const log = fx.stateFile("deploy.log");
    const fail = fx.stateFile("fail");
    // The gate runs as a pass run: on a CI host of the manifest, with its tools probed.
    const manifest = NodePath.join(fx.tmp, "ci-hosts.json");
    NodeFS.writeFileSync(
      manifest,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: NodeOS.hostname().split(".")[0], ssh: null, role: "ci", data_root: fx.tmp },
        ],
        toolchain: { git: { version: "*", probe: "git --version", install: null, base: true } },
      }),
    );
    const env = {
      DEPLOY_TOKEN: "t0k",
      HOST_GUARDS_TEST: "1",
      SHIP_QUEUE_CI_HOSTS: manifest,
    };
    expect((await cli(fx, ["deploy", fx.primary], env)).code).toBe(0);
    expect(NodeFS.readFileSync(log, "utf8")).toBe("gate\ndeploy sample-repo t0k\n");

    NodeFS.writeFileSync(fail, "");
    const refused = await cli(fx, ["deploy", fx.primary], env);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("the deploy gate of sample-repo failed; nothing was deployed");
    expect(NodeFS.readFileSync(log, "utf8")).toBe("gate\ndeploy sample-repo t0k\ngate\n");

    const none = makeFixture();
    const plain = await cli(none, ["deploy", none.primary]);
    expect(plain).toMatchObject({ code: 1 });
    expect(plain.err).toContain("sample-repo declares no ship_deploy");

    // A failed origin fetch must stop deployment instead of reading a stale cached declaration.
    const offline = makeFixture({ declaration: "ship_deploy=scripts/ship/deploy.sh\n" });
    addToMain(offline, {
      "scripts/ship/deploy.sh":
        '#!/usr/bin/env bash\necho deployed >> "$SHIP_QUEUE_STATE/offline.log"\n',
    });
    sh(offline.primary, ["remote", "set-url", "origin", "/nonexistent/origin.git"]);
    const fetchFail = await cli(offline, ["deploy", offline.primary]);
    expect(fetchFail.code).toBe(1);
    expect(fetchFail.err).toContain("cannot fetch origin");
    expect(NodeFS.existsSync(offline.stateFile("offline.log"))).toBe(false);
  });
});

describe("plan", () => {
  it("maps each declared key and step to its phase, and fails a declaration a job could not run", async () => {
    const fx = makeFixture({
      declaration:
        "ship_idle=scripts/ship/steps.sh idle\nship_disposable=dist/\nship_cleanup=worktree branch remote-verified\n",
    });
    const ok = await cli(fx, ["plan", fx.primary]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("handled   ship_idle  -> daemon: runs while the repo has no job");
    expect(ok.out).toContain("RETIRED   ship_disposable");
    expect(ok.out).toContain("runs      ship_ci: scripts/ship/steps.sh ci");
    expect(ok.out).toContain("result: every declared key and step is handled");

    addToMain(fx, {
      ".tree-guard.conf": `${NodeFS.readFileSync(NodePath.join(fx.primary, ".tree-guard.conf"), "utf8")}ship_bogus=1\nship_deploy=scripts/missing.sh\n`,
    });
    const bad = await cli(fx, ["plan", fx.primary]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("UNHANDLED ship_bogus");
    expect(bad.out).toContain("problem: ship_deploy: scripts/missing.sh is not in the base tree");

    // Positional DIR works without --ref even when invoked from a different non-git cwd.
    const fromOtherCwd = await cli(fx, ["plan", fx.primary], undefined, fx.tmp);
    expect(fromOtherCwd.code).toBe(1);
    expect(fromOtherCwd.out).toContain("UNHANDLED ship_bogus");
  });
});

describe("review commands", () => {
  it("passes review-stats to playbook and rejects retired review-model and live subcommands", async () => {
    const fx = makeFixture();
    const bin = NodePath.join(fx.tmp, "bin");
    NodeFS.mkdirSync(bin);
    const seen = NodePath.join(fx.tmp, "playbook-args");
    NodeFS.writeFileSync(
      NodePath.join(bin, "playbook"),
      `#!/usr/bin/env bash\necho "$*" >> ${seen}\n`,
      { mode: 0o755 },
    );
    const env = { ...tempHomeEnv(), PATH: `${bin}:${process.env.PATH ?? ""}` };
    expect((await cli(fx, ["review-stats", "--days", "7"], env)).code).toBe(0);
    expect((await cli(fx, ["review-model", "--json"], env)).code).toBe(64);
    expect((await cli(fx, ["live"], env)).code).toBe(64);
    expect(NodeFS.readFileSync(seen, "utf8")).toBe("stats --days 7\n");
  });
});

describe("the daemon's schedules", () => {
  it("runs a registered repo's ship_idle while it has no open job, at most once per interval", async () => {
    const fx = makeFixture({ declaration: "ship_idle=scripts/ship/idle.sh\n" });
    addToMain(fx, {
      "scripts/ship/idle.sh":
        '#!/usr/bin/env bash\necho "idle $PWD" >> "$SHIP_QUEUE_STATE/idle-runs"\n',
    });
    writeRegistration(fx.root, "acme-fixture/sample-repo", { primary: fx.primary, remoteUrl: "" });
    const io = { stdout: () => {}, stderr: () => {}, env: { ...process.env }, cwd: fx.primary };
    const state = { lastAt: new Map<string, number>(), running: new Map<string, Promise<void>>() };
    const first = startIdleSteps(fx.root, io, fx.deps, state);
    // While the step runs, the repo is not started again; after it, the interval holds it back.
    expect(startIdleSteps(fx.root, io, fx.deps, state)).toHaveLength(0);
    expect(first).toHaveLength(1);
    await Promise.all(first);
    expect(state.running.size).toBe(0);
    expect(startIdleSteps(fx.root, io, fx.deps, state)).toHaveLength(0);
    const runs = NodeFS.readFileSync(
      NodePath.join(fx.root, "repos", "acme-fixture_sample-repo", "idle-runs"),
      "utf8",
    );
    expect(runs).toBe(`idle ${fx.primary}\n`);
    expect(NodeFS.readFileSync(NodePath.join(fx.root, "daemon.log"), "utf8")).toMatch(
      /idle step for acme-fixture_sample-repo exit=0/,
    );
  });

  it("daemon-unit writes the user unit with the queue's environment and enables it", async () => {
    const fx = makeFixture();
    const home = NodePath.join(fx.tmp, "home");
    const calls = NodePath.join(fx.tmp, "systemctl-calls");
    const bin = NodePath.join(fx.tmp, "systemctl-bin");
    NodeFS.mkdirSync(bin, { recursive: true });
    const systemctl = NodePath.join(bin, "systemctl");
    NodeFS.writeFileSync(systemctl, `#!/usr/bin/env bash\necho "$*" >> ${calls}\n`, {
      mode: 0o755,
    });
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: NodePath.join(home, ".config"),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      SHIP_QUEUE_DATA_ROOT: "/data/x",
    };
    const res = await cli(fx, ["daemon-unit"], env);
    expect(res.code).toBe(0);
    const unit = NodeFS.readFileSync(
      NodePath.join(home, ".config/systemd/user/ship-queue-daemon.service"),
      "utf8",
    );
    expect(unit).toMatch(/^ExecStart=.+ daemon$/m);
    expect(unit).toContain(`EnvironmentFile=${fx.root}/daemon.env`);
    expect(NodeFS.readFileSync(NodePath.join(fx.root, "daemon.env"), "utf8")).toContain(
      'SHIP_QUEUE_DATA_ROOT="/data/x"',
    );
    expect(NodeFS.readFileSync(calls, "utf8")).toBe(
      "--user show-environment\n--user daemon-reload\n--user enable ship-queue-daemon.service\n",
    );

    // Versioned .releases/ship-queue.* entry resolves to the stable ship-queue symlink when present.
    const libDir = NodePath.join(fx.tmp, "lib", "marscode");
    const relDist = NodePath.join(libDir, ".releases", "ship-queue.abc123", "dist");
    NodeFS.mkdirSync(relDist, { recursive: true });
    const relBin = NodePath.join(relDist, "bin.mjs");
    NodeFS.writeFileSync(relBin, "// bundle\n");
    NodeFS.symlinkSync(
      NodePath.join(libDir, ".releases", "ship-queue.abc123"),
      NodePath.join(libDir, "ship-queue"),
    );
    expect(resolveDaemonCliPath(relBin)).toBe(
      NodePath.join(libDir, "ship-queue", "dist", "bin.mjs"),
    );
    expect(resolveDaemonCliPath("/repo/packages/ship-queue/src/cli.ts")).toBe(
      "/repo/packages/ship-queue/src/cli.ts",
    );
  });
});
