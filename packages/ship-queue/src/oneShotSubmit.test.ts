// oxlint-disable effecttsgo/node-builtin-import -- One-shot `ship-queue submit` and `preflight` tests: `--commit`, `--add`, inline preflight gates, and `--skip-preflight`.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runShipQueueCli } from "./cli.ts";
import { listJobIds, readJob } from "./jobStore.ts";
import { parseSubmitAndPreflightFlags } from "./preflightChecks.ts";
import { runPreflightSubcommand } from "./preflightCli.ts";
import { fixtureCleanups, makeFixture, sh } from "./testing/shipStepsFixture.ts";

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
});

function makeSubmitCli(fx: ReturnType<typeof makeFixture>, cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const run = (argv: ReadonlyArray<string>) =>
    runShipQueueCli(argv, {
      deps: fx.deps,
      identifyThread: async () => "",
      io: {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: { ...process.env, SHIP_QUEUE_ALLOWLIST_OK: undefined, T3CODE_THREAD_ID: undefined },
        cwd,
      },
    });
  return { run, out: () => out.join(""), err: () => err.join("") };
}

function writeReviewedBody(dir: string, name = "body.md"): string {
  const p = NodePath.join(dir, name);
  NodeFS.writeFileSync(
    p,
    "Closes #956\n\n## Adversarial Review\n\nChecked edge cases: no findings.\n",
  );
  return p;
}

describe("parseSubmitAndPreflightFlags", () => {
  it("parses --commit, repeatable --add, --skip-preflight, and --no-start", () => {
    const parsed = parseSubmitAndPreflightFlags(
      [
        "--review-thread",
        "th-1",
        "--commit",
        "feat: one-shot",
        "--add",
        "src/a.ts",
        "--add=src/b.ts",
        "--skip-preflight",
        "wt",
        "feat/br",
        "title",
        "body.md",
        "--no-start",
      ],
      { usage: "usage", verb: "submit" },
    );
    expect(parsed).toEqual({
      ok: true,
      flags: {
        review: { file: undefined, thread: "th-1" },
        commitMessage: "feat: one-shot",
        addPaths: ["src/a.ts", "src/b.ts"],
        skipPreflight: true,
        noStart: true,
      },
      rest: ["wt", "feat/br", "title", "body.md"],
    });
  });

  it("refuses --add without --commit and empty --commit", () => {
    expect(
      parseSubmitAndPreflightFlags(["--add", "a.ts", "wt"], { usage: "u", verb: "preflight" }),
    ).toMatchObject({ ok: false, reason: "--add requires --commit <message>" });
    expect(
      parseSubmitAndPreflightFlags(["--commit=   ", "wt"], { usage: "u", verb: "submit" }),
    ).toMatchObject({ ok: false });
  });
});

describe("one-shot ship-queue submit", () => {
  it("stages tracked edits and --add new files, runs inline preflight, and queues the job", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/oneshot-ok", { "a.txt": "v1\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "a.txt"), "v2\n");
    NodeFS.writeFileSync(NodePath.join(wt, "new.txt"), "hello\n");
    const body = writeReviewedBody(fx.tmp);

    // Without --add, refuses because new.txt is untracked
    const blocked = makeSubmitCli(fx, fx.tmp);
    expect(
      await blocked.run([
        "submit",
        "--commit",
        "feat: update",
        wt,
        "feat/oneshot-ok",
        "feat: update",
        body,
        "--no-start",
      ]),
    ).toBe(1);
    expect(blocked.err()).toContain("untracked files remain in worktree (new.txt)");
    expect(listJobIds(fx.root)).toEqual([]);

    // With --add new.txt, commits both a.txt and new.txt, passes inline preflight, and queues job
    const ok = makeSubmitCli(fx, fx.tmp);
    expect(
      await ok.run([
        "submit",
        "--commit",
        "feat: update with new file",
        "--add",
        "new.txt",
        wt,
        "feat/oneshot-ok",
        "feat: update",
        body,
        "--no-start",
      ]),
    ).toBe(0);
    expect(ok.out()).toContain("committed feat/oneshot-ok ");
    expect(sh(wt, ["status", "--porcelain"])).toBe("");
    expect(sh(wt, ["log", "-1", "--pretty=%s"])).toBe("feat: update with new file");
    const ids = listJobIds(fx.root);
    expect(ids).toHaveLength(1);
    expect(readJob(fx.root, ids[0]!)?.head_sha).toBe(sh(wt, ["rev-parse", "HEAD"]));
  });

  it("refuses before committing when branch argument mismatches worktree HEAD", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/actual", { "a.txt": "v1\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "a.txt"), "v2\n");
    const beforeSha = sh(wt, ["rev-parse", "HEAD"]);
    const body = writeReviewedBody(fx.tmp);

    const cli = makeSubmitCli(fx, fx.tmp);
    expect(
      await cli.run([
        "submit",
        "--commit",
        "feat: wrong branch",
        wt,
        "feat/wrong",
        "t",
        body,
        "--no-start",
      ]),
    ).toBe(1);
    expect(cli.err()).toContain("is on branch feat/actual, not feat/wrong");
    expect(sh(wt, ["rev-parse", "HEAD"])).toBe(beforeSha);
  });

  it("fails fast on inline preflight without creating a queue job, unless --skip-preflight is set", async () => {
    const fx = makeFixture({ declaration: "ship_secret_scan=scripts/ship/scan.sh\n" });
    NodeFS.writeFileSync(
      NodePath.join(fx.primary, "scripts", "ship", "scan.sh"),
      'echo "inline scan fail"; [ ! -f leak.txt ]\n',
    );
    sh(fx.primary, ["add", "-A"]);
    sh(fx.primary, ["commit", "-q", "-m", "scan"]);
    sh(fx.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);

    const wt = fx.worktree("feat/inline-fail", { "leak.txt": "x\n" });
    const body = writeReviewedBody(fx.tmp);

    const failed = makeSubmitCli(fx, fx.tmp);
    expect(
      await failed.run(["submit", wt, "feat/inline-fail", "feat: fail", body, "--no-start"]),
    ).toBe(1);
    expect(failed.out()).toContain("inline scan fail");
    expect(listJobIds(fx.root)).toEqual([]);

    const skipped = makeSubmitCli(fx, fx.tmp);
    expect(
      await skipped.run([
        "submit",
        "--skip-preflight",
        wt,
        "feat/inline-fail",
        "feat: skip",
        body,
        "--no-start",
      ]),
    ).toBe(0);
    expect(listJobIds(fx.root)).toHaveLength(1);
  });

  it("supports --commit in preflight and treats an already-clean worktree as a no-op", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/pre-commit", { "a.txt": "v1\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "a.txt"), "v2\n");
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (t: string) => out.push(t),
      stderr: (t: string) => err.push(t),
      env: { ...process.env, SHIP_QUEUE_ALLOWLIST_OK: undefined, T3CODE_THREAD_ID: undefined },
      cwd: wt,
    };
    expect(
      await runPreflightSubcommand(fx.root, ["--commit", "chore: clean edit"], io, fx.deps),
    ).toBe(0);
    expect(out.join("")).toContain("committed feat/pre-commit ");
    expect(out.join("")).toContain("preflight ok:");
    const shaAfterFirst = sh(wt, ["rev-parse", "HEAD"]);

    // Second run on clean tree is a clean no-op
    expect(await runPreflightSubcommand(fx.root, ["--commit", "chore: noop"], io, fx.deps)).toBe(0);
    expect(sh(wt, ["rev-parse", "HEAD"])).toBe(shaAfterFirst);
  });

  it("refuses --commit on a primary checkout, on main, or with invalid body without mutating index", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/protect-index", { "a.txt": "v1\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "a.txt"), "v2\n");
    NodeFS.writeFileSync(NodePath.join(wt, "stray.txt"), "untracked\n");
    const body = writeReviewedBody(fx.tmp);

    // Untracked file refusal leaves index untouched (a.txt still unstaged)
    const blocked = makeSubmitCli(fx, fx.tmp);
    expect(
      await blocked.run([
        "submit",
        "--commit",
        "feat: blocked",
        wt,
        "feat/protect-index",
        "feat: blocked",
        body,
        "--no-start",
      ]),
    ).toBe(1);
    expect(sh(wt, ["diff", "--cached", "--name-only"])).toBe("");

    // Primary checkout refusal on preflight --commit
    NodeFS.writeFileSync(NodePath.join(fx.primary, "README.md"), "# edited\n");
    const primaryOut: string[] = [];
    const primaryErr: string[] = [];
    const primaryIo = {
      stdout: (t: string) => primaryOut.push(t),
      stderr: (t: string) => primaryErr.push(t),
      env: { ...process.env },
      cwd: fx.primary,
    };
    expect(
      await runPreflightSubcommand(fx.root, ["--commit", "bad primary commit"], primaryIo, fx.deps),
    ).toBe(1);
    expect(primaryErr.join("")).toContain("refusing --commit in primary checkout");

    // Bad body refuses BEFORE creating a commit
    NodeFS.unlinkSync(NodePath.join(wt, "stray.txt"));
    const badBody = NodePath.join(fx.tmp, "bad-body.md");
    NodeFS.writeFileSync(badBody, "no closing issue\n");
    const beforeSha = sh(wt, ["rev-parse", "HEAD"]);
    const badCli = makeSubmitCli(fx, fx.tmp);
    expect(
      await badCli.run([
        "submit",
        "--commit",
        "should not commit",
        wt,
        "feat/protect-index",
        "feat: bad body",
        badBody,
        "--no-start",
      ]),
    ).toBe(1);
    expect(sh(wt, ["rev-parse", "HEAD"])).toBe(beforeSha);
  });

  it("refuses trailing option typos and extra positionals, preserves '--' title, and keeps review gate under --skip-preflight", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/cli-strict", { "a.txt": "v1\n" });
    const body = writeReviewedBody(fx.tmp);

    const typo = makeSubmitCli(fx, fx.tmp);
    expect(await typo.run(["submit", wt, "feat/cli-strict", "t", body, "--no-strt"])).toBe(64);
    expect(listJobIds(fx.root)).toEqual([]);

    const extra = makeSubmitCli(fx, fx.tmp);
    expect(await extra.run(["submit", wt, "feat/cli-strict", "t", body, "extra-arg"])).toBe(64);

    // --skip-preflight still enforces review gate
    const noRevBody = NodePath.join(fx.tmp, "norev.md");
    NodeFS.writeFileSync(noRevBody, "Closes #956\n");
    const noRev = makeSubmitCli(fx, fx.tmp);
    expect(
      await noRev.run([
        "submit",
        "--skip-preflight",
        wt,
        "feat/cli-strict",
        "--",
        noRevBody,
        "--no-start",
      ]),
    ).toBe(1);
    expect(noRev.err()).toContain("missing required adversarial code review log");

    // Positional title "--" is accepted and not swallowed
    const dashTitle = makeSubmitCli(fx, fx.tmp);
    expect(await dashTitle.run(["submit", wt, "feat/cli-strict", "--", body, "--no-start"])).toBe(
      0,
    );
    const ids = listJobIds(fx.root);
    expect(ids).toHaveLength(1);
    expect(readJob(fx.root, ids[0]!)?.title).toBe("--");
  });

  it("skips ungenerated CI-evidence playbook contracts during submit while enforcing them in preflight", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/pb-evidence", {
      "playbook.json": JSON.stringify(
        {
          contracts: {
            size: { evidence: ".playbook/evidence/size.json", maxLines: 500 },
            fleet: { evidence: ".playbook/evidence/fleet.json", file: "fleet-shape.json" },
          },
        },
        null,
        2,
      ),
    });
    const body = writeReviewedBody(fx.tmp);

    // In submit mode, missing CI evidence receipts are deferred to the queue worker (never invokes playbook with empty contract list)
    const ok = makeSubmitCli(fx, fx.tmp);
    expect(
      await ok.run(["submit", wt, "feat/pb-evidence", "feat: playbook repo", body, "--no-start"]),
    ).toBe(0);
    expect(listJobIds(fx.root)).toHaveLength(1);
  });
});
