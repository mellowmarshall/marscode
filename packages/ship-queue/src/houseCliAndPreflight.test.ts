// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue house`, `preflight` and `refuse-grant` over real temporary git repositories.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { runHouseSubcommand } from "./houseCli.ts";
import { readJob, updateJob } from "./jobStore.ts";
import { runPreflightSubcommand } from "./preflightCli.ts";
import { rootRefusedPath, runRefuseGrantSubcommand, takeRootRefusal } from "./rootGrantRefusal.ts";
import { fixtureCleanups, makeFixture, sh } from "./testing/shipStepsFixture.ts";
import type { JobRecord } from "./types.ts";

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
});

function captureIo(cwd: string, env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: SubcommandIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env: {
      ...process.env,
      SHIP_QUEUE_ALLOWLIST_OK: undefined,
      T3CODE_THREAD_ID: undefined,
      ...env,
    },
    cwd,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

/** A token gitleaks' default rules flag, built at run time so this file holds none. */
const FAKE_TOKEN = ["ghp", "_", "Zx9Kq2Lm7Np4Rs8Tv1Wy3Ab6Cd0Ef5Gh2Jk7M"].join("");

describe("ship-queue house", () => {
  it("secret-scan passes a clean range and fails one that adds a token", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/house-scan", { "a.txt": "a\n" });
    const base = sh(wt, ["rev-parse", "origin/main"]);
    const clean = captureIo(wt);
    expect(
      await runHouseSubcommand(fx.root, ["secret-scan", base, "HEAD"], clean.io, fx.deps),
    ).toBe(0);
    expect(clean.out()).toContain(`house secret-scan: no secret in ${base}..HEAD`);

    NodeFS.writeFileSync(NodePath.join(wt, "cfg.env"), `GITHUB_TOKEN=${FAKE_TOKEN}\n`);
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-q", "-m", "token"]);
    const leaky = captureIo(wt);
    expect(
      await runHouseSubcommand(fx.root, ["secret-scan", base, "HEAD"], leaky.io, fx.deps),
    ).toBe(1);
    expect(leaky.out()).toContain(
      `house secret-scan: gitleaks found secrets in ${base}..HEAD; remove them from the history before shipping`,
    );
    expect(leaky.out()).not.toContain(FAKE_TOKEN);
  });

  it("secret-scan refuses an allowlist change unless the owner's override is recorded", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/house-allow", { ".gitleaksignore": "abc\n" });
    const base = sh(wt, ["rev-parse", "origin/main"]);
    const plain = captureIo(wt);
    expect(
      await runHouseSubcommand(fx.root, ["secret-scan", base, "HEAD"], plain.io, fx.deps),
    ).toBe(1);
    expect(plain.out()).toContain(
      "house secret-scan: this job changes the scanner's allowlist (.gitleaksignore); that is the owner's to approve",
    );
    const granted = captureIo(wt, { SHIP_QUEUE_ALLOWLIST_OK: "1" });
    expect(
      await runHouseSubcommand(fx.root, ["secret-scan", base, "HEAD"], granted.io, fx.deps),
    ).toBe(0);
  });

  it("tracked-junk takes ALLOW regexes after TIP", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/house-junk", { "plan-x.md": "p\n" });
    const base = sh(wt, ["rev-parse", "origin/main"]);
    const red = captureIo(wt);
    expect(await runHouseSubcommand(fx.root, ["tracked-junk", base, "HEAD"], red.io, fx.deps)).toBe(
      1,
    );
    expect(red.out()).toContain("plan-x.md is a working plan");
    const green = captureIo(wt);
    expect(
      await runHouseSubcommand(
        fx.root,
        ["tracked-junk", base, "HEAD", "^plan-x"],
        green.io,
        fx.deps,
      ),
    ).toBe(0);
  });

  it("refuses a missing commit, a short call and an unknown stage", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/house-usage", { "a.txt": "a\n" });
    const bad = captureIo(wt);
    expect(
      await runHouseSubcommand(fx.root, ["secret-scan", "nope", "HEAD"], bad.io, fx.deps),
    ).toBe(1);
    expect(bad.err()).toBe("ship-queue: house: nope or HEAD is not a commit here\n");
    const short = captureIo(wt);
    expect(await runHouseSubcommand(fx.root, ["tracked-junk", "HEAD"], short.io, fx.deps)).toBe(1);
    expect(short.err()).toContain("usage: house secret-scan|tracked-junk|playbook-text BASE TIP");
    const unknown = captureIo(wt);
    expect(await runHouseSubcommand(fx.root, ["lint", "HEAD", "HEAD"], unknown.io, fx.deps)).toBe(
      1,
    );
    expect(unknown.err()).toContain("usage: house");
  });

  it("declaration-challenge is skipped under a temp queue root and never fails", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/house-challenge", { "a.txt": "a\n" });
    const cap = captureIo(wt, { SHIP_QUEUE_ROOT: "/tmp/sq-test-root" });
    expect(
      await runHouseSubcommand(
        fx.root,
        ["declaration-challenge", "HEAD~1", "HEAD"],
        cap.io,
        fx.deps,
      ),
    ).toBe(0);
    expect(cap.out()).toBe("house declaration-challenge: skipped in test environment\n");
  });
});

describe("ship-queue preflight", () => {
  it("passes a clean branch with no body, naming the range", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/pre-ok", { "a.txt": "a\n" });
    const base = sh(wt, ["rev-parse", "origin/main"]);
    const tip = sh(wt, ["rev-parse", "HEAD"]);
    const cap = captureIo(wt);
    expect(await runPreflightSubcommand(fx.root, [], cap.io, fx.deps)).toBe(0);
    expect(cap.out()).toContain(
      `preflight ok: sample-repo feat/pre-ok (${base.slice(0, 12)}..${tip.slice(0, 12)})`,
    );
    expect(NodeFS.existsSync(NodePath.join(fx.root, "jobs"))).toBe(false);
  });

  it("asks a body for its review log, and takes one from --review", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/pre-review", { "a.txt": "a\n" });
    const body = NodePath.join(fx.tmp, "body.md");
    NodeFS.writeFileSync(body, "Closes #4\n");
    const missing = captureIo(fx.tmp);
    expect(await runPreflightSubcommand(fx.root, [wt, body], missing.io, fx.deps)).toBe(1);
    expect(missing.err()).toContain("missing required adversarial code review log");

    const review = NodePath.join(fx.tmp, "review.md");
    NodeFS.writeFileSync(review, "No findings.\n");
    const ok = captureIo(fx.tmp);
    expect(
      await runPreflightSubcommand(fx.root, ["--review", review, wt, body], ok.io, fx.deps),
    ).toBe(0);
    expect(ok.out()).toContain("preflight ok: sample-repo feat/pre-review");

    const lone = captureIo(wt);
    expect(
      await runPreflightSubcommand(fx.root, ["--review", review, body], lone.io, fx.deps),
    ).toBe(0);
  });

  it("runs the declared ship_secret_scan and the tracked-junk stage", async () => {
    const fx = makeFixture({ declaration: "ship_secret_scan=scripts/ship/scan.sh\n" });
    NodeFS.writeFileSync(
      NodePath.join(fx.primary, "scripts", "ship", "scan.sh"),
      'echo "repo scan $*"; [ ! -f leak.txt ]\n',
    );
    sh(fx.primary, ["add", "-A"]);
    sh(fx.primary, ["commit", "-q", "-m", "scan"]);
    sh(fx.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    const wt = fx.worktree("feat/pre-scan", { "leak.txt": "k\n" });
    const base = sh(wt, ["rev-parse", "origin/main"]);
    const tip = sh(wt, ["rev-parse", "HEAD"]);
    const red = captureIo(wt);
    expect(await runPreflightSubcommand(fx.root, [], red.io, fx.deps)).toBe(1);
    expect(red.out()).toContain(`repo scan ${base} ${tip}`);
    expect(red.out()).not.toContain("preflight ok");
  });

  it("refuses an unknown option, too many arguments and a detached head", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/pre-usage", { "a.txt": "a\n" });
    const opt = captureIo(wt);
    expect(await runPreflightSubcommand(fx.root, ["--fast"], opt.io, fx.deps)).toBe(1);
    expect(opt.err()).toContain("unknown preflight option: --fast");
    const many = captureIo(wt);
    expect(await runPreflightSubcommand(fx.root, ["a", "b", "c"], many.io, fx.deps)).toBe(1);
    sh(wt, ["checkout", "-q", "--detach"]);
    const detached = captureIo(wt);
    expect(await runPreflightSubcommand(fx.root, [], detached.io, fx.deps)).toBe(1);
    expect(detached.err()).toContain("is on a detached HEAD");
  });
});

describe("ship-queue refuse-grant", () => {
  it("refuses a job with no open root request, and marks one that has it", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/root", { "a.txt": "a\n" });
    const id = await fx.submit(wt, "feat/root");
    const none = captureIo(wt);
    expect(await runRefuseGrantSubcommand(fx.root, [id], none.io, fx.deps)).toBe(1);
    expect(none.err()).toBe(`ship-queue: job ${id} waits for no root grant\n`);
    const missing = captureIo(wt);
    expect(await runRefuseGrantSubcommand(fx.root, ["9999"], missing.io, fx.deps)).toBe(1);
    expect(missing.err()).toBe("ship-queue: no such job: 9999\n");

    updateJob(fx.root, id, {
      needs_root: { request: "abc123def456", hosts: [] },
    } as Partial<JobRecord>);
    const cap = captureIo(wt);
    expect(await runRefuseGrantSubcommand(fx.root, [id], cap.io, fx.deps)).toBe(0);
    expect(cap.out()).toContain(`job ${id}: the grant is refused`);
    expect(NodeFS.existsSync(rootRefusedPath(fx.root, id))).toBe(true);
    expect(takeRootRefusal(fx.root, id)).toBe(true);
    expect(takeRootRefusal(fx.root, id)).toBe(false);

    updateJob(fx.root, id, { state: "failed" });
    expect(readJob(fx.root, id)?.state).toBe("failed");
    const ended = captureIo(wt);
    expect(await runRefuseGrantSubcommand(fx.root, [id], ended.io, fx.deps)).toBe(1);
  });
});
