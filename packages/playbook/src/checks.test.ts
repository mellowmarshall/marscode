// oxlint-disable effecttsgo/node-builtin-import -- Fixture repo filesystem mutations in tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { starterShape } from "@t3tools/fleet";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { evaluatePlaybookDeclarationApproval, runCheck } from "./checks.ts";
import { gateBase, repoName, showFiles } from "./git.ts";
import {
  adaptiveCiSettings,
  cleanupTempDirs,
  evidenceDeclaration,
  FIXED_TODAY,
  makeFixtureRepo,
  NO_BROKER_ENV,
  writeEvidence,
} from "./testing/fixtureRepo.ts";

afterEach(cleanupTempDirs);

function repoWithBase(extra: object = {}, ci?: object) {
  const repo = makeFixtureRepo();
  repo.writeJson("playbook.json", evidenceDeclaration(extra, ci));
  repo.writeJson("fleet.json", starterShape("sample-repo"));
  repo.write("src/a.ts", "export const a = 1;\n");
  const base = repo.commit("base");
  repo.branch("feat/change");
  return { repo, base };
}

const check = (root: string, base: string, over: Partial<Parameters<typeof runCheck>[0]> = {}) =>
  runCheck({
    root,
    repo: repoName(root),
    bypasses: {},
    today: FIXED_TODAY,
    base: { sha: base, name: "trunk", problem: null },
    env: NO_BROKER_ENV,
    ...over,
  });

const statusOf = (report: Awaited<ReturnType<typeof runCheck>>, name: string) =>
  report.results.find((r) => r.check === name)?.status;

describe("playbook check (evidence-only) on a real worktree", () => {
  it("names the fixture repo by its origin and finds the queue's base", () => {
    const { repo, base } = repoWithBase();
    expect(repoName(repo.root)).toBe("sample-repo");
    expect(gateBase(repo.root, { SHIP_QUEUE_BASE_SHA: base }).sha).toBe(base);
    expect(gateBase(repo.root, {}).problem).toMatch(/origin\/HEAD is not set/);
  });

  it("reads many blobs in one batch, missing ones as null", () => {
    const { repo, base } = repoWithBase();
    repo.write("src/a.ts", "export const a = 2; // é\n");
    const tip = repo.commit("edit");
    const blobs = showFiles(repo.root, [`${base}:src/a.ts`, `${tip}:src/a.ts`, `${tip}:nope.ts`]);
    expect([...blobs.entries()]).toEqual([
      [`${base}:src/a.ts`, "export const a = 1;\n"],
      [`${tip}:src/a.ts`, "export const a = 2; // é\n"],
      [`${tip}:nope.ts`, null],
    ]);
  });

  it("passes every declared contract when valid tree-bound evidence receipts exist", async () => {
    const { repo, base } = repoWithBase({}, adaptiveCiSettings());
    writeEvidence(repo, "size");
    writeEvidence(repo, "fleet");
    writeEvidence(repo, "tools");
    writeEvidence(repo, "ci");
    const report = await check(repo.root, base);
    expect(statusOf(report, "declaration")).toBe("PASS");
    expect(statusOf(report, "ratchet")).toBe("PASS");
    expect(statusOf(report, "size")).toBe("PASS");
    expect(statusOf(report, "tools")).toBe("PASS");
    expect(statusOf(report, "fleet")).toBe("PASS");
    expect(statusOf(report, "generations")).toBe("PASS");
    expect(statusOf(report, "optimization")).toBe("PASS");
    expect(statusOf(report, "ci")).toBe("PASS");
    expect(report.exitCode).toBe(0);
    const sizeOnly = await check(repo.root, base, { contracts: ["size", "tools"] });
    expect(sizeOnly.exitCode).toBe(0);
  });

  it("fails a declaration that loosens against the base unless the owner overrides", async () => {
    const { repo, base } = repoWithBase();
    const head = evidenceDeclaration();
    const { optimization: _dropped, ...rest } = head.contracts;
    repo.writeJson("playbook.json", {
      evidenceDir: head.evidenceDir,
      contracts: rest,
      ci: head.ci,
    });
    repo.commit("drop optimization");
    writeEvidence(repo, "size");
    const refused = await check(repo.root, base, { contracts: ["size"] });
    expect(refused.results.find((r) => r.check === "ratchet")).toMatchObject({
      status: "FAIL",
      summary: "contract optimization removed (needs the owner's approval)",
    });
    expect(refused.exitCode).toBe(1);
    const asked: string[] = [];
    const granted = await check(repo.root, base, {
      contracts: ["size"],
      override: async (reason) => {
        asked.push(reason);
        return true;
      },
    });
    expect(asked).toEqual(["ratchet: contract optimization removed"]);
    expect(statusOf(granted, "ratchet")).toBe("PASS");
  });

  it("fails when a repo's evidence receipt reports a failing check", async () => {
    const { repo, base } = repoWithBase();
    writeEvidence(repo, "tools", {
      status: "fail",
      checks: [
        { name: "lint", status: "pass", durationMs: 50 },
        { name: "typecheck", status: "fail", durationMs: 110, detail: "broken type in src/a.ts" },
      ],
    });
    const report = await check(repo.root, base, { contracts: ["tools"] });
    expect(report.results.find((r) => r.check === "tools")).toMatchObject({
      status: "FAIL",
      errors: ["check 'typecheck' failed: broken type in src/a.ts"],
    });
  });

  it("requires every contract change to be declared under ## Contract Intent", async () => {
    const { repo, base } = repoWithBase({
      intent: { contracts: { surface: "config/contracts/feature-surfaces.json" } },
    });
    repo.writeJson("config/contracts/feature-surfaces.json", {
      routes: { "/v1/rooms": { methods: ["POST"], domain: "rooms", apiFile: "src/rooms.ts" } },
    });
    repo.commit("add a route");
    const noBody = await check(repo.root, base, { contracts: ["intent"], body: null });
    expect(statusOf(noBody, "intent")).toBe("UNPROVEN");
    const undeclared = await check(repo.root, base, {
      contracts: ["intent"],
      body: "## Summary\nx\n",
    });
    expect(undeclared.results.find((r) => r.check === "intent")?.errors[0]).toMatch(
      /^Undeclared contract change: ADD surface POST \/v1\/rooms/,
    );
    const declared = await check(repo.root, base, {
      contracts: ["intent"],
      body: "## Contract Intent\n- ADD surface POST /v1/rooms (members create rooms)\n",
    });
    expect(statusOf(declared, "intent")).toBe("PASS");
  });

  it("skips a waived contract and reports the owner's reason", async () => {
    const { repo, base } = repoWithBase();
    const report = await check(repo.root, base, {
      contracts: ["size"],
      bypasses: { size: "refactor tracked in acme-fixture#2" },
    });
    expect(report.results.find((r) => r.check === "size")?.summary).toBe(
      "bypassed by owner (refactor tracked in acme-fixture#2)",
    );
  });

  it("emits UNPROVEN for any contract or ci block omitted without an explicit opt-out (§1.2)", async () => {
    const repo = makeFixtureRepo();
    repo.writeJson("playbook.json", {
      contracts: { size: { evidence: ".playbook/evidence/size.json" } },
    });
    const base = repo.commit("base");
    writeEvidence(repo, "size");
    const report = await check(repo.root, base);
    expect(statusOf(report, "size")).toBe("PASS");
    expect(statusOf(report, "fleet")).toBe("UNPROVEN");
    expect(statusOf(report, "ci")).toBe("UNPROVEN");
    expect(report.exitCode).toBe(3);
  });

  it("fails an invalid declaration (including retired baseline/command) before any check runs", async () => {
    const { repo, base } = repoWithBase();
    repo.write("playbook.json", '{"contracts": {"size": {"baseline": "b.json"}}}');
    const report = await check(repo.root, base);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({ check: "declaration", status: "FAIL" });
    expect(report.results[0]?.errors[0]).toContain("baselines are removed");
  });

  it('honors a full "*" or "all" waiver before loading playbook.json', async () => {
    const missingRepo = makeFixtureRepo();
    missingRepo.write("src/a.ts", "export const a = 1;\n");
    const missingBase = missingRepo.commit("base");
    const missingReport = await check(missingRepo.root, missingBase, {
      bypasses: { "*": "waived" },
    });
    expect(missingReport.exitCode).toBe(0);
    expect(missingReport.results).toEqual([
      expect.objectContaining({
        check: "playbook",
        status: "PASS",
        summary: "bypassed by owner (waived)",
      }),
    ]);

    const legacyRepo = makeFixtureRepo();
    legacyRepo.writeJson("playbook.json", {
      contracts: { size: { command: "python3 scripts/size.py" } },
    });
    const legacyBase = legacyRepo.commit("legacy base");
    const legacyPass = await check(legacyRepo.root, legacyBase, {
      bypasses: { all: "owner waiver" },
    });
    expect(legacyPass.exitCode).toBe(0);
    expect(legacyPass.results[0]).toMatchObject({
      check: "playbook",
      status: "PASS",
      summary: "bypassed by owner (owner waiver)",
    });

    // Partial waivers must still validate playbook.json.
    const partialFail = await check(legacyRepo.root, legacyBase, {
      bypasses: { size: "waived" },
    });
    expect(partialFail.exitCode).toBe(1);
    expect(partialFail.results[0]).toMatchObject({ check: "declaration", status: "FAIL" });
  });

  it('still enforces the repo exceptions diff guard under a "*" waiver', async () => {
    const repo = makeFixtureRepo();
    repo.writeJson("host-guards/exceptions.json", { repos: {} });
    const base = repo.commit("base");
    repo.writeJson("host-guards/exceptions.json", {
      repos: { "sample-repo": { playbook: { size: "self-added" } } },
    });
    const refused = await check(repo.root, base, { bypasses: { "*": "waived" } });
    expect(refused.exitCode).toBe(1);
    expect(statusOf(refused, "playbook")).toBe("PASS");
    expect(statusOf(refused, "exceptions")).toBe("FAIL");

    const noBase = await check(repo.root, base, {
      bypasses: { "*": "waived" },
      base: { sha: null, name: "trunk", problem: "origin/HEAD is not set" },
    });
    expect(noBase.exitCode).toBe(3);
    expect(statusOf(noBase, "exceptions")).toBe("UNPROVEN");
  });

  it("evaluates committed playbook.json against the ratchet for owner approval", async () => {
    // Playbook 7 -> Playbook 8 migration requires no owner approval.
    const repo = makeFixtureRepo();
    repo.write("src/a.ts", "export const a = 1;\n");
    repo.writeJson("playbook.json", {
      contracts: {
        size: { command: "python3 scripts/size.py", maxLines: 500 },
        tools: { steps: [{ name: "lint", class: "lint", run: "echo ok" }] },
        optimization: { none: "library with no runtime service" },
      },
      ci: { always: ["playbook"] },
    });
    const base = repo.commit("v7 base");
    repo.branch("feat/migrate-v8");
    repo.writeJson("playbook.json", {
      evidenceDir: ".playbook/evidence",
      contracts: {
        size: { evidence: ".playbook/evidence/size.json", maxLines: 450 },
        tools: { evidence: ".playbook/evidence/tools.json" },
        optimization: { none: "library with no runtime service" },
      },
      ci: { evidence: ".playbook/evidence/ci.json", always: ["playbook"] },
    });
    repo.commit("migrate v7 -> v8 and tighten maxLines");

    const v8Decision = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      bypasses: {},
      env: NO_BROKER_ENV,
    });
    expect(v8Decision).toEqual({ requiresApproval: false, reasons: [] });

    // Adding a §1.3 single-file size exception backed by an open same-repo issue needs no approval.
    repo.writeJson("playbook.json", {
      evidenceDir: ".playbook/evidence",
      contracts: {
        size: {
          evidence: ".playbook/evidence/size.json",
          maxLines: 450,
          exceptions: [{ subject: "src/a.ts", reason: "split later", issue: "#42" }],
        },
        tools: { evidence: ".playbook/evidence/tools.json" },
        optimization: { none: "library with no runtime service" },
      },
      ci: { evidence: ".playbook/evidence/ci.json", always: ["playbook"] },
    });
    repo.commit("add issue-backed size exception");

    const openIssue = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      bypasses: {},
      env: NO_BROKER_ENV,
      issueState: async () => ({ kind: "open" }),
    });
    expect(openIssue).toEqual({
      requiresApproval: false,
      reasons: [],
      accepted: ["'src/a.ts' (#42)"],
    });

    // Worker-verified open issues are strictly repo-qualified (`owner/repo#N`) under SHIP_QUEUE_CI=1.
    const verifiedSameRepo = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      ownRepo: "example-org/example-repo",
      bypasses: {},
      env: {
        ...NO_BROKER_ENV,
        SHIP_QUEUE_CI: "1",
        SHIP_QUEUE_VERIFIED_OPEN_ISSUES: "example-org/example-repo#42",
      },
      issueState: async () => ({ kind: "closed" }),
    });
    expect(verifiedSameRepo.requiresApproval).toBe(false);

    const verifiedOtherRepo = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      ownRepo: "example-org/example-repo",
      bypasses: {},
      env: {
        ...NO_BROKER_ENV,
        SHIP_QUEUE_CI: "1",
        SHIP_QUEUE_VERIFIED_OPEN_ISSUES: "other-org/other-repo#42,42",
      },
      issueState: async () => ({ kind: "closed" }),
    });
    expect(verifiedOtherRepo.requiresApproval).toBe(true);
    expect(verifiedOtherRepo.reasons[0]).toContain("issue #42 is closed");

    const closedIssue = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      bypasses: {},
      env: NO_BROKER_ENV,
      issueState: async () => ({ kind: "closed" }),
    });
    expect(closedIssue.requiresApproval).toBe(true);
    expect(closedIssue.reasons[0]).toContain("issue #42 is closed");

    // Dropping a contract requires owner approval and names the loosening.
    repo.writeJson("playbook.json", {
      evidenceDir: ".playbook/evidence",
      contracts: {
        size: { evidence: ".playbook/evidence/size.json", maxLines: 450 },
      },
      ci: { evidence: ".playbook/evidence/ci.json", always: ["playbook"] },
    });
    repo.commit("drop tools and optimization");

    const loosened = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      bypasses: {},
      env: NO_BROKER_ENV,
    });
    expect(loosened.requiresApproval).toBe(true);
    expect(loosened.reasons).toContain("contract tools removed");

    // Waived ratchet bypasses approval.
    const waived = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      bypasses: { "*": "waived" },
      env: NO_BROKER_ENV,
    });
    expect(waived).toEqual({ requiresApproval: false, reasons: [] });

    // Deleting playbook.json fails closed and requires approval.
    NodeFS.rmSync(NodePath.join(repo.root, "playbook.json"));
    repo.commit("delete playbook.json");
    const deleted = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      bypasses: {},
      env: NO_BROKER_ENV,
    });
    expect(deleted.requiresApproval).toBe(true);
    expect(deleted.reasons[0]).toContain("missing");

    // Replacing playbook.json with a symlink at HEAD fails closed and requires approval.
    NodeFS.symlinkSync("src/a.ts", NodePath.join(repo.root, "playbook.json"));
    repo.commit("symlink playbook.json");
    const symlinked = await evaluatePlaybookDeclarationApproval({
      root: repo.root,
      baseRef: base,
      bypasses: {},
      env: NO_BROKER_ENV,
    });
    expect(symlinked.requiresApproval).toBe(true);
    expect(symlinked.reasons[0]).toContain("not a regular file");
  });

  it("runs declarationRatchet in runCheck when playbook.json is newly added on the branch", async () => {
    const repo = makeFixtureRepo();
    repo.write("src/big.ts", "export const x = 1;\n".repeat(12));
    const base = repo.commit("base without playbook");

    repo.writeJson("playbook.json", {
      evidenceDir: ".playbook/evidence",
      contracts: {
        size: {
          evidence: ".playbook/evidence/size.json",
          maxLines: 500,
          exceptions: [
            { subject: "src/*", reason: "pattern scope refused by ratchet", issue: "#42" },
          ],
        },
      },
      ci: { evidence: ".playbook/evidence/ci.json", always: ["playbook"] },
    });
    const report = await check(repo.root, base);
    expect(report.exitCode).toBe(1);
    expect(statusOf(report, "ratchet")).toBe("FAIL");
  });
});
