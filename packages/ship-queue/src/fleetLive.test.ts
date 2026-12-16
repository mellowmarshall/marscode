// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue live` against real git repos, a stand-in `playbook`, and local fakes of the pager hosts and GitHub.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { SubcommandIo } from "./cliSubcommands.ts";
import {
  liveEverySeconds,
  newestProvisionLog,
  runLiveSubcommand,
  tickLiveSchedule,
  type LiveScheduleState,
} from "./fleetLive.ts";
import {
  clip,
  parseCheckResults,
  problemKey,
  provisionProblems,
  repoProblems,
} from "./fleetLiveFindings.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { currentProcessIdentity, isProcessAlive } from "./processIdentity.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function tmp(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

// The stand-in for the real check: it reads what it should report from $LIVE_FAKE_DIR/mode and
// records the variable names it was given, so a test sees which tokens reached it.
const FAKE_PLAYBOOK = `#!/bin/sh
[ "$1 $2 $3 $4" = "check fleet --trigger full" ] || { echo "unexpected args: $*"; exit 9; }
env | cut -d= -f1 | sort > "$LIVE_FAKE_DIR/env-names"
printf '%s' "$FLY_ACCESS_TOKEN" > "$LIVE_FAKE_DIR/fly-access"
pwd > "$LIVE_FAKE_DIR/cwd"
case "$(cat "$LIVE_FAKE_DIR/mode")" in
  fail)
    echo "FAIL     fleet-live: 1 finding(s) in 812ms"
    echo "  api app: health returned 503 at 2026-01-01T00:00:00Z (request 0123456789abcdef)"
    echo "  fix: see the runbook"
    exit 1 ;;
  log)
    log="$LIVE_FAKE_DIR/full.log"
    printf 'FAIL fleet-live: 2 finding(s)\\n  error: api app: down\\n  error: worker app: down\\n' > "$log"
    echo "FAIL     fleet-live: 2 finding(s)"
    echo "  api app: down"
    echo "full log $log"
    exit 1 ;;
  pass) echo "PASS     fleet-live: 3 app(s) healthy"; exit 0 ;;
esac
`;

interface Harness {
  readonly root: string;
  readonly fake: string;
  readonly io: Omit<SubcommandIo, "env"> & {
    env: Record<string, string | undefined>;
    out: string;
    err: string;
  };
  readonly deps: ShipQueueDeps;
  readonly ghCalls: string[][];
  readonly pages: Array<{ host: string; stdin: string }>;
  readonly setNow: (iso: string) => void;
  readonly setMode: (mode: string) => void;
}

function harness(options: { fleet?: boolean; worktreeRoot?: string } = {}): Harness {
  const base = tmp("sq-live-");
  const root = NodePath.join(base, "queue");
  const fake = NodePath.join(base, "fake");
  const bin = NodePath.join(base, "bin");
  const home = NodePath.join(base, "home");
  for (const d of [root, fake, bin, home]) NodeFS.mkdirSync(d, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(bin, "playbook"), FAKE_PLAYBOOK, { mode: 0o755 });

  const origin = NodePath.join(base, "origin.git");
  git(base, ["init", "-q", "--bare", "-b", "main", origin]);
  const primary = NodePath.join(base, "primary");
  git(base, ["clone", "-q", origin, primary]);
  const worktreeRoot = options.worktreeRoot ?? NodePath.join(base, "trees");
  NodeFS.writeFileSync(
    NodePath.join(primary, ".tree-guard.conf"),
    `ship_repo=sample\nship_worktree_root=${worktreeRoot}\nship_ci_secret=FLY_API_TOKEN\nship_ci_secret=NEON_API_KEY\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(primary, "playbook.json"),
    JSON.stringify({ contracts: options.fleet === false ? { surface: {} } : { fleet: {} } }),
  );
  git(primary, ["add", "-A"]);
  git(primary, ["commit", "-q", "-m", "init"]);
  git(primary, ["push", "-q", "origin", "HEAD:main"]);
  const repoDir = NodePath.join(root, "repos", "acme_sample");
  NodeFS.mkdirSync(repoDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "registration.json"),
    JSON.stringify({ primary, remoteUrl: origin }),
  );

  const ghCalls: string[][] = [];
  let openIssue = "";
  const run: ProcessRunner = async (input) => {
    if (input.command !== "gh") return nodeProcessRunner(input);
    const args = [...input.args];
    ghCalls.push(input.stdin === undefined ? args : [...args, `<stdin>${input.stdin}`]);
    if (args[0] === "issue" && args[1] === "list")
      return { exitCode: 0, stdout: openIssue, stderr: "" };
    if (args[0] === "issue" && args[1] === "create") {
      openIssue = "7";
      return {
        exitCode: 0,
        stdout: "https://github.example/acme-fixture/ops/issues/7\n",
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const pages: Array<{ host: string; stdin: string }> = [];
  const runRemote: RemoteCommandRunner = async (host, _script, opts) => {
    pages.push({ host, stdin: opts?.stdin ?? "" });
    return host === "pager-a"
      ? { exitCode: 1, stdout: "", stderr: "INFO starting\nerror: +15551234567 cannot send\n" }
      : { exitCode: 0, stdout: "", stderr: "" };
  };
  let now = "2026-01-01T00:00:00.000Z";
  const deps = {
    root,
    run,
    runRemote,
    clock: { now: () => now },
    self: currentProcessIdentity(),
    isProcessAlive,
  } as unknown as ShipQueueDeps;
  const io = {
    out: "",
    err: "",
    stdout(t: string) {
      io.out += t;
    },
    stderr(t: string) {
      io.err += t;
    },
    cwd: base,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: home,
      LIVE_FAKE_DIR: fake,
      FLY_API_TOKEN: "fly-test-value",
      HCLOUD_TOKEN: "must-not-pass",
      SHIP_QUEUE_JOB: "1234",
      SHIP_QUEUE_FETCH_RETRY_SLEEPS: "0",
      HOST_GUARDS_TEST: "1",
      SHIP_QUEUE_CI_HOSTS: NodePath.join(base, "no-manifest.json"),
      SHIP_QUEUE_LIVE_PAGER_HOSTS: "pager-a pager-b",
      SHIP_QUEUE_LIVE_PAGE_REMOTE: "page-send",
      SHIP_QUEUE_LIVE_ISSUE_REPO: "acme-fixture/ops",
      SHIP_QUEUE_LIVE_ISSUE_MARK: "<!-- fixture-responder -->",
    } as Record<string, string | undefined>,
  };
  return {
    root,
    fake,
    io,
    deps,
    ghCalls,
    pages,
    setNow: (iso) => {
      now = iso;
    },
    setMode: (mode) => NodeFS.writeFileSync(NodePath.join(fake, "mode"), mode),
  };
}

const live = (root: string, name: string) => NodePath.join(root, "live", name);
const readJson = (path: string) =>
  JSON.parse(NodeFS.readFileSync(path, "utf8")) as Record<string, any>;

describe("ship-queue live", () => {
  it("pages and opens one incident on a new finding, stays quiet while it is known, and resolves it after three clean runs", async () => {
    const h = harness();
    h.setMode("fail");
    expect(await runLiveSubcommand(h.root, [], h.io, h.deps)).toBe(0);
    expect(h.io.out).toMatch(/^1 problem\(s\), 1 new; a page is due\n\{/);

    const out = NodeFS.readFileSync(live(h.root, "repos/acme_sample.out"), "utf8");
    expect(out).toMatch(/^REF origin\/main [0-9a-f]{40}\n/);
    expect(out).toContain("  UNPROVEN: ci secret NEON_API_KEY: not in this queue's environment");
    expect(out).toContain("  ci secrets sent: FLY_API_TOKEN\n");
    expect(NodeFS.readFileSync(live(h.root, "repos/acme_sample.rc"), "utf8")).toBe("1\n");
    // Only the declared token reaches the check, under both its names; no job variable does.
    const names = NodeFS.readFileSync(NodePath.join(h.fake, "env-names"), "utf8").split("\n");
    expect(names).toContain("FLY_API_TOKEN");
    expect(names).not.toContain("HCLOUD_TOKEN");
    expect(names).not.toContain("SHIP_QUEUE_JOB");
    expect(NodeFS.readFileSync(NodePath.join(h.fake, "fly-access"), "utf8")).toBe("fly-test-value");
    // The tree was a detached worktree of its own, and it is gone.
    expect(NodeFS.readFileSync(NodePath.join(h.fake, "cwd"), "utf8").trim()).toMatch(
      /live-fleet-check$/,
    );
    expect(NodeFS.existsSync(NodePath.join(h.root, "..", "trees", "live-fleet-check"))).toBe(false);

    const report = readJson(live(h.root, "report.json"));
    expect(report.repos[0]).toMatchObject({ name: "acme_sample", state: "fail", skip: null });
    expect(report.problems).toEqual([
      "acme_sample: FAIL fleet-live: api app: health returned 503 at 2026-01-01T00:00:00Z (request 0123456789abcdef)",
    ]);
    expect(report.paged_now).toBe(true);
    expect(report.page).toMatchObject({ pending: false, unsent_why: null });
    expect(report.page.last_sent).toMatch(
      / from pager-b: Fleet check on .*: 1 problem\(s\), 1 new\.$/,
    );
    expect(report.issue).toMatchObject({ pending: 0, unsent_why: null });

    // The primary pager host failed, so the next one sent it.
    expect(h.pages.map((p) => p.host)).toEqual(["pager-a", "pager-b"]);
    expect(h.pages[1]?.stdin).toContain(
      "NEW acme_sample: FAIL fleet-live: api app: health returned 503",
    );
    const create = h.ghCalls.find((c) => c[1] === "create" && c[0] === "issue");
    const label = create?.[create.indexOf("--label", create.indexOf("incident:production")) + 1];
    expect(label).toMatch(/^incident:fleet_live_[0-9a-f]{8}$/);
    const title = create?.[create.indexOf("--title") + 1] ?? "";
    expect(title).toMatch(
      /^\[production\] Fleet check on .*: acme_sample: FAIL fleet-live: .* \(fleet_live_[0-9a-f]{8}\)$/,
    );
    expect(title.length).toBeLessThanOrEqual(200);
    expect(create?.at(-1)).toMatch(
      /^<stdin>Fleet check on [\s\S]*\nCondition: `fleet_live_[0-9a-f]{8}`\nEnvironment: `production`\n<!-- fixture-responder -->\n$/,
    );
    expect(readJson(live(h.root, "issues.json"))).toHaveLength(1);

    // The same finding at another time and with another request id is the same problem: no page.
    h.io.out = "";
    h.setNow("2026-01-01T01:00:00.000Z");
    expect(await runLiveSubcommand(h.root, [], h.io, h.deps)).toBe(0);
    expect(h.io.out).toMatch(/^1 problem\(s\), 0 new; no page\n/);
    expect(h.pages).toHaveLength(2);

    // Three clean runs age it out, and the open incident gets its `Back at` comment.
    h.setMode("pass");
    for (let i = 0; i < 3; i += 1) {
      h.io.out = "";
      expect(await runLiveSubcommand(h.root, [], h.io, h.deps)).toBe(0);
      expect(h.io.out).toMatch(/^0 problem\(s\), 0 new; no page\n/);
    }
    const comment = h.ghCalls.find((c) => c[1] === "comment");
    expect(comment?.slice(0, 5)).toEqual(["issue", "comment", "7", "-R", "acme-fixture/ops"]);
    expect(comment?.at(-1)).toMatch(
      /^<stdin>Back at .*: resolved \(seen by ship-queue live\)\.\n<!-- fixture-responder -->\n$/,
    );
    expect(readJson(live(h.root, "known.json"))).toEqual({ known: {} });
    expect(readJson(live(h.root, "issues.json"))).toEqual([]);
    expect(NodeFS.readFileSync(live(h.root, "issue.log"), "utf8")).toMatch(
      /acme-fixture\/ops#7 \(back\): Back at /,
    );
  });

  it("reads every finding from the playbook's full log", async () => {
    const h = harness();
    h.setMode("log");
    await runLiveSubcommand(h.root, [], h.io, h.deps);
    expect(readJson(live(h.root, "report.json")).problems).toEqual([
      "acme_sample: FAIL fleet-live: api app: down",
      "acme_sample: FAIL fleet-live: worker app: down",
    ]);
  });

  it("skips a repo whose default branch declares no fleet contract, and pages nothing", async () => {
    const h = harness({ fleet: false });
    expect(await runLiveSubcommand(h.root, [], h.io, h.deps)).toBe(0);
    expect(h.io.out).toMatch(/^0 problem\(s\), 0 new; no page\n/);
    const report = readJson(live(h.root, "report.json"));
    expect(report.repos[0]).toMatchObject({
      state: "skip",
      skip: "origin/main declares no fleet contract (playbook.json contracts.fleet)",
    });
    expect(h.pages).toHaveLength(0);
  });

  it("is unproven, and pages that, when the declared worktree root is not absolute", async () => {
    const h = harness({ worktreeRoot: "trees" });
    await runLiveSubcommand(h.root, [], h.io, h.deps);
    expect(NodeFS.readFileSync(live(h.root, "repos/acme_sample.rc"), "utf8")).toBe("3\n");
    expect(readJson(live(h.root, "report.json")).problems).toEqual([
      "acme_sample: UNPROVEN live fleet check: ship_worktree_root 'trees' is no absolute path to make its tree in",
    ]);
  });

  it("keeps a page no pager host could send, says why once in the daemon log, and sends no issue when issues are off", async () => {
    const h = harness();
    h.setMode("fail");
    h.io.env.SHIP_QUEUE_LIVE_PAGER_HOSTS = "";
    h.io.env.SHIP_QUEUE_LIVE_ISSUE_REPO = "none";
    await runLiveSubcommand(h.root, [], h.io, h.deps);
    const report = readJson(live(h.root, "report.json"));
    expect(report.page).toMatchObject({
      pending: true,
      unsent_why: "no pager host is configured (SHIP_QUEUE_LIVE_PAGER_HOSTS)",
    });
    expect(NodeFS.existsSync(live(h.root, "issue.pending"))).toBe(false);
    expect(h.ghCalls).toHaveLength(0);
    const daemonLog = NodeFS.readFileSync(NodePath.join(h.root, "daemon.log"), "utf8");
    expect(daemonLog).toMatch(/live: a page was not sent \(no pager host is configured/);

    // The schedule retries the page once LIVE_RETRY_S has passed, and a configured host sends it.
    h.io.env.SHIP_QUEUE_LIVE_EVERY_S = "3600";
    h.io.env.SHIP_QUEUE_LIVE_PAGER_HOSTS = "pager-b";
    const state: LiveScheduleState = { at: 0, running: null };
    h.setNow("2026-01-01T00:01:00.000Z");
    expect(tickLiveSchedule(h.root, h.io, h.deps, state)).toBeNull();
    h.setNow("2026-01-01T00:06:00.000Z");
    await tickLiveSchedule(h.root, h.io, h.deps, state);
    expect(NodeFS.existsSync(live(h.root, "pending"))).toBe(false);
    expect(readJson(live(h.root, "report.json")).page.last_sent).toMatch(/ from pager-b: /);
    expect(
      NodeFS.readFileSync(NodePath.join(h.root, "daemon.log"), "utf8").split("\n"),
    ).toHaveLength(2);
  });

  it("runs the whole check from the schedule once the last one is older than the interval", async () => {
    const h = harness();
    h.setMode("pass");
    h.io.env.SHIP_QUEUE_LIVE_EVERY_S = "3600";
    const state: LiveScheduleState = { at: 0, running: null };
    await tickLiveSchedule(h.root, h.io, h.deps, state);
    expect(NodeFS.existsSync(live(h.root, "checked"))).toBe(true);
    expect(h.io.out).toBe("");
    h.setNow("2026-01-01T00:30:00.000Z");
    expect(tickLiveSchedule(h.root, h.io, h.deps, state)).toBeNull();
    h.io.env.SHIP_QUEUE_LIVE_EVERY_S = "0";
    h.setNow("2026-01-02T00:00:00.000Z");
    expect(tickLiveSchedule(h.root, h.io, h.deps, state)).toBeNull();
  });

  it("refuses arguments, and a second check while one holds the lock", async () => {
    const h = harness();
    expect(await runLiveSubcommand(h.root, ["now"], h.io, h.deps)).toBe(1);
    expect(h.io.err).toBe("ship-queue: usage: live\n");
    NodeFS.mkdirSync(live(h.root, ""), { recursive: true });
    // A live holder that is not this process: the parent of the test runner.
    NodeFS.writeFileSync(
      live(h.root, "lock"),
      JSON.stringify({ pid: 1, startTicks: null, token: "held" }),
    );
    const deps = { ...h.deps, isProcessAlive: () => true } as ShipQueueDeps;
    expect(await runLiveSubcommand(h.root, [], h.io, deps)).toBe(2);
    expect(h.io.out).toBe(`another live check holds ${live(h.root, "lock")}\n`);
  });

  it("reads the schedule interval as the legacy queue does", () => {
    expect(liveEverySeconds({})).toBe(3600);
    expect(liveEverySeconds({ SHIP_QUEUE_TEST_ROOT: "/x" })).toBe(0);
    expect(liveEverySeconds({ SHIP_QUEUE_TEST_ROOT: "/x", SHIP_QUEUE_LIVE_EVERY_S: "60" })).toBe(
      60,
    );
    expect(liveEverySeconds({ SHIP_QUEUE_LIVE_EVERY_S: "" })).toBe(0);
  });
});

describe("live fleet findings", () => {
  it("keys a problem without its ids, times and durations, never its names or ports", () => {
    expect(
      problemKey(
        "app api:8080 down 2026-01-01T00:00:00Z after 12.5s id 01HZX3J7Q9V2C8K6M4N1P0R5ST",
      ),
    ).toBe("app api:8080 down # after # id #");
    expect(clip("a\u0007b", 10)).toBe("a b");
    expect(clip("x".repeat(12), 10)).toBe("xxxxxxx...");
  });

  it("reads the printed blocks, and keeps one line for a check that kept the fleet check from looking", () => {
    const out =
      "UNPROVEN declaration: cannot read\n  files: a\nFAIL     fleet-live: 1\n  api: down\n";
    expect(parseCheckResults(out)).toEqual([
      { status: "UNPROVEN", text: "declaration: cannot read", errors: [] },
      { status: "FAIL", text: "fleet-live: 1", errors: ["api: down"] },
    ]);
    expect(repoProblems("r", out, 3).problems.map((p) => p.key)).toEqual([
      "r: UNPROVEN declaration",
      "r: FAIL fleet-live: api: down",
    ]);
    expect(repoProblems("r", "SKIP nothing\n", 2).state).toBe("skip");
    expect(repoProblems("r", "boom\n  ci doppler revoked\n", 124).problems[0]?.text).toBe(
      "r: the check did not finish (exit 124): boom",
    );
  });

  it("counts a tool's last verdict in the provision log, and an update that never wrote its exit", () => {
    const dir = tmp("sq-live-prov-");
    const jobDir = NodePath.join(dir, "jobs", "0042");
    NodeFS.mkdirSync(jobDir, { recursive: true });
    const log = NodePath.join(jobDir, "provision.log");
    NodeFS.writeFileSync(
      log,
      [
        "UPDATE start",
        "PROVISION host=h1 tool=node result=needs-admin",
        "PROVISION host=h1 tool=node result=drift",
        "PROVISION host=h1 tool=git result=failed: exit 1",
        "PROVISION host=h1 tool=jq result=failed",
        "PROVISION host=h1 tool=jq result=ok",
        "PROVISION host=h2 deploy-pending",
      ].join("\n"),
    );
    const at = NodeFS.statSync(log).mtimeMs;
    const fresh = provisionProblems(log, at + 1000);
    expect(fresh.prov).toEqual({ log, job: "0042", exit: null });
    // The admin step is the problem; the drift it causes is not paged again.
    expect(fresh.problems.map((p) => p.text)).toEqual([
      "provision: host=h1 tool=node result=needs-admin",
      "provision: host=h1 tool=git result=failed: exit 1",
    ]);
    expect(provisionProblems(log, at + 7_200_001).problems.at(-1)?.key).toBe(
      "provision: no exit line",
    );
    NodeFS.appendFileSync(log, "\nUPDATE exit=3\n");
    expect(provisionProblems(log, at).prov.exit).toBe(3);
    expect(newestProvisionLog(dir)).toBe(log);
  });
});
