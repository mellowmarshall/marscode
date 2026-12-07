// @effect-diagnostics nodeBuiltinImport:off - Real gitleaks integration tests for Tailscale secret scanning.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { gitleaksScanner } from "./houseGate.ts";
import { houseSecretScan } from "./houseSecretScan.ts";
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
});
