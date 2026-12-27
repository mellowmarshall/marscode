// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue pass` against real git repos with a bare remote, a CI hosts manifest, and a queue root.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { syncExceptionsToRemoteHost } from "./ciExceptionsSync.ts";
import { createJob } from "./jobStore.ts";
import { defaultPassDeps, runPass } from "./passCli.ts";
import { mergeIntentBlocks } from "./passCiBody.ts";
import { passAttested, passReportOf } from "./passOutput.ts";
import { tryAcquireRepoLock } from "./processLocks.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { isProcessAlive, processStartTicks } from "./processIdentity.ts";
import type { PassCiRunJudge, PassContext } from "./passTypes.ts";
import { runDeclaredSteps } from "./shipSteps.ts";
import { SELF, sh } from "./testing/shipStepsFixture.ts";
import type { ShipQueueDeps } from "./types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const HOST = NodeOS.hostname().split(".")[0]!;
const ENTRY = NodePath.join(import.meta.dirname, "testing", "passCliEntry.ts");
const ENTER = (stage: string) =>
  `[ -n "\${SHIP_QUEUE_JOB:-}\${SHIP_QUEUE_PASS_ENTERED:-}" ] || ! command -v ship-queue >/dev/null 2>&1 || exec ship-queue pass enter ${stage} -- "$0" "$@"`;

/** The repo's step: each run says what it saw; markers in the tree say how it ends. */
const passSteps = (events: string) => `#!/usr/bin/env bash
EVENTS=${JSON.stringify(events)}
case "$1" in
  install) echo "install \${SHIP_QUEUE_JOB:-?}" >> "$EVENTS" ;;
  ci) ${ENTER("ci")}
      echo "ci \${SHIP_QUEUE_JOB:-?} body=\${SHIP_QUEUE_BODYFILE:+yes}" >> "$EVENTS"
      [ -z "\${SHIP_QUEUE_BODYFILE:-}" ] || cp "$SHIP_QUEUE_BODYFILE" "$EVENTS.body"
      echo "pass-record: complete" ;;
  gate) ${ENTER("merge")}
      dop=host; [ -d "\${DOPPLER_CONFIG_DIR:-/nonexistent}" ] && [ -z "$(ls -A "$DOPPLER_CONFIG_DIR")" ] && dop=empty
      echo "gate \${SHIP_QUEUE_JOB:-?} entered=\${SHIP_QUEUE_PASS_ENTERED:-0} ci=\${SHIP_QUEUE_CI:-0} token=\${HCLOUD_TOKEN:-none} doppler=$dop body=\${SHIP_QUEUE_BODYFILE:-none} base=\${SHIP_QUEUE_BASE_REF:-} args=$*" >> "$EVENTS"
      [ ! -f gate-exit ] || exit "$(cat gate-exit)"
      printf 'pass-record-report: begin\\n{"drawCalls": 7}\\npass-record-report: end\\n'
      if [ -f gate-incomplete ]; then echo "pass-record: incomplete no database"; else echo "pass-record: complete"; fi ;;
  dgate) echo "dgate \${SHIP_QUEUE_CI:-0}" >> "$EVENTS"; echo "pass-record: complete" ;;
esac
`;

function declaration(extra = ""): string {
  return [
    "base_ref=origin/main",
    "ship_repo=sample-repo",
    "ship_gh_repo=acme-fixture/sample-repo",
    "ship_install=scripts/ship/pass.sh install",
    "ship_ci=scripts/ship/pass.sh ci",
    "ship_merge_gate=scripts/ship/pass.sh gate",
    "ship_deploy_gate=scripts/ship/pass.sh dgate",
    "ship_pass_record=ci",
    "ship_pass_record=merge",
    "ship_pass_record=deploy",
    "ship_pass_exclude=evidence/",
    extra,
    "",
  ].join("\n");
}

interface Captured {
  out: string;
  err: string;
}

function makePassRepo(options: { readonly declaration?: string } = {}) {
  const tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-pass-")));
  cleanups.push(() => NodeFS.rmSync(tmp, { recursive: true, force: true }));
  const remote = NodePath.join(tmp, "remotes", "acme-fixture", "sample-repo.git");
  NodeFS.mkdirSync(remote, { recursive: true });
  sh(remote, ["init", "-q", "--bare", "-b", "main"]);
  const primary = NodePath.join(tmp, "sample-repo");
  const events = NodePath.join(tmp, "events");
  sh(tmp, ["clone", "-q", remote, primary]);
  sh(primary, ["config", "user.name", "Fixture Lane"]);
  sh(primary, ["config", "user.email", "lane@example.invalid"]);
  NodeFS.mkdirSync(NodePath.join(primary, "scripts", "ship"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(primary, "evidence"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(primary, "evidence", "receipt.json"), "0\n");
  NodeFS.writeFileSync(NodePath.join(primary, "README.md"), "# sample\n");
  NodeFS.writeFileSync(
    NodePath.join(primary, ".tree-guard.conf"),
    options.declaration ?? declaration(),
  );
  NodeFS.writeFileSync(NodePath.join(primary, "scripts", "ship", "pass.sh"), passSteps(events));
  sh(primary, ["add", "-A"]);
  sh(primary, ["commit", "-q", "-m", "init"]);
  sh(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  sh(primary, ["remote", "set-head", "origin", "main"]);

  const home = NodePath.join(tmp, "home");
  const dataRoot = NodePath.join(tmp, "data");
  const bin = NodePath.join(tmp, "bin");
  for (const d of [home, dataRoot, bin]) NodeFS.mkdirSync(d, { recursive: true });
  const manifest = NodePath.join(tmp, "ci-hosts.json");
  NodeFS.writeFileSync(
    manifest,
    JSON.stringify({
      schema: 1,
      hosts: [{ name: HOST, ssh: null, role: "ci", data_root: dataRoot }],
      toolchain: {
        git: { version: "*", probe: "git --version", install: null, base: true },
      },
    }),
  );
  const root = NodePath.join(tmp, "queue");
  // `ship-queue` as a host has it on PATH: this branch's pass forms.
  NodeFS.writeFileSync(
    NodePath.join(bin, "ship-queue"),
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(ENTRY)} "$@"\n`,
    { mode: 0o755 },
  );
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOST_GUARDS_TEST: "1",
    SHIP_QUEUE_CI_HOSTS: manifest,
    SHIP_QUEUE_ROOT: root,
    SHIP_QUEUE_REMOTE_WORKERS: "none",
    SHIP_QUEUE_JOB: undefined,
    SHIP_QUEUE_PASS_ENTERED: undefined,
    SHIP_QUEUE_BODYFILE: undefined,
    // The outer CI's own names never reach the fixture's caller: it is a person at a terminal.
    SHIP_QUEUE_CI: undefined,
    CI: undefined,
    PLAYBOOK_EVIDENCE_JOB: undefined,
    PLAYBOOK_EVIDENCE_DIR: undefined,
    HCLOUD_TOKEN: "live-token",
    GIT_AUTHOR_NAME: "Fixture Lane",
    GIT_AUTHOR_EMAIL: "lane@example.invalid",
    GIT_COMMITTER_NAME: "Fixture Lane",
    GIT_COMMITTER_EMAIL: "lane@example.invalid",
  };
  const deps: ShipQueueDeps = {
    root,
    run: nodeProcessRunner,
    forge: {} as ShipQueueDeps["forge"],
    guard: { inspect: () => undefined, check: async () => ({ ok: false }) },
    secretScan: async () => [],
    hygieneScan: async () => ({ kind: "skip", log: "" }),
    commentHygieneScan: async () => ({ ok: true }),
    clock: { now: () => "2026-01-01T00:00:00.000Z" },
    isProcessAlive,
    self: SELF,
    watcherWaitMs: 0,
  };
  const lane = (branch: string, files: Record<string, string> = {}) => {
    const wt = NodePath.join(tmp, "worktrees", branch.replace(/\//g, "-"));
    sh(primary, ["worktree", "add", "-q", "-b", branch, wt, "origin/main"]);
    commit(wt, files, `work on ${branch}`);
    return wt;
  };
  const commit = (wt: string, files: Record<string, string>, message: string) => {
    for (const [file, text] of Object.entries(files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(wt, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(wt, file), text);
    }
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-q", "--allow-empty", "-m", message]);
  };
  /** `ship-queue pass ARGS` in CWD, in this process. */
  const pass = async (
    cwd: string,
    args: ReadonlyArray<string>,
    over: Partial<PassContext["pass"]> = {},
    extraEnv: Record<string, string | undefined> = {},
  ): Promise<Captured & { code: number }> => {
    const cap: Captured = { out: "", err: "" };
    const io = {
      stdout: (t: string) => void (cap.out += t),
      stderr: (t: string) => void (cap.err += t),
      env: { ...env, ...extraEnv },
      cwd,
    };
    const code = await runPass(
      { root, io, deps, pass: { ...defaultPassDeps(io, deps), ...over } },
      args,
    );
    return { ...cap, code };
  };
  const readEvents = () => {
    try {
      return NodeFS.readFileSync(events, "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  return { tmp, root, primary, env, bin, deps, lane, commit, pass, readEvents, events };
}

describe("ship-queue pass", () => {
  it("prints usage on stderr and exits 1 for a form it does not know", async () => {
    const f = makePassRepo();
    const none = await f.pass(f.primary, []);
    expect(none.code).toBe(1);
    expect(none.err).toMatch(/^ship-queue: usage: pass run STAGE \[DIR\] \| pass query STAGE/);
    expect((await f.pass(f.primary, ["enter", "merge", "x"])).code).toBe(1);
    expect((await f.pass(f.primary, ["run"])).code).toBe(1);
    expect((await f.pass(f.primary, ["report", "a", "b", "c"])).code).toBe(1);
  });

  it("stages: the stages the default branch records, deploy included", async () => {
    const f = makePassRepo();
    const res = await f.pass(f.primary, ["stages"]);
    expect(res).toMatchObject({ code: 0, out: "ci merge deploy\n" });
    expect((await f.pass(f.tmp, ["stages"])).code).toBe(1);
  });

  it("run merge: records a claim, the queue host takes it, and query and report read it", async () => {
    const f = makePassRepo();
    const wt = f.lane("feat/gate", { "src.txt": "one\n" });
    const ran = await f.pass(wt, ["run", "merge"]);
    expect(ran.err).not.toContain("not recorded");
    expect(ran.code).toBe(0);
    expect(ran.out).toMatch(
      new RegExp(`^pass-record merge: recorded \\(${HOST}, tree [0-9a-f]{12}\\)$`, "m"),
    );
    // The gate ran as a job's step here: the CI's names, no vendor token, an empty Doppler login, no body.
    const [gate] = f.readEvents().filter((e) => e.startsWith("gate "));
    expect(gate).toMatch(
      /^gate pass-run entered=0 ci=1 token=none doppler=empty body=none base=refs\/ship-queue\/base\/pass-run-\d+ args=gate$/,
    );
    expect(f.readEvents()).toContain("install pass-run");
    expect(
      NodeFS.readdirSync(NodePath.join(f.root, "pass-outbox", "sample-repo", "merge")),
    ).toHaveLength(1);
    expect(
      NodeFS.readdirSync(NodePath.join(f.root, "pass-records", "sample-repo", "merge")),
    ).toHaveLength(1);
    // No pin and no run mark are left behind.
    expect(sh(wt, ["for-each-ref", "refs/ship-queue/"])).toBe("");
    expect(NodeFS.readdirSync(NodePath.join(f.root, "pass-runs"))).toEqual([]);

    const query = await f.pass(wt, ["query", "merge"]);
    expect(query.code).toBe(0);
    expect(query.out).toMatch(
      new RegExp(
        `^pass-record merge: reused \\(${HOST}, \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\)\\n$`,
      ),
    );
    const report = await f.pass(wt, ["report", "merge"]);
    expect(report).toMatchObject({ code: 0, out: '{"drawCalls": 7}\n' });
    expect((await f.pass(wt, ["report", "ci"])).err).toBe(
      "ship-queue: pass report: merge or deploy (a CI's report is its job log)\n",
    );

    // A change only under an excluded path keeps the key; any other change does not.
    f.commit(wt, { "evidence/receipt.json": "1\n" }, "the evidence the run wrote");
    expect((await f.pass(wt, ["query", "merge"])).code).toBe(0);
    f.commit(wt, { "src.txt": "two\n" }, "a real change");
    const miss = await f.pass(wt, ["query", "merge"]);
    expect(miss).toMatchObject({
      code: 1,
      out: "pass-record merge: none (no record of this tree)\n",
    });
    expect((await f.pass(wt, ["report", "merge"])).out).toBe("no report of this tree\n");

    const outbox = await f.pass(wt, ["outbox"]);
    expect(outbox.out.trim().split("\n").at(-1)).toBe("END");
    expect(outbox.out.trim().split("\n")).toHaveLength(2);
    // The claim is taken again: a record no newer than it is rewritten, as the legacy store does.
    expect((await f.pass(wt, ["pull"])).out).toBe("pass-record: 1 claim(s) taken\n");
    expect((await f.pass(wt, ["pull", "elsewhere"])).err).toMatch(
      /^ship-queue: elsewhere is not a CI host in /,
    );
  });

  it("run: a step that does not say it was complete records nothing; the entered run keeps its status", async () => {
    const f = makePassRepo();
    const wt = f.lane("feat/partial", { "gate-incomplete": "x\n" });
    const ran = await f.pass(wt, ["run", "merge"]);
    expect(ran.code).toBe(1);
    expect(ran.err).toContain(
      "pass-record merge: not recorded (the step did not say 'pass-record: complete')\n",
    );
    const entered = await f.pass(wt, ["run", "--entered", "merge", wt]);
    expect(entered.code).toBe(0);
    const failed = f.lane("feat/fails", { "gate-exit": "3\n" });
    const res = await f.pass(failed, ["run", "--entered", "merge"]);
    expect(res.code).toBe(3);
    expect(res.err).toContain("pass-record merge: not recorded (the run failed, exit 3)\n");
    expect(NodeFS.existsSync(NodePath.join(f.root, "pass-records"))).toBe(false);
  });

  it("run: refuses a checkout with uncommitted files, a HEAD without the base, and an unknown host", async () => {
    const f = makePassRepo();
    const wt = f.lane("feat/dirty");
    NodeFS.writeFileSync(NodePath.join(wt, "stray.txt"), "x\n");
    const dirty = await f.pass(wt, ["run", "merge"]);
    expect(dirty).toMatchObject({ code: 1 });
    expect(dirty.err).toBe(
      `ship-queue: ${wt} has uncommitted files outside the excluded paths: a record is of a commit's tree. Commit or remove them first\n`,
    );
    // An uncommitted file under an excluded path is not work.
    NodeFS.rmSync(NodePath.join(wt, "stray.txt"));
    NodeFS.writeFileSync(NodePath.join(wt, "evidence", "new.json"), "{}\n");
    expect((await f.pass(wt, ["run", "merge"])).code).toBe(0);

    sh(f.primary, ["commit", "-q", "--allow-empty", "-m", "main moves"]);
    sh(f.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    const behind = await f.pass(wt, ["run", "merge"]);
    expect(behind.err).toMatch(
      /^ship-queue: HEAD does not contain origin\/main \([0-9a-f]{12}\): rebase first\./,
    );

    const elsewhere = await f.pass(f.lane("feat/host"), ["run", "merge"], {
      hostname: () => "not-a-ci-host",
    });
    expect(elsewhere.err).toMatch(
      /^ship-queue: this host \(not-a-ci-host\) is not a CI host in .*ci-hosts\.json: the queue accepts no record from it\n$/,
    );
    expect((await f.pass(f.tmp, ["run", "merge", f.tmp])).err).toBe(
      `ship-queue: ${f.tmp} is not a git checkout\n`,
    );
    expect((await f.pass(wt, ["run", "merge", wt, "body.md"])).err).toBe(
      "ship-queue: pass merge takes no BODYFILE: the merge gate is given no PR body, and the body is not part of its match\n",
    );
  });

  it("ci: needs the PR body, reads it with the commits' intent blocks, and matches on it", async () => {
    const f = makePassRepo();
    const wt = f.lane("feat/ci");
    f.commit(wt, {}, "declare\n\n## Contract Intent\n- ADD surface /api/x (new route)\n");
    expect((await f.pass(wt, ["run", "ci", wt])).err).toMatch(
      /^ship-queue: pass ci needs BODYFILE/,
    );
    const body = NodePath.join(f.tmp, "body.md");
    NodeFS.writeFileSync(body, "Closes #1\n");
    const ran = await f.pass(wt, ["run", "ci", wt, body]);
    expect(ran.code).toBe(0);
    expect(NodeFS.readFileSync(`${f.events}.body`, "utf8")).toBe(
      "Closes #1\n\n## Contract Intent\n- ADD surface /api/x (new route)\n",
    );
    expect((await f.pass(wt, ["query", "ci", wt, body])).code).toBe(0);
    const other = NodePath.join(f.tmp, "other.md");
    NodeFS.writeFileSync(other, "Closes #2\n");
    expect((await f.pass(wt, ["query", "ci", wt, other])).out).toBe(
      "pass-record ci: none (the base's step scripts or the PR body changed since the record)\n",
    );
  });

  it("ci: the CI run judge's verdict decides, at its one call site", async () => {
    const f = makePassRepo();
    const wt = f.lane("feat/judged");
    const body = NodePath.join(f.tmp, "body.md");
    NodeFS.writeFileSync(body, "Closes #1\n");
    const seen: string[] = [];
    const seenWorkers: Array<number | undefined> = [];
    const judge: PassCiRunJudge = async (input) => {
      seen.push(input.output);
      seenWorkers.push(input.effectiveWorkers);
      return { verdict: "fail", reason: "ci_unmeasured" };
    };
    const res = await f.pass(wt, ["run", "ci", wt, body], { judgeCiRun: judge });
    expect(res.code).toBe(1);
    expect(res.err).toContain(
      "pass-record ci: not recorded (the run failed the CI rules: ci_unmeasured (PLAYBOOK §14))\n",
    );
    expect(seen[0]).toContain("pass-record: complete");
    expect(seenWorkers[0]).toBeGreaterThanOrEqual(1);
    // The deploy gate is never judged.
    expect((await f.pass(wt, ["run", "deploy"], { judgeCiRun: judge })).code).toBe(0);
    expect(f.readEvents()).toContain("dgate 0");
  });

  it("deploy: a deploy gate that is the merge gate's step reads the merge record", async () => {
    const f = makePassRepo({
      declaration: declaration().replace(
        "ship_deploy_gate=scripts/ship/pass.sh dgate",
        "ship_deploy_gate=scripts/ship/pass.sh gate",
      ),
    });
    const wt = f.lane("feat/deploy-as");
    expect((await f.pass(wt, ["run", "merge"])).code).toBe(0);
    expect((await f.pass(wt, ["query", "deploy"])).out).toMatch(/^pass-record deploy: reused /);
    expect((await f.pass(wt, ["report", "deploy"])).out).toBe('{"drawCalls": 7}\n');
  });

  it("a repo that does not record the stage is refused", async () => {
    const f = makePassRepo({ declaration: declaration().replace("ship_pass_record=merge\n", "") });
    const res = await f.pass(f.lane("feat/none"), ["run", "merge"]);
    expect(res.err).toBe(
      "ship-queue: sample-repo does not record a pass of merge: origin/main declares no usable ship_pass_record=merge (see the warnings above, if any)\n",
    );
  });

  it("run: waits for the repo's CI turn, and gives up after the wait", async () => {
    const f = makePassRepo();
    const wt = f.lane("feat/turn");
    const holder = NodeChildProcess.spawn("sleep", ["30"], { stdio: "ignore" });
    cleanups.push(() => holder.kill());
    const identity = { pid: holder.pid!, startTicks: processStartTicks(holder.pid!) };
    expect(tryAcquireRepoLock(f.root, "acme-fixture/sample-repo", identity, isProcessAlive)).toBe(
      true,
    );
    const res = await f.pass(wt, ["run", "merge"], {
      tickMs: 5,
      turnWaitMs: 20,
      sleep: async () => {},
    });
    expect(res.code).toBe(1);
    expect(res.err).toContain(
      `ship-queue: pass run merge waits for the CI turn of acme-fixture/sample-repo, held by: pid ${holder.pid} (held `,
    );
    expect(res.err).toContain(
      "To run the step at once, unrecorded: SHIP_QUEUE_PASS_ENTERED=1 and the same command\n",
    );
    expect(res.err).toContain(
      "ship-queue: the CI turn of acme-fixture/sample-repo did not come in 0s\n",
    );
    expect(f.readEvents().filter((e) => e.startsWith("gate"))).toEqual([]);

    const exited = new Promise((resolve) => holder.once("exit", resolve));
    let ticks = 0;
    const later = await f.pass(wt, ["run", "merge"], {
      tickMs: 1000,
      turnWaitMs: 60_000,
      sleep: async () => {
        ticks += 1;
        if (ticks === 2) {
          // The holder dies mid-wait; once it is reaped its lock is stale and the next try takes it.
          holder.kill("SIGKILL");
          await exited;
        }
      },
    });
    expect(later.err).toMatch(
      /ship-queue: pass run merge has the CI turn of acme-fixture\/sample-repo after \d+s: the run starts\n/,
    );
    expect(later.code).toBe(0);
  });
});

describe("ship-queue pass enter (a step's own first line)", () => {
  const runStep = (
    f: ReturnType<typeof makePassRepo>,
    cwd: string,
    args: ReadonlyArray<string>,
    extraEnv: Record<string, string> = {},
  ) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...f.env, ...extraEnv })) if (v !== undefined) env[k] = v;
    return NodeChildProcess.spawnSync("bash", [...args], { cwd, env, encoding: "utf8" });
  };

  it("a direct run of the declared gate becomes the recorded run, end to end through ship-queue", () => {
    const f = makePassRepo();
    const wt = f.lane("feat/direct");
    const res = runStep(f, wt, ["scripts/ship/pass.sh", "gate"]);
    expect(res.stderr).toContain(
      `ship-queue: this is the merge stage of sample-repo, which records passes: it runs as \`ship-queue pass run merge ${wt}\`\n`,
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(
      new RegExp(`^pass-record merge: recorded \\(${HOST}, tree [0-9a-f]{12}\\)$`, "m"),
    );
    expect(f.readEvents().filter((e) => e.startsWith("gate"))).toEqual([
      expect.stringMatching(/^gate pass-run entered=0 ci=1 token=none /),
    ]);
    // The entered run keeps the step's status when it cannot record.
    f.commit(wt, { "gate-incomplete": "x\n" }, "a partial gate");
    const partial = runStep(f, wt, ["scripts/ship/pass.sh", "gate"]);
    expect(partial.status).toBe(0);
    expect(partial.stderr).toContain(
      "pass-record merge: not recorded (the step did not say 'pass-record: complete')",
    );
  });

  it("runs the step as it is: a focused run, a job's stage, a changed step script, no CI body", () => {
    const f = makePassRepo();
    const wt = f.lane("feat/as-is");
    const focused = runStep(f, wt, ["scripts/ship/pass.sh", "gate", "--only", "one"]);
    expect(focused.status).toBe(0);
    expect(focused.stderr).toBe("");
    expect(f.readEvents().at(-1)).toMatch(
      /^gate \? entered=1 ci=0 token=live-token .* args=gate --only one$/,
    );

    const inJob = runStep(f, wt, ["scripts/ship/pass.sh", "gate"], { SHIP_QUEUE_JOB: "12" });
    expect(inJob.status).toBe(0);
    expect(f.readEvents().at(-1)).toMatch(/^gate 12 entered=0 /);

    const ci = runStep(f, wt, ["scripts/ship/pass.sh", "ci"]);
    expect(ci.stderr).toBe(
      `ship-queue: this run of the ci stage is not recorded: the CI reads the PR body, and none is known here. To record it: ship-queue pass run ci ${wt} BODYFILE. The step runs as it is\n`,
    );

    const changed = f.lane("feat/steps", {
      "scripts/ship/pass.sh": `${passSteps(f.events)}# the author's change\n`,
    });
    const own = runStep(f, changed, ["scripts/ship/pass.sh", "gate"]);
    expect(own.stderr).toBe(
      "ship-queue: this run of the merge stage is not recorded: this branch changes the step scripts, and a recorded run uses the base's. The step runs as it is\n",
    );
    expect(own.status).toBe(0);

    NodeFS.writeFileSync(NodePath.join(wt, "stray.txt"), "x\n");
    const dirty = runStep(f, wt, ["scripts/ship/pass.sh", "gate"]);
    expect(dirty.stderr).toBe(
      `ship-queue: this run of the merge stage is not recorded: ${wt} has uncommitted files outside the excluded paths: a record is of a commit's tree. Commit or remove them first. The step runs as it is\n`,
    );
    NodeFS.writeFileSync(NodePath.join(wt, "gate-exit"), "4\n");
    expect(runStep(f, wt, ["scripts/ship/pass.sh", "gate"]).status).toBe(4);
    expect(NodeFS.existsSync(NodePath.join(f.root, "pass-records"))).toBe(false);
  });
});

describe("pass output and the CI body", () => {
  it("a run is complete only on its own complete line, and never with incomplete anywhere", () => {
    expect(passAttested("ok\npass-record: complete\n")).toBe(true);
    expect(passAttested("  + 12.345 |   pass-record: complete\r\n")).toBe(true);
    expect(passAttested("pass-record: complete\nx pass-record: incomplete no db\n")).toBe(false);
    expect(passAttested("\x1b[32mpass-record: incomplete\x1b[0m\npass-record: complete\n")).toBe(
      false,
    );
    expect(passAttested("42 tests passed\n")).toBe(false);
    expect(passAttested("said pass-record: complete\n")).toBe(false);
  });

  it("the report is the last block between the markers, less its indent", () => {
    const out =
      "  pass-record-report: begin\n  old\n  pass-record-report: end\n" +
      '  pass-record-report: begin\n  {"a": 1}\n    nested\n  pass-record-report: end\n';
    expect(passReportOf(out)).toBe('{"a": 1}\n  nested\n');
    expect(passReportOf("pass-record-report: begin\nno end\n")).toBe("");
  });

  it("merges each commit's intent lines the body lacks, once", () => {
    const body = "Closes #1\n\n## Contract Intent\n- ADD surface /a (why)\n";
    const merged = mergeIntentBlocks(body, [
      "x\n\n## Contract Intent\n- ADD surface /a (other words)\n- REMOVE fleet b (gone)\n",
      "y\n\n### Surface Intent\n+ api /c\n",
    ]);
    expect(merged).toBe(
      "Closes #1\n\n## Contract Intent\n- REMOVE fleet b (gone)\n- ADD surface /a (why)\n\n## Surface Intent\n+ api /c\n",
    );
  });

  it("remote pass run asks the queue host to sync exceptions.json before running CI, fails closed on refusal, and warns when unreachable", async () => {
    const fx = makePassRepo();
    const workerHome = fx.env.HOME!;
    const manifestPath = fx.env.SHIP_QUEUE_CI_HOSTS!;
    const dataRoot = NodePath.join(fx.tmp, "data");
    const queueHome = NodePath.join(fx.tmp, "queue-home");
    const remoteExc = NodePath.join(workerHome, ".local", "lib", "exceptions.json");
    const queueExc = NodePath.join(queueHome, ".local", "lib", "exceptions.json");
    const payload = '{"repos":{"sample-repo":{"playbook":{"*":"waived"}}}}\n';
    NodeFS.mkdirSync(NodePath.dirname(queueExc), { recursive: true });
    NodeFS.writeFileSync(queueExc, payload, { mode: 0o644 });

    // Manifest declares a separate queue host (ssh: null) and this host as a remote worker (ssh: worker-ssh).
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "queue-ctrl", ssh: null, role: "ci", data_root: dataRoot },
          { name: HOST, ssh: "worker-ssh", role: "ci", data_root: dataRoot },
        ],
        toolchain: {
          git: { version: "*", probe: "git --version", install: null, base: true },
        },
      }),
    );

    const wt = fx.lane("feat/remote-pass-exc", { "README.md": "# updated\n" });
    const bodyFile = NodePath.join(fx.tmp, "body.md");
    NodeFS.writeFileSync(bodyFile, "Closes #1\n");

    // 1. Queue host online: syncs exceptions.json onto this host before CI runs.
    const remoteCmds: string[] = [];
    const okRes = await fx.pass(wt, ["run", "ci", wt, bodyFile], {
      runRemote: async (alias, script) => {
        remoteCmds.push(`${alias}:${script}`);
        if (script.includes("hosts sync") && script.includes("--exceptions-only")) {
          const synced = await syncExceptionsToRemoteHost({
            host: { name: HOST, ssh: "worker-ssh" },
            homeDir: queueHome,
            runRemote: async (_ssh, pyScript, opts) => {
              const r = NodeChildProcess.spawnSync("bash", ["-c", pyScript], {
                cwd: workerHome,
                env: { ...process.env, HOME: workerHome },
                input: opts?.stdin ?? "",
                encoding: "utf8",
              });
              return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
            },
          });
          return synced.ok
            ? { exitCode: 0, stdout: `synced ${HOST}: ~/.local/lib/exceptions.json\n`, stderr: "" }
            : { exitCode: 1, stdout: "", stderr: `exceptions.json: ${synced.error}\n` };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(okRes.code, okRes.err + okRes.out).toBe(0);
    expect(
      remoteCmds.some(
        (c) =>
          c.startsWith("queue-ctrl:") &&
          c.includes(`ship-queue hosts sync '${HOST}' --exceptions-only`),
      ),
    ).toBe(true);
    expect(NodeFS.readFileSync(remoteExc, "utf8")).toBe(payload);

    // 2. Queue host refuses sync (even with OpenSSH warnings before `refused:`): fails closed without running CI.
    NodeFS.rmSync(fx.events, { force: true });
    const refusedRes = await fx.pass(wt, ["run", "ci", wt, bodyFile], {
      runRemote: async (_alias, script) => {
        if (script.includes("hosts sync") && script.includes("--exceptions-only")) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `ship-queue hosts sync: ${HOST}: exceptions.json: ** WARNING: connection is not using a post-quantum key exchange\nrefused: /home/ci/.local/lib/exceptions.json is a symlink or non-regular file\n`,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(refusedRes.code).toBe(1);
    expect(refusedRes.err).toContain("exceptions sync refused");
    expect(NodeFS.existsSync(fx.events)).toBe(false);

    // 3. Queue host unreachable: warns clearly and continues with this host's existing copy.
    const offlineRes = await fx.pass(wt, ["run", "ci", wt, bodyFile], {
      runRemote: async () => ({
        exitCode: 255,
        stdout: "",
        stderr: "ssh: connect to host queue-ctrl: Connection timed out",
      }),
    });
    expect(offlineRes.code, offlineRes.err + offlineRes.out).toBe(0);
    expect(offlineRes.err).toContain("queue-ctrl could not sync exceptions.json from here");
  });

  it("ignores SHIP_QUEUE_CI_HOSTS in defaultPassDeps unless HOST_GUARDS_TEST=1", () => {
    const fx = makePassRepo();
    const withoutFlag = defaultPassDeps(
      {
        stdout: () => {},
        stderr: () => {},
        env: { SHIP_QUEUE_CI_HOSTS: "/tmp/forged-ci-hosts.json" },
        cwd: fx.primary,
      },
      fx.deps,
    );
    expect(withoutFlag.manifestPath).toBeUndefined();

    const withFlag = defaultPassDeps(
      {
        stdout: () => {},
        stderr: () => {},
        env: { SHIP_QUEUE_CI_HOSTS: "/tmp/forged-ci-hosts.json", HOST_GUARDS_TEST: "1" },
        cwd: fx.primary,
      },
      fx.deps,
    );
    expect(withFlag.manifestPath).toBe("/tmp/forged-ci-hosts.json");
  });

  it("composes commit Contract Intent into queued CI body and reuses matching pass records", async () => {
    const fx = makePassRepo();
    const wt = NodePath.join(fx.tmp, "wt-compose-body");
    sh(fx.primary, ["worktree", "add", "-q", "-b", "feat/compose-ci-body", wt, "origin/main"]);
    NodeFS.writeFileSync(NodePath.join(wt, "feature.txt"), "hello\n");
    sh(wt, ["add", "feature.txt"]);
    sh(wt, [
      "commit",
      "-q",
      "-m",
      "feat: add endpoint\n\n## Contract Intent\n- ADD surface GET /api/ping (health check)\n",
    ]);

    const onto = sh(fx.primary, ["rev-parse", "origin/main"]).trim();
    const head = sh(wt, ["rev-parse", "HEAD"]).trim();
    const rawBody = "Closes #123\n\nPlain PR body without contract block.\n";
    const { record: job } = createJob(
      fx.root,
      {
        repo: "acme-fixture/sample-repo",
        primary: fx.primary,
        worktree: wt,
        branch: "feat/compose-ci-body",
        base_branch: "main",
        remote: "origin",
        title: "feat: compose body",
        head_sha: head,
      },
      rawBody,
      fx.deps.clock,
    );

    const prevManifest = process.env.SHIP_QUEUE_CI_HOSTS;
    const prevTestFlag = process.env.HOST_GUARDS_TEST;
    process.env.SHIP_QUEUE_CI_HOSTS = fx.env.SHIP_QUEUE_CI_HOSTS;
    process.env.HOST_GUARDS_TEST = "1";
    try {
      const outcome = await runDeclaredSteps(fx.deps, job, { onto, head });
      expect(outcome).toEqual({ kind: "pass" });
      const seenBody = NodeFS.readFileSync(`${fx.events}.body`, "utf8");
      expect(seenBody).toContain("Closes #123");
      expect(seenBody).toContain("## Contract Intent");
      expect(seenBody).toContain("- ADD surface GET /api/ping (health check)");

      // A second queued run for the same tree + composed body reuses the recorded CI pass without re-running CI.
      const eventsBefore = NodeFS.readFileSync(fx.events, "utf8");
      const { record: job2 } = createJob(
        fx.root,
        {
          repo: "acme-fixture/sample-repo",
          primary: fx.primary,
          worktree: wt,
          branch: "feat/compose-ci-body",
          base_branch: "main",
          remote: "origin",
          title: "feat: compose body",
          head_sha: head,
        },
        rawBody,
        fx.deps.clock,
      );
      const reusedOutcome = await runDeclaredSteps(fx.deps, job2, { onto, head });
      expect(reusedOutcome).toEqual({ kind: "pass" });
      expect(NodeFS.readFileSync(fx.events, "utf8")).toBe(eventsBefore);
    } finally {
      if (prevManifest === undefined) delete process.env.SHIP_QUEUE_CI_HOSTS;
      else process.env.SHIP_QUEUE_CI_HOSTS = prevManifest;
      if (prevTestFlag === undefined) delete process.env.HOST_GUARDS_TEST;
      else process.env.HOST_GUARDS_TEST = prevTestFlag;
    }
  });
});
