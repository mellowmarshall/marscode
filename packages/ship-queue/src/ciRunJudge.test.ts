// oxlint-disable effecttsgo/node-builtin-import -- Integration tests drive real git repos, a real CI script and the real runlog bin.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ciRunIsJudged, judgeCiRun } from "./ciRunJudge.ts";
import { codePointOrder, pyFixed } from "./ciRunJudgeRules.ts";
import { nodeProcessRunner as run } from "./nodeProcess.ts";

const RUNLOG_BIN = NodeURL.fileURLToPath(new URL("../../runlog/src/bin.ts", import.meta.url));
const ONE = '{"suites": ["one"], "full": false, "reason": "by path"}';
const AB = '{"suites": ["a", "b"], "full": false, "reason": "by path"}';
const BLOCK = { ci: { parallel: 4, always: [], select: "bash select.sh" } };

/** The repo's CI: prints a selection, then runs its suites through the real runlog. */
const CI_SH = `#!/bin/bash
rl() { "$NODE" "$RUNLOG_BIN" "$@"; }
busy() { "$NODE" -e 'const e = Date.now() + 11000; while (Date.now() < e) {}'; }
echo "ci-select: $(cat printed.json 2>/dev/null || bash select.sh)"
case "$1" in
  ok) rl --ci-suite one -- echo "the suite's own output" ;;
  stray) rl --ci-suite one -- true; rl --ci-suite two -- true ;;
  imitate) rl --ci-suite one -- bash -c 'echo "ci-suite: begin ghost pid=$PPID by=runlog"' ;;
  bypass) rl --ci-suite one -- bash -c 'echo "ci-suite: end one pass pid=$PPID cpu=9 by=runlog" > /proc/$PPID/fd/1' ;;
  nested) rl --ci-suite one -- "$NODE" "$RUNLOG_BIN" --ci-suite inner -- true ;;
  forged-cpu) rl --ci-suite one -- true; echo "ci-suite: end two pass pid=7 cpu=1.2.3 by=runlog" ;;
  always) rl --ci-suite one -- true & rl --ci-suite "./playbook check" -- true; wait ;;
  parallel) rl --ci-suite a -- bash -c "$(declare -f busy); busy" & rl --ci-suite b -- bash -c "$(declare -f busy); busy"; wait ;;
  serial) rl --ci-suite a -- bash -c "$(declare -f busy); busy"; rl --ci-suite b -- bash -c "$(declare -f busy); busy" ;;
  idle) rl --ci-suite a -- sleep 11 & rl --ci-suite b -- sleep 11; wait ;;
  failed) rl --ci-suite one -- false || true ;;
  only-a) rl --ci-suite a -- true ;;
esac
`;

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) NodeFS.rmSync(r, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  return NodeChildProcess.execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

interface Repo {
  readonly dir: string;
  /** The commit before the ci block, and the one that adopts it. */
  readonly noBlock: string;
  readonly adopted: string;
}

/** A real git repo: CI script, selector printing SELECTION, the change's own PLAYBOOK, and a base without/with the block. */
function makeRepo(
  opts: { selection?: string; printed?: string; select?: string; playbook?: string | null } = {},
): Repo {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ci-run-judge-")),
  );
  roots.push(dir);
  NodeFS.writeFileSync(NodePath.join(dir, "ci.sh"), CI_SH, { mode: 0o755 });
  NodeFS.writeFileSync(
    NodePath.join(dir, "select.sh"),
    `cat <<'EOF'\n${opts.selection ?? ONE}\nEOF\n`,
  );
  if (opts.printed !== undefined)
    NodeFS.writeFileSync(NodePath.join(dir, "printed.json"), opts.printed);
  git(dir, "init", "-q");
  git(
    dir,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "before",
  );
  const noBlock = git(dir, "rev-parse", "HEAD");
  const block = { ci: { ...BLOCK.ci, select: opts.select ?? BLOCK.ci.select } };
  NodeFS.writeFileSync(NodePath.join(dir, "playbook.json"), JSON.stringify(block));
  git(dir, "add", "playbook.json");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "adopt");
  const adopted = git(dir, "rev-parse", "HEAD");
  if (opts.playbook === null) NodeFS.rmSync(NodePath.join(dir, "playbook.json"));
  else if (opts.playbook !== undefined)
    NodeFS.writeFileSync(NodePath.join(dir, "playbook.json"), opts.playbook);
  return { dir, noBlock, adopted };
}

/** The stage stamper, in the stage's own shell: each line as `  +SSSS.sss | line`, timed as it arrives. */
const STAMP_SH = `t0=\${EPOCHREALTIME//[!0-9]/}
bash ci.sh "$1" 2>&1 | while IFS= read -r l || [ -n "$l" ]; do
  us=$(( \${EPOCHREALTIME//[!0-9]/} - t0 ))
  if [ "$2" = stamp ]; then printf '  +%9s | %s\\n' "$((us / 1000000)).$(printf %03d $((us % 1000000 / 1000)))" "$l"
  else printf '%s\\n' "$l"; fi
done`;

/** Runs the repo's CI as the queue's stage does; its runlogs write into a real pipe, as under the legacy stamper. */
function runCi(repo: Repo, mode: string, stamp = true): Promise<string> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "bash",
      ["-c", STAMP_SH, "stage", mode, stamp ? "stamp" : "plain"],
      {
        cwd: repo.dir,
        env: { ...process.env, NODE: process.execPath, RUNLOG_BIN, SHIP_QUEUE_DATA_ROOT: repo.dir },
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

async function judge(
  repo: Repo,
  output: string,
  extra: { runId?: string; overrideOk?: boolean } = {},
) {
  return judgeCiRun({
    run,
    runId: extra.runId ?? "1001",
    worktree: repo.dir,
    base: repo.adopted,
    output,
    ...extra,
  });
}

describe("ciRunIsJudged", () => {
  it("judges a run once either the change or the base has adopted ci.parallel, and says when neither has", async () => {
    const repo = makeRepo();
    expect(await ciRunIsJudged({ run, worktree: repo.dir, base: repo.adopted })).toEqual({
      judged: true,
      line: "",
    });
    // The change that first adopts ci.parallel is judged too because the queue runs its scripts.
    expect(await ciRunIsJudged({ run, worktree: repo.dir, base: repo.noBlock })).toEqual({
      judged: true,
      line: "",
    });
    const neither = makeRepo({ playbook: null });
    const before = await ciRunIsJudged({ run, worktree: neither.dir, base: neither.noBlock });
    expect(before).toEqual({
      judged: false,
      line: "ci-run: not judged: neither the change nor the base has adopted runlog yet (PLAYBOOK §14)",
    });
  });

  it("judges a base it cannot read, never skips it", async () => {
    const repo = makeRepo({ playbook: null });
    const zero = "0".repeat(40);
    expect(await ciRunIsJudged({ run, worktree: repo.dir, base: zero })).toEqual({
      judged: true,
      line: `ci-run: judged: the base (${zero}) cannot be read, so its adoption of runlog is not known (PLAYBOOK §14)`,
    });
    expect((await ciRunIsJudged({ run, worktree: repo.dir, base: "" })).line).toContain(
      "the base (none)",
    );
  });

  it("does not count a ci.parallel under 2 or not an integer as adopted, and accepts ci.parallel: 'auto'", async () => {
    const repo = makeRepo({ playbook: JSON.stringify({ ci: { parallel: 1 } }) });
    git(repo.dir, "add", "playbook.json");
    git(repo.dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "one");
    expect((await ciRunIsJudged({ run, worktree: repo.dir, base: "HEAD" })).judged).toBe(false);

    const autoRepo = makeRepo({
      playbook: JSON.stringify({ ci: { parallel: "auto", always: [], select: "bash select.sh" } }),
    });
    expect(
      (await ciRunIsJudged({ run, worktree: autoRepo.dir, base: autoRepo.noBlock })).judged,
    ).toBe(true);
    const vAuto = await judgeCiRun({
      run,
      runId: "1002",
      worktree: autoRepo.dir,
      base: autoRepo.adopted,
      output: await runCi(autoRepo, "ok"),
      effectiveWorkers: 6,
    });
    expect(vAuto.ok).toBe(true);

    // Explicit numeric ci.parallel=8 keeps its declared invariant untouched even when
    // effectiveWorkers is lower; repos opt into adaptive judging by declaring ci.parallel: "auto".
    const numericEightRepo = makeRepo({
      selection: '{"suites": ["a", "b", "c", "d"], "full": false, "reason": "by path"}',
      playbook: JSON.stringify({ ci: { parallel: 8, always: [], select: "bash select.sh" } }),
    });
    const autoFourRepo = makeRepo({
      selection: '{"suites": ["a", "b", "c", "d"], "full": false, "reason": "by path"}',
      playbook: JSON.stringify({ ci: { parallel: "auto", always: [], select: "bash select.sh" } }),
    });
    // Four 20s suites in 2 waves of 2 (wall 52s -> saved 28s): fails against 8 workers (28 < 30),
    // passes under ci.parallel: "auto" when effectiveWorkers=2 (ideal=40s, could=40s, saved=28 >= 20).
    const twoWaveOut = [
      '  +    0.010 | ci-select: {"suites": ["a", "b", "c", "d"], "full": false, "reason": "by path"}',
      "  +    0.020 | ci-suite: begin a pid=11 by=runlog",
      "  +    0.020 | ci-suite: begin b pid=12 by=runlog",
      "  +   20.020 | ci-suite: end a pass pid=11 cpu=5.0 by=runlog",
      "  +   20.020 | ci-suite: end b pass pid=12 cpu=5.0 by=runlog",
      "  +   32.020 | ci-suite: begin c pid=13 by=runlog",
      "  +   32.020 | ci-suite: begin d pid=14 by=runlog",
      "  +   52.020 | ci-suite: end c pass pid=13 cpu=5.0 by=runlog",
      "  +   52.020 | ci-suite: end d pass pid=14 cpu=5.0 by=runlog",
    ].join("\n");
    const strictNumeric = await judgeCiRun({
      run,
      runId: "1003",
      worktree: numericEightRepo.dir,
      base: numericEightRepo.adopted,
      output: twoWaveOut,
      effectiveWorkers: 2,
    });
    expect(strictNumeric.ok).toBe(false);
    expect(strictNumeric.ok ? "" : strictNumeric.reason).toBe("ci_serial");
    const autoLoaded = await judgeCiRun({
      run,
      runId: "1003",
      worktree: autoFourRepo.dir,
      base: autoFourRepo.adopted,
      output: twoWaveOut,
      effectiveWorkers: 2,
    });
    expect(autoLoaded.ok).toBe(true);

    // 1-core hosts (effectiveWorkers: 1) are honored under ci.parallel: "auto" without weakening
    // explicit numeric ci.parallel declarations.
    const autoAbRepo = makeRepo({
      selection: AB,
      playbook: JSON.stringify({ ci: { parallel: "auto", always: [], select: "bash select.sh" } }),
    });
    const serialTwoOut = [
      `  +    0.010 | ci-select: ${AB}`,
      "  +    0.020 | ci-suite: begin a pid=21 by=runlog",
      "  +   20.020 | ci-suite: end a pass pid=21 cpu=5.0 by=runlog",
      "  +   20.030 | ci-suite: begin b pid=22 by=runlog",
      "  +   40.030 | ci-suite: end b pass pid=22 cpu=5.0 by=runlog",
    ].join("\n");
    const oneCoreAuto = await judgeCiRun({
      run,
      runId: "1004",
      worktree: autoAbRepo.dir,
      base: autoAbRepo.adopted,
      output: serialTwoOut,
      effectiveWorkers: 1,
    });
    expect(oneCoreAuto.ok).toBe(true);
  });
});

describe("judgeCiRun on a real CI's runlog output", () => {
  it("passes a stage that prints its selection and measures a quick suite", async () => {
    const repo = makeRepo();
    const output = await runCi(repo, "ok");
    expect(output).toMatch(/^ {2}\+ *\d+\.\d{3} \| ci-suite: begin one pid=\d+ by=runlog$/m);
    const v = await judge(repo, output);
    expect(v.ok).toBe(true);
    expect(v.lines[0]).toMatch(/^ci-run: ci\.select ran in \d+\.\ds$/);
    expect(v.lines.slice(1)).toEqual([
      'ci-run: selection: {"full": false, "suites": 1} (by path)',
      "ci-run: 1 suite(s) measured, parallel and within the selection",
    ]);
  });

  it("fails a change that drops its own ci block as unmeasured, and a playbook.json that is no object", async () => {
    for (const playbook of [null, "[]", "not json"]) {
      const repo = makeRepo({ playbook });
      const v = await judge(repo, await runCi(repo, "ok"));
      expect(v).toEqual({
        ok: false,
        reason: "ci_unmeasured",
        lines: [
          "ci-run: playbook.json ci.parallel is not 2 or more, so the run cannot be judged (PLAYBOOK §14)",
          "ci-run FAILED: ci_unmeasured (PLAYBOOK §14)",
        ],
      });
    }
  });

  it("fails a suite outside the selection; a proved override passes it loudly, only for a queued job", async () => {
    const repo = makeRepo();
    const output = await runCi(repo, "stray");
    const v = await judge(repo, output);
    expect(v.ok).toBe(false);
    expect(v.ok ? "" : v.reason).toBe("ci_unselected");
    expect(v.lines).toContain("ci-run: suite(s) outside the selection and ci.always ran: two");
    expect(v.lines.at(-1)).toBe("ci-run FAILED: ci_unselected (PLAYBOOK §14)");
    const over = await judge(repo, output, { overrideOk: true });
    expect(over.ok).toBe(true);
    expect(over.lines.at(-1)).toBe("ci-run OVERRIDDEN: ci_unselected (owner submit override)");
    const hand = await judge(repo, output, { overrideOk: true, runId: "pass-run-432" });
    expect(hand.ok).toBe(false);
  });

  it("fails a CI that prints a selection other than the one ci.select gives", async () => {
    const repo = makeRepo({ printed: AB });
    const v = await judge(repo, await runCi(repo, "ok"));
    expect(v.ok ? "" : v.reason).toBe("ci_unselected");
    expect(v.lines).toContain(
      "ci-run: the CI printed a selection (2 suite(s)) that is not the one ci.select gives for this change (1 suite(s)): a CI runs what the declared selector selects",
    );
  });

  it("fails a selection whose suites are not names, and a run with no ci-select line, never a crash", async () => {
    const bad = makeRepo({ printed: '{"suites": [{}], "full": false}' });
    const v = await judge(bad, await runCi(bad, "ok"));
    expect(v.lines).toContain(
      'ci-run: the CI printed a `ci-select:` line that is not the selection JSON: {"suites": [{}], "full": false} (PLAYBOOK §14)',
    );
    const repo = makeRepo();
    const queueLine = `  ci-select: ${ONE}`;
    const output = (await runCi(repo, "ok")).replace(/^.*\| ci-select: .*$/m, queueLine);
    const none = await judge(repo, output);
    expect(none.ok ? "" : none.reason).toBe("ci_unselected");
    expect(none.lines).toContain("ci-run: the CI printed no `ci-select:` line (PLAYBOOK §14)");
  });

  it("measures only runlog's own lines: imitated and nested lines are the suite's output", async () => {
    for (const mode of ["imitate", "nested"]) {
      const repo = makeRepo();
      const output = await runCi(repo, mode);
      expect(output).toMatch(/\| \(the suite printed\) ci-suite: begin (ghost|inner)/);
      expect((await judge(repo, output)).ok).toBe(true);
    }
  });

  it("fails a second end written straight into runlog's stdout as unmeasured", async () => {
    const repo = makeRepo();
    const v = await judge(repo, await runCi(repo, "bypass"));
    expect(v.ok ? "" : v.reason).toBe("ci_unmeasured");
    expect(v.lines.join("\n")).toContain("one runlog wrote more than one begin, end or suite name");
  });

  it("names its own fault ci_judge_error, which no override passes", async () => {
    const repo = makeRepo();
    const v = await judge(repo, await runCi(repo, "forged-cpu"), { overrideOk: true });
    expect(v).toMatchObject({ ok: false, reason: "ci_judge_error" });
    expect(v.lines).toContain(
      "ci-run: the judge failed: ValueError: could not convert string to float: '1.2.3'",
    );
  });

  it("does not count a ci.always check as a suite, and allows any suite under a full selection", async () => {
    const repo = makeRepo({
      playbook: JSON.stringify({ ci: { ...BLOCK.ci, always: ["./playbook check"] } }),
    });
    const v = await judge(repo, await runCi(repo, "always"));
    expect(v.lines.at(-1)).toBe("ci-run: 1 suite(s) measured, parallel and within the selection");
    const full = makeRepo({ selection: '{"suites": [], "full": true, "reason": "lockfile"}' });
    const f = await judge(full, await runCi(full, "stray"));
    expect(f.ok).toBe(true);
    expect(f.lines).toContain('ci-run: selection: {"full": true, "suites": 0} (lockfile)');
  });

  it("fails output with no stage times as unmeasured", async () => {
    const repo = makeRepo();
    const v = await judge(repo, await runCi(repo, "ok", false));
    expect(v.ok ? "" : v.reason).toBe("ci_unmeasured");
    expect(v.lines).toContain(
      "ci-run: the CI output carries no stage times, so its parallelism is not measured",
    );
  });

  it("fails a suite that reports fail, a suite that never ends, and a selected suite that did not run", async () => {
    const failedRepo = makeRepo();
    const vf = await judge(failedRepo, await runCi(failedRepo, "failed"));
    expect(vf.ok ? "" : vf.reason).toBe("ci_unmeasured");
    expect(vf.lines).toContain("ci-run: suite(s) reported failure: one");

    const unclosedRepo = makeRepo();
    const unclosedOut = (await runCi(unclosedRepo, "ok")).replace(/^.*\| ci-suite: end .*$/m, "");
    const vu = await judge(unclosedRepo, unclosedOut);
    expect(vu.ok ? "" : vu.reason).toBe("ci_unmeasured");
    expect(vu.lines).toContain("ci-run: suite(s) began without completing: one");

    const missingRepo = makeRepo({ selection: AB });
    const vm = await judge(missingRepo, await runCi(missingRepo, "only-a"));
    expect(vm.ok ? "" : vm.reason).toBe("ci_unselected");
    expect(vm.lines).toContain("ci-run: selected suite(s) did not complete: b");

    // Even when full=true, any explicitly named suites must complete passing.
    const fullNamed = makeRepo({
      selection: '{"suites": ["a", "b"], "full": true, "reason": "lockfile"}',
    });
    const vfn = await judge(fullNamed, await runCi(fullNamed, "only-a"));
    expect(vfn.ok ? "" : vfn.reason).toBe("ci_unselected");
    expect(vfn.lines).toContain("ci-run: selected suite(s) did not complete: b");

    const badSelRepo = makeRepo({ select: "bash select.sh; exit 2" });
    const vbad = await judge(badSelRepo, await runCi(badSelRepo, "ok"));
    expect(vbad.ok ? "" : vbad.reason).toBe("ci_unselected");
    expect(vbad.lines).toContain("ci-run: ci.select failed (exit 2) (PLAYBOOK §14)");

    // Overlapping invocations of the same suite name: one completion cannot clear another pid's begin.
    const overlapRepo = makeRepo();
    const overlapOut = [
      `  +    0.010 | ci-select: ${ONE}`,
      "  +    0.020 | ci-suite: begin one pid=101 by=runlog",
      "  +    0.030 | ci-suite: begin one pid=102 by=runlog",
      "  +    0.040 | ci-suite: end one pass pid=101 cpu=0.1 by=runlog",
    ].join("\n");
    const vover = await judge(overlapRepo, overlapOut);
    expect(vover.ok ? "" : vover.reason).toBe("ci_unmeasured");
    expect(vover.lines).toContain("ci-run: suite(s) began without completing: one");

    // An end line without pass/fail status cannot count as completed.
    const noStatusRepo = makeRepo();
    const noStatusOut = [
      `  +    0.010 | ci-select: ${ONE}`,
      "  +    0.020 | ci-suite: begin one pid=201 by=runlog",
      "  +    0.040 | ci-suite: end one pid=201 cpu=0.1 by=runlog",
    ].join("\n");
    const vns = await judge(noStatusRepo, noStatusOut);
    expect(vns.ok ? "" : vns.reason).toBe("ci_unmeasured");
    expect(vns.lines).toContain("ci-run: suite(s) ended without pass status: one");
  });

  it("runs ci.select without the CI's tokens, with PLAYBOOK_BASE, and waits for no process it leaves behind", async () => {
    const select =
      '[ -z "$HCLOUD_TOKEN" ] && [ -n "$PLAYBOOK_BASE" ] && { (sleep 20 </dev/null >/dev/null 2>&1 &); bash select.sh; }';
    const repo = makeRepo({ select });
    const before = process.env.HCLOUD_TOKEN;
    process.env.HCLOUD_TOKEN = "secret-value";
    try {
      // A judge that waited on the 20 s orphan would fail the selector as taking 10 s or more.
      const v = await judge(repo, await runCi(repo, "ok"));
      expect(v.ok).toBe(true);
    } finally {
      if (before === undefined) delete process.env.HCLOUD_TOKEN;
      else process.env.HCLOUD_TOKEN = before;
    }
  });

  it("terminates SIGTERM-ignoring process-group descendants when nodeProcessRunner times out", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-proc-timeout-"));
    const pidFile = NodePath.join(dir, "child.pid");
    try {
      const res = await run({
        command: "bash",
        args: [
          "-c",
          `bash -c 'trap "" TERM; sleep 20' </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}; sleep 20`,
        ],
        cwd: dir,
        timeoutMs: 300,
      });
      expect(res.exitCode).toBe(124);
      const childPid = Number.parseInt(NodeFS.readFileSync(pidFile, "utf8").trim(), 10);
      expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
      await expect
        .poll(() => {
          try {
            process.kill(childPid, 0);
            return "alive";
          } catch {
            return "dead";
          }
        })
        .toBe("dead");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("judgeCiRun's timed rules on real runs", () => {
  it("passes suites side by side, fails them one after another as serial, and fails idle suites", async () => {
    const par = makeRepo({ selection: AB });
    const ser = makeRepo({ selection: AB });
    const idle = makeRepo({ selection: AB });
    const slow = makeRepo({ select: "sleep 15; bash select.sh" });
    // Each repo's run and judgement side by side: the serial run alone takes 22 s.
    const runAndJudge = async (repo: Repo, mode: string) => judge(repo, await runCi(repo, mode));
    const [vp, vs, vi, vslow] = await Promise.all([
      runAndJudge(par, "parallel"),
      runAndJudge(ser, "serial"),
      runAndJudge(idle, "idle"),
      runAndJudge(slow, "ok"),
    ]);
    expect(vp.lines.at(-1)).toBe("ci-run: 2 suite(s) measured, parallel and within the selection");
    expect(vs.ok ? "" : vs.reason).toBe("ci_serial");
    expect(vs.lines.join("\n")).toMatch(
      /ci-run: serial: 2 suites took \d+\.\ds in sum and \d+\.\ds of wall time: they saved -?\d+\.\ds of the \d+\.\ds a run on 4 workers could save \(less than half\)/,
    );
    expect(vi.ok ? "" : vi.reason).toBe("ci_unmeasured");
    expect(vi.lines.join("\n")).toMatch(
      /open with no work inside them: [ab] \(11s open, 0\.\d\ds of CPU\)/,
    );
    expect(vslow).toMatchObject({ ok: false, reason: "ci_unselected" });
    expect(vslow.lines).toContain(
      "ci-run: ci.select took 10 s or more; it must answer in seconds (PLAYBOOK §14)",
    );
  });
});

describe("Python formatting the legacy messages keep", () => {
  it("rounds an exact tie to even and orders names by code point", () => {
    expect([pyFixed(0.25, 1), pyFixed(30.75, 1), pyFixed(2.5, 0), pyFixed(1.005, 2)]).toEqual([
      "0.2",
      "30.8",
      "2",
      "1.00",
    ]);
    expect(["\u{1F600}", "￿"].toSorted(codePointOrder)).toEqual(["￿", "\u{1F600}"]);
  });
});
