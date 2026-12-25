// oxlint-disable effecttsgo/node-builtin-import -- One-shot `ship-queue submit` and `preflight` tests: `--commit`, `--add`, inline preflight gates, and `--skip-preflight`.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runShipQueueCli } from "./cli.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { declarationKeyProblems } from "./declarationKeys.ts";
import { runPlanSubcommand } from "./declarationPlanCli.ts";
import { validateShipDeclaration } from "./declarationValidation.ts";
import { listJobIds, readJob } from "./jobStore.ts";
import { parseSubmitAndPreflightFlags } from "./preflightChecks.ts";
import { runPreflightSubcommand } from "./preflightCli.ts";
import {
  formatPlaybookFailuresOnly,
  isOwnerApprovablePlaybookFailure,
} from "./preflightPlaybook.ts";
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
      forwardSocketPath: "",
      t3StateDir: fx.root,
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

  it("skips stale/default-evidenceDir playbook contracts during submit, fails closed on malformed playbook.json, and keeps green submit quiet", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/pb-evidence", {
      "playbook.json": JSON.stringify(
        {
          evidenceDir: ".playbook/evidence",
          contracts: {
            size: { maxLines: 500 },
            fleet: { file: "fleet-shape.json" },
          },
        },
        null,
        2,
      ),
    });
    // Plant a stale receipt in the worktree and edit a file for --commit
    NodeFS.mkdirSync(NodePath.join(wt, ".playbook", "evidence"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(wt, ".playbook", "evidence", "size.json"),
      JSON.stringify({ schema: "playbook-evidence/v1", tree: "0".repeat(40), status: "pass" }),
    );
    NodeFS.writeFileSync(NodePath.join(wt, "README.md"), "# updated\n");
    // Ignore .playbook so untracked guard allows --commit
    NodeFS.writeFileSync(NodePath.join(wt, ".gitignore"), ".playbook/\n");
    const body = writeReviewedBody(fx.tmp);

    // Submit with --commit skips stale/default-evidenceDir contracts and suppresses gitleaks/junk pass noise
    const ok = makeSubmitCli(fx, fx.tmp);
    expect(
      await ok.run([
        "submit",
        "--commit",
        "feat: update readme",
        "--add",
        ".gitignore",
        wt,
        "feat/pb-evidence",
        "feat: playbook repo",
        body,
        "--no-start",
      ]),
    ).toBe(0);
    expect(ok.out()).not.toContain("house secret-scan:");
    expect(ok.out()).not.toContain("house tracked-junk:");
    expect(listJobIds(fx.root)).toHaveLength(1);

    // Malformed playbook.json fails closed in both submit and preflight
    const badWt = fx.worktree("feat/pb-bad-json", { "playbook.json": "{ not-json" });
    const badSub = makeSubmitCli(fx, fx.tmp);
    expect(
      await badSub.run(["submit", badWt, "feat/pb-bad-json", "feat: bad pb", body, "--no-start"]),
    ).toBe(1);
    expect(badSub.err()).toContain("invalid playbook.json");

    const preOut: string[] = [];
    const preErr: string[] = [];
    expect(
      await runPreflightSubcommand(
        fx.root,
        [badWt],
        {
          stdout: (t) => preOut.push(t),
          stderr: (t) => preErr.push(t),
          env: { ...process.env },
          cwd: fx.tmp,
        },
        fx.deps,
      ),
    ).toBe(1);
    expect(preErr.join("")).toContain("invalid playbook.json");
  });

  it("runs declared ship_preflight into a temp PLAYBOOK_EVIDENCE_DIR and prints only failures on submit", async () => {
    const fx = makeFixture({ declaration: "ship_preflight=scripts/ship/preflight.sh\n" });
    NodeFS.writeFileSync(
      NodePath.join(fx.primary, "scripts", "ship", "preflight.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'printf \'{"emitted":true}\\n\' > "$PLAYBOOK_EVIDENCE_DIR/size.json"',
        'echo "noisy preflight pass banner"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    sh(fx.primary, ["add", "-A"]);
    sh(fx.primary, ["commit", "-q", "-m", "add ship_preflight"]);
    sh(fx.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);

    const wt = fx.worktree("feat/with-preflight-step", {
      "playbook.json": JSON.stringify({ contracts: { size: { maxLines: 500 } } }),
    });
    const body = writeReviewedBody(fx.tmp);

    // Stub playbook runner to inspect PLAYBOOK_EVIDENCE_DIR and test quiet pass + compact fail
    let seenEvidenceDir = "";
    let playbookMode: "pass" | "fail" = "pass";
    const deps = {
      ...fx.deps,
      run: async (req: Parameters<typeof fx.deps.run>[0]) => {
        if (req.command === "playbook") {
          seenEvidenceDir = req.env?.PLAYBOOK_EVIDENCE_DIR ?? "";
          const hasReceipt =
            seenEvidenceDir !== "" &&
            NodeFS.existsSync(NodePath.join(seenEvidenceDir, "size.json"));
          expect(hasReceipt).toBe(true);
          expect(seenEvidenceDir.startsWith(wt)).toBe(false);
          if (playbookMode === "pass") {
            return {
              exitCode: 0,
              stdout: "PASS declaration: ok\nPASS size: all files <= 500\n",
              stderr: "",
            };
          }
          return {
            exitCode: 1,
            stdout: [
              "PASS declaration: ok",
              "PASS fleet: not applicable",
              "FAIL size: src/big.ts has 610 lines (max 500)",
              "  files: src/big.ts",
              "  fix: split src/big.ts under 500 lines",
              "",
            ].join("\n"),
            stderr: "",
          };
        }
        return fx.deps.run(req);
      },
    };
    const fxWrapped = { ...fx, deps };

    // On pass: silent (no PASS spam, no noisy preflight banner) and temp dir cleaned up
    const passCli = makeSubmitCli(fxWrapped, fx.tmp);
    expect(
      await passCli.run([
        "submit",
        wt,
        "feat/with-preflight-step",
        "feat: preflight pass",
        body,
        "--no-start",
      ]),
    ).toBe(0);
    expect(passCli.out()).not.toContain("PASS declaration");
    expect(passCli.out()).not.toContain("noisy preflight pass banner");
    expect(NodeFS.existsSync(seenEvidenceDir)).toBe(false);

    // On fail: emits ONLY FAIL block (no PASS lines) and creates no new job
    playbookMode = "fail";
    const failWt = fx.worktree("feat/with-preflight-fail", {
      "playbook.json": JSON.stringify({ contracts: { size: { maxLines: 500 } } }),
    });
    const failCli = makeSubmitCli(fxWrapped, fx.tmp);
    expect(
      await failCli.run([
        "submit",
        failWt,
        "feat/with-preflight-fail",
        "feat: preflight fail",
        body,
        "--no-start",
      ]),
    ).toBe(1);
    expect(failCli.out()).toContain("FAIL size: src/big.ts has 610 lines");
    expect(failCli.out()).toContain("fix: split src/big.ts under 500 lines");
    expect(failCli.out()).not.toContain("PASS declaration");
    expect(failCli.out()).not.toContain("PASS fleet");
  });

  it("refuses unreadable body before committing in preflight --commit", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/pre-body-missing", { "a.txt": "v1\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "a.txt"), "v2\n");
    const beforeSha = sh(wt, ["rev-parse", "HEAD"]);
    const out: string[] = [];
    const err: string[] = [];
    expect(
      await runPreflightSubcommand(
        fx.root,
        ["--commit", "should not commit", wt, "missing-body.md"],
        {
          stdout: (t) => out.push(t),
          stderr: (t) => err.push(t),
          env: { ...process.env },
          cwd: fx.tmp,
        },
        fx.deps,
      ),
    ).toBe(1);
    expect(err.join("")).toContain("body file not readable");
    expect(sh(wt, ["rev-parse", "HEAD"])).toBe(beforeSha);
  });
});

describe("playbook output filtering and owner-approval deferral", () => {
  it("strips PASS lines and keeps FAIL/UNPROVEN blocks with files and fix hints", () => {
    const raw = [
      "PASS declaration: valid",
      "PASS design: not applicable",
      "FAIL size: big.ts exceeds 500 lines",
      "  files: src/big.ts",
      "  fix: split src/big.ts",
      "PASS fleet: ok",
      "UNPROVEN intent: unreadable surface",
      "  fix: regenerate surface",
    ].join("\n");
    const compact = formatPlaybookFailuresOnly(raw);
    expect(compact).toContain("FAIL size: big.ts exceeds 500 lines");
    expect(compact).toContain("  files: src/big.ts");
    expect(compact).toContain("  fix: split src/big.ts");
    expect(compact).toContain("UNPROVEN intent: unreadable surface");
    expect(compact).not.toContain("PASS declaration");
    expect(compact).not.toContain("PASS fleet");
  });

  it("never defers when UNPROVEN coexists with FAIL ratchet/exceptions", () => {
    expect(isOwnerApprovablePlaybookFailure("PASS declaration: ok\nFAIL ratchet: loosened\n")).toBe(
      true,
    );
    expect(
      isOwnerApprovablePlaybookFailure(
        "FAIL ratchet: loosened\nUNPROVEN intent: missing surface\n",
      ),
    ).toBe(false);
    expect(isOwnerApprovablePlaybookFailure("FAIL ratchet: loosened\nFAIL size: too big\n")).toBe(
      false,
    );
  });

  it("recognizes ship_preflight in HANDLED_KEYS, declaration validation, and ship-queue plan", async () => {
    const conf = "ship_repo=sample\nship_preflight=scripts/ship/preflight.sh\n";
    expect(declarationKeyProblems(conf)).toEqual([]);
    const decl = parseShipDeclaration(conf);
    expect(decl.preflight).toBe("scripts/ship/preflight.sh");
    expect(
      validateShipDeclaration(decl, { existingFiles: new Set(["scripts/ship/preflight.sh"]) })
        .errors,
    ).toEqual([]);
    expect(validateShipDeclaration(decl, { existingFiles: new Set() }).errors).toEqual([
      "ship_preflight script 'scripts/ship/preflight.sh' is not committed at the base SHA",
    ]);
    const badDecl = parseShipDeclaration("ship_repo=sample\nship_preflight=../escape.sh\n");
    expect(validateShipDeclaration(badDecl, {}).errors).toEqual([
      "ship_preflight script '../escape.sh' must be repo-relative without '..'",
    ]);

    const fx = makeFixture({ declaration: "ship_preflight=scripts/ship/preflight.sh\n" });
    NodeFS.writeFileSync(
      NodePath.join(fx.primary, "scripts", "ship", "preflight.sh"),
      "#!/usr/bin/env bash\nexit 0\n",
      { mode: 0o755 },
    );
    sh(fx.primary, ["add", "-A"]);
    sh(fx.primary, ["commit", "-q", "-m", "preflight step"]);
    sh(fx.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);

    const out: string[] = [];
    const err: string[] = [];
    expect(
      await runPlanSubcommand(
        [fx.primary],
        {
          stdout: (t: string) => out.push(t),
          stderr: (t: string) => err.push(t),
          env: { ...process.env },
          cwd: fx.tmp,
        },
        fx.deps,
      ),
    ).toBe(0);
    expect(out.join("")).toContain("ship_preflight");
    expect(out.join("")).not.toContain("UNHANDLED");
  });
});
