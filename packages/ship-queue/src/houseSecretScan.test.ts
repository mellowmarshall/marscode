// oxlint-disable effecttsgo/node-builtin-import -- Real gitleaks integration tests for Tailscale secret scanning.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { gitleaksScanner, houseStages } from "./houseGate.ts";
import { houseSecretScan } from "./houseSecretScan.ts";
import { createJob } from "./jobStore.ts";
import { reviewContainsSecret } from "./submitReview.ts";
import { fixtureCleanups, makeFixture, sh } from "./testing/shipStepsFixture.ts";

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
});

const TS_PREFIX = "tskey";
const SAMPLE_ID = ["k123456", "CNTRL"].join("");
const SAMPLE_HEX = "1234567890abcdef";
const buildSample = (kind: string, suffix: string) => [TS_PREFIX, kind, suffix].join("-");
const FAKE_AWS_KEY = ["AKIA", "234567", "ABCDEFGHJK"].join("");
const KNOWN_FIXTURE = [`${TS_PREFIX}-auth`, "secret-token-value"].join("-");

describe("Tailscale key detection in ship-queue secret scanning", () => {
  it("blocks all Tailscale key shapes in houseSecretScan and gitleaksScanner while allowing the known fixture and doc mentions", async () => {
    const fx = makeFixture();
    const longSuffix = `${SAMPLE_ID}-${SAMPLE_HEX}${SAMPLE_HEX}`;
    const shortSuffix = `${SAMPLE_ID}-${SAMPLE_HEX}`;
    const cases = [
      ["auth", buildSample("auth", longSuffix)],
      ["api", buildSample("api", shortSuffix)],
      ["client", buildSample("client", shortSuffix)],
      ["webhook", buildSample("webhook", shortSuffix)],
      ["scim", buildSample("scim", shortSuffix)],
      ["legacy", [TS_PREFIX, `${SAMPLE_HEX}${SAMPLE_HEX}12345678`].join("-")],
    ] as const;

    const scanner = gitleaksScanner(fx.deps.run);
    for (const [label, secret] of cases) {
      const wt = fx.worktree(`feat/ts-${label}`, { "leak.txt": `token = "${secret}"\n` });
      const base = sh(wt, ["rev-parse", "origin/main"]);

      const verdict = await houseSecretScan(fx.deps.run, wt, base, "HEAD", false);
      expect(verdict.ok, `houseSecretScan should block ${label}`).toBe(false);
      expect(verdict.output).toContain("gitleaks found secrets");
      expect(verdict.output).not.toContain(secret);

      const findings = await scanner({ worktree: wt, baseSha: base });
      expect(findings, `gitleaksScanner should block ${label}`).not.toBeNull();
      expect(findings!.length).toBeGreaterThan(0);
    }

    const okWt = fx.worktree("feat/ts-ok", {
      "test.ts": `stderr = "permission denied for ${KNOWN_FIXTURE}"\n`,
      "doc.md": `Auth keys look like \`${TS_PREFIX}-…\` in stderr.\n`,
    });
    const okBase = sh(okWt, ["rev-parse", "origin/main"]);
    expect((await houseSecretScan(fx.deps.run, okWt, okBase, "HEAD", false)).ok).toBe(true);
    expect(await scanner({ worktree: okWt, baseSha: okBase })).toEqual([]);
  });

  it("preserves BASE:.gitleaks.toml allowlists and extend.path depth-2 default rules while enforcing Tailscale detection", async () => {
    const fx = makeFixture();
    const sharedToml = NodePath.join(fx.tmp, "shared-default.toml");
    NodeFS.writeFileSync(sharedToml, "[extend]\nuseDefault = true\n");
    const baseCfg = [
      "[extend]",
      `path = '${sharedToml}'`,
      "",
      "[allowlist]",
      'description = "Synthetic canary marker"',
      `regexes = ['''CANARY-[^'"\\s]*''']`,
    ].join("\n"); // Deliberately no trailing newline at EOF.

    const wt = fx.worktree("feat/ts-repo-cfg", { ".gitleaks.toml": baseCfg });
    const baseWithCfg = sh(wt, ["rev-parse", "HEAD"]);
    const scanner = gitleaksScanner(fx.deps.run);

    NodeFS.writeFileSync(
      NodePath.join(wt, "canary.txt"),
      `token = "${buildSample("auth", `CANARY-${SAMPLE_HEX}`)}"\n`,
    );
    sh(wt, ["add", "-A"]);
    sh(wt, ["commit", "-q", "-m", "canary"]);
    expect((await houseSecretScan(fx.deps.run, wt, baseWithCfg, "HEAD", false)).ok).toBe(true);
    expect(await scanner({ worktree: wt, baseSha: baseWithCfg })).toEqual([]);

    const leakWt = fx.worktree("feat/ts-repo-cfg-leak", { ".gitleaks.toml": baseCfg });
    const leakBase = sh(leakWt, ["rev-parse", "HEAD"]);
    NodeFS.writeFileSync(
      NodePath.join(leakWt, "ts.txt"),
      `token = "${buildSample("api", `${SAMPLE_ID}-${SAMPLE_HEX}`)}"\n`,
    );
    sh(leakWt, ["add", "-A"]);
    sh(leakWt, ["commit", "-q", "-m", "ts leak"]);
    expect((await houseSecretScan(fx.deps.run, leakWt, leakBase, "HEAD", false)).ok).toBe(false);
    expect((await scanner({ worktree: leakWt, baseSha: leakBase }))!.length).toBeGreaterThan(0);

    const awsWt = fx.worktree("feat/ts-repo-cfg-aws", { ".gitleaks.toml": baseCfg });
    const awsBase = sh(awsWt, ["rev-parse", "HEAD"]);
    NodeFS.writeFileSync(
      NodePath.join(awsWt, "aws.txt"),
      `aws_access_key_id = "${FAKE_AWS_KEY}"\n`,
    );
    sh(awsWt, ["add", "-A"]);
    sh(awsWt, ["commit", "-q", "-m", "aws leak"]);
    expect((await houseSecretScan(fx.deps.run, awsWt, awsBase, "HEAD", false)).ok).toBe(false);
    expect((await scanner({ worktree: awsWt, baseSha: awsBase }))!.length).toBeGreaterThan(0);
  });

  it("blocks Tailscale keys in reviewContainsSecret and allows clean text and the known fixture", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/ts-review", { "a.txt": "a\n" });
    const realLike = buildSample("auth", `${SAMPLE_ID}-${SAMPLE_HEX}${SAMPLE_HEX}`);
    expect(await reviewContainsSecret(fx.deps, wt, `Leaked ${realLike} in review.\n`)).toBe(true);
    expect(await reviewContainsSecret(fx.deps, wt, `Mentioned ${KNOWN_FIXTURE} fixture.\n`)).toBe(
      false,
    );
    expect(await reviewContainsSecret(fx.deps, wt, "No secrets in this review.\n")).toBe(false);
  });

  it("fails closed in gitleaksScanner and houseStages when gitleaks is missing or returns null", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/fail-closed", { "a.txt": "ok\n" });
    const base = sh(wt, ["rev-parse", "origin/main"]);

    const missingScanner = gitleaksScanner(async (req) =>
      req.command === "gitleaks"
        ? { exitCode: 127, stdout: "", stderr: "gitleaks: not found" }
        : fx.deps.run(req),
    );
    const missingFindings = await missingScanner({ worktree: wt, baseSha: base });
    expect(missingFindings?.length).toBeGreaterThan(0);

    const throwingScanner = gitleaksScanner(async (req) => {
      if (req.command === "gitleaks") throw new Error("ENOENT");
      return fx.deps.run(req);
    });
    const throwingFindings = await throwingScanner({ worktree: wt, baseSha: base });
    expect(throwingFindings?.length).toBeGreaterThan(0);

    const headSha = sh(wt, ["rev-parse", "HEAD"]);
    const created = createJob(
      fx.deps.root,
      {
        repo: "o/r",
        primary: fx.primary,
        worktree: wt,
        branch: "feat/fail-closed",
        base_branch: "main",
        remote: "origin",
        title: "test fail closed",
        head_sha: headSha,
      },
      "Closes #1\n",
      fx.deps.clock,
    );
    const res = await houseStages(
      { ...fx.deps, secretScan: async () => null },
      created.record,
      base,
    );
    expect(res).toEqual({ kind: "fail", reason: "house_secret_scan" });
  });

  it("uses TIP:.gitleaks.toml when allowlistOk is true and refuses allowlist edits when allowlistOk is false", async () => {
    const fx = makeFixture();
    const tipCfg = [
      "[extend]",
      "useDefault = true",
      "",
      "[allowlist]",
      'description = "Approved tip canary allowlist"',
      `regexes = ['''TIPCANARY-[^'"\\s]*''']`,
    ].join("\n");
    const wt = fx.worktree("feat/tip-allowlist", {
      ".gitleaks.toml": `${tipCfg}\n`,
      "canary.txt": `token = "${buildSample("auth", `TIPCANARY-${SAMPLE_HEX}`)}"\n`,
    });
    const base = sh(wt, ["rev-parse", "origin/main"]);

    const denied = await houseSecretScan(fx.deps.run, wt, base, "HEAD", false);
    expect(denied.ok).toBe(false);
    expect(denied.output).toContain("changes the scanner's allowlist");

    const allowed = await houseSecretScan(fx.deps.run, wt, base, "HEAD", true);
    expect(allowed.ok).toBe(true);
  });

  it("blocks binary-attributed files, merge conflict secrets, inline allow comments, and untracked .gitleaksignore in houseSecretScan, gitleaksScanner, and reviewContainsSecret", async () => {
    const fx = makeFixture();
    const secret = buildSample("auth", `${SAMPLE_ID}-${SAMPLE_HEX}${SAMPLE_HEX}`);
    const allowMarker = ["gitleaks", "allow"].join(":");
    const scanner = gitleaksScanner(fx.deps.run);

    // 1. Secret inside a file marked `binary` in .gitattributes.
    const binWt = fx.worktree("feat/bin-attr", { ".gitattributes": "*.dat binary\n" });
    const binBase = sh(binWt, ["rev-parse", "HEAD"]);
    NodeFS.writeFileSync(NodePath.join(binWt, "payload.dat"), `token="${secret}"\n`);
    sh(binWt, ["add", "payload.dat"]);
    sh(binWt, ["commit", "-q", "-m", "binary attr secret"]);
    expect((await houseSecretScan(fx.deps.run, binWt, binBase, "HEAD", false)).ok).toBe(false);
    expect((await scanner({ worktree: binWt, baseSha: binBase }))!.length).toBeGreaterThan(0);

    // 2. Secret with inline allow marker + untracked worktree .gitleaksignore.
    const ignWt = fx.worktree("feat/inline-and-ignore", {
      "leak.txt": `token="${secret}" // ${allowMarker}\n`,
    });
    const ignBase = sh(ignWt, ["rev-parse", "origin/main"]);
    const leakSha = sh(ignWt, ["rev-parse", "HEAD"]);
    NodeFS.writeFileSync(
      NodePath.join(ignWt, ".gitleaksignore"),
      `${leakSha}:leak.txt:tailscale-key:1\n`,
    );
    expect((await houseSecretScan(fx.deps.run, ignWt, ignBase, "HEAD", false)).ok).toBe(false);
    expect((await scanner({ worktree: ignWt, baseSha: ignBase }))!.length).toBeGreaterThan(0);

    // 2b. Planted .gitleaksignore inside the linked worktree git dir must fail closed.
    const ignGitDir = sh(ignWt, ["rev-parse", "--absolute-git-dir"]);
    NodeFS.writeFileSync(
      NodePath.join(ignGitDir, ".gitleaksignore"),
      `${leakSha}:leak.txt:tailscale-key:1\n`,
    );
    const gitDirVerdict = await houseSecretScan(fx.deps.run, ignWt, ignBase, "HEAD", false);
    expect(gitDirVerdict.ok).toBe(false);
    expect(gitDirVerdict.output).toContain("unexpected .gitleaksignore inside git directory");
    const gitDirFindings = await scanner({ worktree: ignWt, baseSha: ignBase });
    expect(gitDirFindings?.[0]?.summary).toContain(
      "unexpected .gitleaksignore inside git directory",
    );
    NodeFS.rmSync(NodePath.join(ignGitDir, ".gitleaksignore"));

    // 2c. Planted .gitleaksignore inside a primary checkout's .git dir must also fail closed.
    sh(fx.primary, ["checkout", "-q", "-b", "feat/primary-gitdir-ignore"]);
    NodeFS.writeFileSync(NodePath.join(fx.primary, "primary-leak.txt"), `token="${secret}"\n`);
    sh(fx.primary, ["add", "primary-leak.txt"]);
    sh(fx.primary, ["commit", "-q", "-m", "primary leak"]);
    const primaryBase = sh(fx.primary, ["rev-parse", "HEAD~1"]);
    const primarySha = sh(fx.primary, ["rev-parse", "HEAD"]);
    const primaryGitDir = sh(fx.primary, ["rev-parse", "--absolute-git-dir"]);
    NodeFS.writeFileSync(
      NodePath.join(primaryGitDir, ".gitleaksignore"),
      `${primarySha}:primary-leak.txt:tailscale-key:1\n`,
    );
    const primaryVerdict = await houseSecretScan(
      fx.deps.run,
      fx.primary,
      primaryBase,
      "HEAD",
      false,
    );
    expect(primaryVerdict.ok).toBe(false);
    expect(primaryVerdict.output).toContain("unexpected .gitleaksignore inside git directory");
    NodeFS.rmSync(NodePath.join(primaryGitDir, ".gitleaksignore"));

    // 3. Inline allow marker in reviewContainsSecret must still be caught.
    expect(await reviewContainsSecret(fx.deps, ignWt, `Leaked ${secret} // ${allowMarker}\n`)).toBe(
      true,
    );

    // 4. Secret introduced only in a merge-commit conflict resolution (-m).
    const mergeWt = fx.worktree("feat/merge-secret", { "shared.txt": "branch-side\n" });
    sh(mergeWt, ["checkout", "-q", "-b", "merge-base-branch", "origin/main"]);
    NodeFS.writeFileSync(NodePath.join(mergeWt, "shared.txt"), "main-side\n");
    sh(mergeWt, ["add", "shared.txt"]);
    sh(mergeWt, ["commit", "-q", "-m", "main side edit"]);
    const mergeBase = sh(mergeWt, ["rev-parse", "HEAD"]);
    try {
      sh(mergeWt, ["merge", "feat/merge-secret"]);
    } catch {
      // Expected merge conflict on shared.txt.
    }
    NodeFS.writeFileSync(NodePath.join(mergeWt, "shared.txt"), `token="${secret}"\n`);
    sh(mergeWt, ["add", "shared.txt"]);
    sh(mergeWt, ["commit", "-q", "-m", "resolve conflict with secret"]);
    expect((await houseSecretScan(fx.deps.run, mergeWt, mergeBase, "HEAD", false)).ok).toBe(false);
    expect((await scanner({ worktree: mergeWt, baseSha: mergeBase }))!.length).toBeGreaterThan(0);
  });
});
