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
});
