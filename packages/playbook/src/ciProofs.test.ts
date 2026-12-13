import { afterEach, describe, expect, it } from "vite-plus/test";
import { runCheck } from "./checks.ts";
import { adaptiveCiProblems } from "./ciAdaptiveRatchet.ts";
import { capabilityObservations, evaluateProofs } from "./ciProofs.ts";
import { validateDeclaration } from "./declaration.ts";
import {
  cleanupTempDirs,
  evidenceDeclaration,
  FIXED_TODAY,
  makeFixtureRepo,
  NO_BROKER_ENV,
  writeEvidence,
} from "./testing/fixtureRepo.ts";

afterEach(cleanupTempDirs);

const rule = {
  mode: "required",
  inputs: ["workers/"],
  suites: ["unit", "db"],
  requires: ["retry", "stop"],
};
const settings = (overrides: object = {}) => ({
  proofs: { "resilience.worker": { ...rule, ...overrides } },
});
const check = { name: "unit", status: "pass", durationMs: 10, proofs: rule.requires };

describe("behavioral evidence", () => {
  it("prompts for added roles and changed mutations without blocking or reporting removals", () => {
    const reports = capabilityObservations([
      { contract: "fleet", item: "roles.scheduler", action: "ADD" },
      { contract: "fleet", item: "providers.compose", action: "MODIFY" },
      { contract: "surface", item: "POST /jobs", action: "MODIFY" },
      { contract: "surface", item: "GET /old", action: "REMOVE" },
    ]);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toContain("roles.scheduler");
    expect(reports[1]).toContain("POST /jobs");
  });

  it.each(["observe", "required"])("checks a changed worker in %s mode", async (mode) => {
    const repo = makeFixtureRepo();
    repo.write(".gitignore", ".playbook/evidence/\n");
    repo.writeJson(
      "playbook.json",
      evidenceDeclaration({}, { evidence: ".playbook/evidence/ci.json", ...settings({ mode }) }),
    );
    repo.write("workers/job.ts", "export const attempts = 1;");
    const base = repo.commit("base");
    repo.branch("feat/retry");
    repo.write("workers/job.ts", "export const attempts = 2;");
    repo.commit("change attempts");
    const run = () =>
      runCheck({
        root: repo.root,
        repo: "sample-repo",
        contracts: ["ci"],
        bypasses: {},
        today: FIXED_TODAY,
        base: { sha: base, name: "trunk", problem: null },
        env: NO_BROKER_ENV,
      });
    writeEvidence(repo, "ci", { checks: [{ ...check, proofs: ["stop"] }] });
    const gap = await run();
    expect(gap.exitCode).toBe(mode === "observe" ? 0 : 3);
    expect(JSON.stringify(mode === "observe" ? gap.reported : gap.results)).toContain(
      "no execution evidence for retry",
    );
    writeEvidence(repo, "ci", { checks: [check] });
    const covered = await run();
    expect(covered.exitCode).toBe(0);
    expect(covered.proofCoverage).toMatchObject([
      { name: "resilience.worker", status: "covered", suite: "unit", trigger: "workers/job.ts" },
    ]);
  });

  it("requires one selected successful check to prove the whole obligation", () => {
    const paths = ["workers/a"];
    const evaluate = (checks: object[], suites = rule.suites) =>
      evaluateProofs(settings(), paths, suites, checks as Record<string, unknown>[]).missing;
    expect(evaluate([check], ["db"])).toHaveLength(1);
    expect(evaluate([{ ...check, status: "fail" }])).toHaveLength(1);
    expect(
      evaluate([
        { ...check, proofs: ["stop"] },
        { ...check, name: "db", proofs: ["retry"] },
      ]),
    ).toHaveLength(1);
    expect(evaluateProofs(settings(), null, rule.suites, [check]).missing).toHaveLength(1);
    expect(evaluateProofs(settings(), ["workers-old/a"], [], []).missing).toEqual([]);
  });

  it("rejects malformed declarations and detects weaker obligations", () => {
    for (const invalid of [
      { mode: "off" },
      { inputs: ["../a"] },
      { requires: [] },
      { suites: [] },
    ]) {
      expect(
        validateDeclaration(evidenceDeclaration({}, settings(invalid))).length,
      ).toBeGreaterThan(0);
    }
    expect(adaptiveCiProblems(settings(), settings({ mode: "observe" }))).toHaveLength(1);
    expect(adaptiveCiProblems(settings(), settings({ requires: ["stop"] }))).toHaveLength(1);
    expect(adaptiveCiProblems(settings(), settings({ inputs: ["workers/sub/"] }))).toHaveLength(1);
    expect(adaptiveCiProblems(settings({ inputs: ["workers/job.ts"] }), settings())).toEqual([]);
    expect(adaptiveCiProblems(settings({ mode: "observe" }), {})).toEqual([]);
  });
});
