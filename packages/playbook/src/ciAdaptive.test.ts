// oxlint-disable effecttsgo/node-builtin-import -- Adaptive CI (§14.2) over real temp git checkouts, receipts on disk and the real `playbook` bin.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { runCheck } from "./checks.ts";
import { ADAPTIVE_FIX, adaptiveCiErrors } from "./ciAdaptive.ts";
import { validateDeclaration } from "./declaration.ts";
import { DEFAULT_EVIDENCE_DIR, validateSectionEvidence } from "./evidence.ts";
import { parseHostIpcFactor } from "./hostIpcFactor.ts";
import { declarationRatchet, reportedCommandChanges } from "./ratchet.ts";
import { renderResult } from "./result.ts";
import {
  adaptiveCiSettings,
  cleanupTempDirs,
  evidenceDeclaration,
  FIXED_TODAY,
  makeFixtureRepo,
  NO_BROKER_ENV,
  writeEvidence,
  type FixtureRepo,
} from "./testing/fixtureRepo.ts";

afterEach(cleanupTempDirs);

const BIN = NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url));
const RECEIPT = `${DEFAULT_EVIDENCE_DIR}/ci.json`;

const bareCiDeclaration = (ci: object) => evidenceDeclaration({}, { evidence: RECEIPT, ...ci });
const ciDeclaration = (ci: object = {}) => evidenceDeclaration({}, adaptiveCiSettings(ci));

/** A repo whose branch changes one shell script against its base. */
function shellScriptChange(
  ci: object = {},
  options: { bare?: boolean } = {},
): {
  repo: FixtureRepo;
  base: string;
} {
  const repo = makeFixtureRepo();
  repo.write(".gitignore", `${DEFAULT_EVIDENCE_DIR}/\n`);
  repo.writeJson("playbook.json", options.bare ? bareCiDeclaration(ci) : ciDeclaration(ci));
  repo.write("scripts/deploy.sh", "echo one\n");
  const base = repo.commit("base");
  repo.branch("feat/change");
  repo.write("scripts/deploy.sh", "echo two\n");
  repo.commit("change one shell script");
  return { repo, base };
}

async function checkCi(repo: FixtureRepo, base: string) {
  const report = await runCheck({
    root: repo.root,
    repo: "sample-repo",
    contracts: ["ci"],
    bypasses: {},
    today: FIXED_TODAY,
    base: { sha: base, name: "trunk", problem: null },
    env: NO_BROKER_ENV,
  });
  return report.results.find((r) => r.check === "ci")!;
}

const pass = (name: string, durationMs: number, extra: object = {}) => ({
  name,
  status: "pass",
  durationMs,
  ...extra,
});

describe("adaptive ci: mandatory declared inputs", () => {
  it("enforces adaptive CI unconditionally even when ci.adaptive is omitted, and requires planner and probes", async () => {
    const { repo, base } = shellScriptChange({});
    writeEvidence(repo, "ci");
    expect(await checkCi(repo, base)).toMatchObject({
      status: "PASS",
      summary: "1 check(s) passed in 500ms: ci checks passed",
    });

    // Omitting ci.adaptive never disables input checking.
    writeEvidence(repo, "ci", {
      checks: [pass("web-e2e", 42, { inputs: ["apps/web/"] }), pass("lint", 5)],
    });
    const omittedFlag = await checkCi(repo, base);
    expect(omittedFlag.status).toBe("FAIL");
    expect(omittedFlag.errors).toEqual([
      "ci check 'web-e2e' ran, and no changed file matches its inputs (apps/web/) (§14.2)",
      "ci check 'lint' declares neither inputs nor always: give it inputs, or always: true (§14.2)",
    ]);

    // Active CI without ci.planner and ci.probes is refused.
    const bare = shellScriptChange({}, { bare: true });
    writeEvidence(bare.repo, "ci");
    const missingPlannerAndProbes = await checkCi(bare.repo, bare.base);
    expect(missingPlannerAndProbes.status).toBe("FAIL");
    expect(missingPlannerAndProbes.errors).toEqual([
      "ci declaration must set ci.planner (§14.2)",
      "ci declaration must declare at least one probe in ci.probes (§14.2)",
    ]);

    // Explicitly opting out via ci.adaptive: false is refused by schema validation.
    expect(validateDeclaration(ciDeclaration({ adaptive: false }))).toEqual([
      "ci.adaptive: false is not one of: true",
    ]);
  });

  it("refuses regex and arbitrary glob inputs", async () => {
    const { repo, base } = shellScriptChange({ adaptive: true });
    for (const pattern of [
      ".",
      "^",
      ".*",
      "x?",
      "a|.",
      "^apps/|.",
      "\\.sh$",
      "^scripts/",
      "apps/web/*",
      "**/*",
    ]) {
      writeEvidence(repo, "ci", { checks: [pass("heavy", 40, { inputs: [pattern] })] });
      const result = await checkCi(repo, base);
      expect(result.status, `expected '${pattern}' to fail`).toBe("FAIL");
      expect(result.errors[0]).toMatch(/not allowed/);
    }
  });

  it("does not take the receipt's own file list when the base's diff cannot be read", async () => {
    const { repo } = shellScriptChange({ adaptive: true });
    writeEvidence(repo, "ci", {
      checks: [pass("web-typecheck", 90, { inputs: ["apps/web/"] })],
      changedFiles: ["apps/web/page.tsx"],
    });
    const result = await checkCi(repo, "0000000000000000000000000000000000000000");
    expect(result.status).not.toBe("PASS");
    expect(JSON.stringify(result)).toContain("cannot tell which files");
  });

  it("passes checks whose plain inputs are in the diff or that are always", async () => {
    const { repo, base } = shellScriptChange({ adaptive: true });
    writeEvidence(repo, "ci", {
      checks: [
        pass("plain-exact", 10, { inputs: ["scripts/deploy.sh"] }),
        pass("plain-dir", 10, { inputs: ["scripts/"] }),
        pass("plain-ext", 10, { inputs: ["*.sh"] }),
        pass("plain-dir-ext", 10, { inputs: ["scripts/*.sh"] }),
        pass("plain-subtree-ext", 10, { inputs: ["scripts/**/*.sh"] }),
        pass("plain-basename", 10, { inputs: ["**/deploy.sh"] }),
        pass("lint", 5, { always: true }),
      ],
    });
    expect((await checkCi(repo, base)).status).toBe("PASS");

    writeEvidence(repo, "ci", {
      checks: [pass("wrong-exact", 10, { inputs: ["scripts/deployXsh"] })],
    });
    expect((await checkCi(repo, base)).status).toBe("FAIL");
  });

  it("justifies suites triggered by declared ci.proofs inputs without regex inputs", async () => {
    const proofs = {
      "resilience.deploy": {
        mode: "observe",
        inputs: ["scripts/deploy.sh"],
        suites: ["runner-db"],
        requires: ["deploy-recovery"],
      },
    };
    const { repo, base } = shellScriptChange({ adaptive: true, proofs });
    writeEvidence(repo, "ci", {
      checks: [
        pass("runner-db", 40, { proofs: ["deploy-recovery"] }),
        pass("lint", 5, { always: true }),
      ],
      measurements: { selectedSuites: ["runner-db"], setupMs: 5, testMs: 40, tier1Ms: 45 },
    });
    expect((await checkCi(repo, base)).status).toBe("PASS");

    writeEvidence(repo, "ci", {
      checks: [
        pass("runner-db", 40, { inputs: ["sql/"], proofs: ["deploy-recovery"] }),
        pass("unrelated-suite", 20),
      ],
      measurements: { selectedSuites: ["runner-db"], setupMs: 5, testMs: 55, tier1Ms: 60 },
    });
    const res = await checkCi(repo, base);
    expect(res.status).toBe("FAIL");
    expect(res.errors).toEqual([
      "ci check 'unrelated-suite' declares neither inputs nor always: give it inputs, or always: true (§14.2)",
    ]);

    const other = makeFixtureRepo();
    other.write(".gitignore", `${DEFAULT_EVIDENCE_DIR}/\n`);
    other.writeJson("playbook.json", ciDeclaration({ adaptive: true, proofs }));
    other.write("README.md", "one\n");
    const otherBase = other.commit("base");
    other.branch("feat/docs");
    other.write("README.md", "two\n");
    other.commit("change readme");
    writeEvidence(other, "ci", {
      checks: [pass("runner-db", 40, { inputs: ["sql/"] })],
      measurements: { selectedSuites: ["runner-db"], setupMs: 5, testMs: 35, tier1Ms: 40 },
    });
    expect((await checkCi(other, otherBase)).status).toBe("FAIL");
  });

  it("fails a check that ran when no changed file matches its inputs, and says what to do", async () => {
    const { repo, base } = shellScriptChange({ adaptive: true });
    writeEvidence(repo, "ci", {
      checks: [
        pass("shellcheck", 40, { inputs: ["*.sh"] }),
        pass("web-typecheck", 90, { inputs: ["apps/web/", "pnpm-lock.yaml"] }),
        pass("migrations-replay", 70, { inputs: [] }),
        pass("both", 1, { inputs: ["*.sh"], always: true }),
      ],
    });
    const result = await checkCi(repo, base);
    expect(result.status).toBe("FAIL");
    expect(result.errors).toEqual([
      "ci check 'web-typecheck' ran, and no changed file matches its inputs (apps/web/, pnpm-lock.yaml) (§14.2)",
      "ci check 'migrations-replay' inputs must be a non-empty array of path declarations (§14.2)",
      "ci check 'both' declares both inputs and always: keep one (§14.2)",
    ]);
    expect(result.fix).not.toBe(ADAPTIVE_FIX);
    writeEvidence(repo, "ci", {
      checks: [pass("web-typecheck", 90, { inputs: ["apps/web/", "pnpm-lock.yaml"] })],
    });
    const wide = await checkCi(repo, base);
    expect(wide.fix).toBe(ADAPTIVE_FIX);
    const fix = wide.fix ?? "";
    const order = ["narrow the check's inputs", "attach it to the step", "replace the check"];
    expect(order.map((step) => fix.indexOf(step))).toEqual(
      order.map((step) => fix.indexOf(step)).toSorted((a, b) => a - b),
    );
    expect(order.every((step) => fix.includes(step))).toBe(true);
    expect(renderResult(result).split("\n").length).toBeLessThanOrEqual(6);
  });

  it("judges the diff git gives, and the receipt's changedFiles only when there is no base", () => {
    const { repo, base } = shellScriptChange({ adaptive: true });
    const settings = adaptiveCiSettings({ adaptive: true });
    const validate = (baseSha: string | null) =>
      validateSectionEvidence({
        root: repo.root,
        section: "ci",
        settings,
        evidenceDir: DEFAULT_EVIDENCE_DIR,
        env: NO_BROKER_ENV,
        baseSha,
      });
    const web = [pass("web-typecheck", 90, { inputs: ["apps/web/"] })];
    writeEvidence(repo, "ci", { checks: web, changedFiles: undefined });
    expect(validate(null)).toMatchObject({
      status: "UNPROVEN",
      summary: "cannot tell which files the CI run was judged against (§14.2)",
    });
    writeEvidence(repo, "ci", { checks: web, changedFiles: ["apps/web/src/main.ts"] });
    expect(validate(null).status).toBe("PASS");
    // With a base, git's diff decides: the receipt cannot name files the branch did not change.
    expect(validate(base).status).toBe("FAIL");
  });
});

describe("adaptive ci: always is tier 1", () => {
  const always = (ms: number) => [
    pass("lint", ms, { always: true }),
    pass("format", ms, { always: true }),
    pass("size", ms, { always: true }),
    pass("shellcheck", 100, { inputs: ["*.sh"] }),
  ];
  const tier3 = (ms: number) => ({
    durationMs: ms,
    measurements: { setupMs: 100, testMs: ms - 100, tier3Ms: ms, selectedSuites: ["unit"] },
  });

  it("holds the always checks to the tier 1 ceiling whatever tier the run was", async () => {
    const { repo, base } = shellScriptChange({ adaptive: true });
    writeEvidence(repo, "ci", { checks: always(20_000), ...tier3(61_000) });
    expect((await checkCi(repo, base)).status).toBe("PASS");
    writeEvidence(repo, "ci", { checks: always(25_000), ...tier3(80_000) });
    const result = await checkCi(repo, base);
    expect(result.status).toBe("FAIL");
    expect(result.errors).toEqual([
      "ci always checks take 75000ms, over the tier 1 ceiling 60000ms (slowest: 'lint' 25000ms, 'format' 25000ms, 'size' 25000ms); no exception lifts this (§14.2)",
    ]);
    expect(result.fix).toBe(ADAPTIVE_FIX);

    const tight = shellScriptChange({ adaptive: true, maxTier1Ms: 30_000 });
    writeEvidence(tight.repo, "ci", { checks: always(20_000), ...tier3(61_000) });
    expect((await checkCi(tight.repo, tight.base)).errors[0]).toContain(
      "over the tier 1 ceiling 30000ms",
    );
    const raised = shellScriptChange({ adaptive: true, maxTier1Ms: 120_000 });
    writeEvidence(raised.repo, "ci", { checks: always(25_000), ...tier3(76_000) });
    expect((await checkCi(raised.repo, raised.base)).errors[0]).toContain(
      "over the tier 1 ceiling 60000ms",
    );
  });

  it("is not lifted by a declared scoped exception", async () => {
    const exception = {
      subject: "always-over-tier-1",
      reason: "The always checks are slow on this runner",
      issue: "#12",
    };
    const { repo, base } = shellScriptChange({ adaptive: true, exceptions: [exception] });
    writeEvidence(repo, "ci", {
      checks: always(25_000),
      exceptions: [exception],
      ...tier3(80_000),
    });
    const result = await checkCi(repo, base);
    expect(result.status).toBe("FAIL");
    expect(result.summary).toContain("ci always checks take 75000ms");
  });

  it("scales the always floor by PLAYBOOK_HOST_IPC_FACTOR and rejects invalid factors", () => {
    const checks = always(35_000); // sum = 105,000 ms
    const changed = ["scripts/deploy.sh"];
    // At ipc_factor=0.5, normalized sum is 52,500 ms <= 60,000 ms.
    expect(adaptiveCiErrors(checks, { adaptive: true }, changed, 0.5)).toEqual([]);
    // At ipc_factor=0.6, normalized sum is 63,000 ms > 60,000 ms.
    const over = adaptiveCiErrors(checks, { adaptive: true }, changed, 0.6);
    expect(over).toHaveLength(1);
    expect(over[0]).toContain("normalized 63000ms at ipc_factor=0.6");
    // At ipc_factor=2.0 (faster than reference), tightens ceiling: 3 * 12,000 * 2 = 72,000 ms > 60,000 ms.
    const tight = adaptiveCiErrors(always(12_000), { adaptive: true }, changed, 2);
    expect(tight).toHaveLength(1);
    expect(tight[0]).toContain("normalized 72000ms at ipc_factor=2");

    expect(parseHostIpcFactor({})).toEqual({ ok: true, factor: 1 });
    expect(parseHostIpcFactor({ PLAYBOOK_HOST_IPC_FACTOR: "0.45" })).toEqual({
      ok: true,
      factor: 0.45,
    });
    for (const bad of ["NaN", "Infinity", "0", "-0.5", "0.05", "11", "abc"]) {
      const parsed = parseHostIpcFactor({ PLAYBOOK_HOST_IPC_FACTOR: bad });
      expect(parsed.ok, `expected '${bad}' to fail`).toBe(false);
    }
  });
});

describe("adaptive ci: probe diffs", () => {
  const probes = [
    {
      name: "one-shell-script",
      files: ["scripts/deploy.sh"],
      maxChecks: 2,
      maxTier: 1,
      forbid: ["typecheck", "e2e-*"],
    },
    { name: "lockfile", files: ["pnpm-lock.yaml"], maxChecks: 3, maxTier: 2 },
  ];
  const lint = { name: "lint", tier: 1, always: true };
  const shellcheck = { name: "shellcheck", tier: 1, always: false };
  const typecheck = { name: "typecheck", tier: 2, always: false };
  const e2e = { name: "e2e-web", tier: 3, always: false };
  const selection = (shell: object[], lock: object[]) => [
    { name: "one-shell-script", files: ["scripts/deploy.sh"], checks: shell },
    { name: "lockfile", files: ["pnpm-lock.yaml"], checks: lock },
  ];

  it("requires exact positive selection in addition to limits", async () => {
    const { repo, base } = shellScriptChange({
      probes: [{ ...probes[0], require: ["shellcheck"] }],
    });
    writeEvidence(repo, "ci", { probes: selection([lint], []) });
    expect((await checkCi(repo, base)).summary).toContain(
      "did not select required check 'shellcheck'",
    );
    writeEvidence(repo, "ci", { probes: selection([lint, shellcheck], []) });
    expect((await checkCi(repo, base)).status).toBe("PASS");
  });

  it("accepts exact names and plain prefixes in forbid and rejects malformed entries", async () => {
    const { repo, base } = shellScriptChange({
      probes: [
        {
          name: "one-shell-script",
          files: ["scripts/deploy.sh"],
          maxChecks: 3,
          forbid: ["unit.a", "e2e-*"],
        },
      ],
    });
    writeEvidence(repo, "ci", {
      probes: [
        {
          name: "one-shell-script",
          files: ["scripts/deploy.sh"],
          checks: [lint, { name: "unitXa", tier: 1, always: false }],
        },
      ],
    });
    expect((await checkCi(repo, base)).status).toBe("PASS");

    writeEvidence(repo, "ci", {
      probes: [
        {
          name: "one-shell-script",
          files: ["scripts/deploy.sh"],
          checks: [lint, { name: "unit.a", tier: 1, always: false }, e2e],
        },
      ],
    });
    expect((await checkCi(repo, base)).errors).toEqual([
      "ci probe 'one-shell-script' selects forbidden check 'unit.a' (§14.2)",
      "ci probe 'one-shell-script' selects forbidden check 'e2e-web' (§14.2)",
    ]);

    for (const bad of ["*", "   ", "e2e-.*", "^unit$", "a|b", "(unclosed", "\\d+"]) {
      const errs = validateDeclaration(
        ciDeclaration({ probes: [{ name: "x", files: ["a.sh"], forbid: [bad] }] }),
      );
      expect(errs.length, `expected forbid '${bad}' to fail`).toBeGreaterThan(0);
    }
  });

  it("accepts the declaration fields and refuses an unknown probe key", () => {
    const ci = { adaptive: true, planner: "node scripts/ci/plan.mjs", probes };
    expect(validateDeclaration(ciDeclaration(ci))).toEqual([]);
    const bad = { probes: [{ name: "x", files: ["a.sh"], maxTier: 4, limit: 1 }] };
    expect(validateDeclaration(ciDeclaration(bad))).toEqual([
      "ci.probes[0]: unknown key 'limit' (allowed: name, files, maxChecks, maxTier, require, forbid)",
      "ci.probes[0].maxTier: 4 is not one of: 1, 2, 3",
    ]);
  });

  it("validates the planner's selection the receipt records for each declared probe", async () => {
    const { repo, base } = shellScriptChange({ probes });
    writeEvidence(repo, "ci", { probes: undefined });
    expect((await checkCi(repo, base)).errors).toEqual([
      "ci evidence must record probes[] {name, files, checks}: the planner's selection for each declared probe, as `playbook ci-probes --json` prints it (§14.3)",
    ]);
    writeEvidence(repo, "ci", { probes: selection([lint, shellcheck], [lint, typecheck]) });
    expect((await checkCi(repo, base)).status).toBe("PASS");

    writeEvidence(repo, "ci", {
      probes: selection([lint, shellcheck, typecheck, e2e], [lint, typecheck, e2e]),
    });
    const over = await checkCi(repo, base);
    expect(over.status).toBe("FAIL");
    expect(over.errors).toEqual([
      "ci probe 'one-shell-script' selects 4 checks, over maxChecks 2: lint, shellcheck, typecheck, e2e-web (§14.2)",
      "ci probe 'one-shell-script' selects check 'typecheck' at tier 2, over maxTier 1 (§14.2)",
      "ci probe 'one-shell-script' selects forbidden check 'typecheck' (§14.2)",
      "ci probe 'one-shell-script' selects check 'e2e-web' at tier 3, over maxTier 1 (§14.2)",
      "ci probe 'one-shell-script' selects forbidden check 'e2e-web' (§14.2)",
      "ci probe 'lockfile' selects check 'e2e-web' at tier 3, over maxTier 2 (§14.2)",
    ]);
    expect(over.fix).toBe(ADAPTIVE_FIX);

    writeEvidence(repo, "ci", {
      probes: [
        { name: "one-shell-script", files: ["README.md"], checks: [lint] },
        { name: "lockfile", files: ["pnpm-lock.yaml"], checks: [{ name: "lint", tier: 9 }] },
      ],
    });
    expect((await checkCi(repo, base)).errors).toEqual([
      "ci probe 'one-shell-script' was planned for other files than playbook.json declares (§14.3)",
      "ci probe 'lockfile': checks[0] ('lint') tier must be 1, 2 or 3 (§14.3)",
    ]);
    writeEvidence(repo, "ci", { probes: selection([lint], [lint]).slice(0, 1) });
    expect((await checkCi(repo, base)).errors).toEqual([
      "ci probe 'lockfile' has no planner selection in the receipt: write the output of playbook ci-probes --json into it (§14.3)",
    ]);
  });

  const PLANNER = `import * as fs from "node:fs";
const files = fs.readFileSync(0, "utf8").split("\\n").filter(Boolean);
const checks = [{ name: "lint", tier: 1, always: true }];
if (files.some((f) => f.endsWith(".sh"))) checks.push({ name: "shellcheck", tier: 1, always: false });
if (files.includes("pnpm-lock.yaml")) {
  checks.push({ name: "typecheck", tier: 2, always: false });
  checks.push({ name: process.env.PLAN_E2E ?? "unit", tier: process.env.PLAN_E2E ? 3 : 2, always: false });
}
console.log(JSON.stringify({ checks }));
`;

  function playbook(cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) {
    const res = NodeChildProcess.spawnSync(process.execPath, [BIN, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...NO_BROKER_ENV, ...env },
    });
    return { code: res.status, out: res.stdout, err: res.stderr };
  }

  it("`playbook ci-probes` runs the declared planner on each probe, and its --json is the receipt's probes[]", async () => {
    const hostile = "scripts/$(touch pwned).sh";
    const planner = `"${process.execPath}" scripts/ci/plan.mjs`;
    const declared = [...probes, { name: "odd-name", files: [hostile], maxChecks: 2 }];
    const { repo, base } = shellScriptChange({ planner, probes: declared });
    repo.write("scripts/ci/plan.mjs", PLANNER);
    repo.commit("add the planner");

    const ok = playbook(repo.root, ["ci-probes"]);
    expect(ok.out.trim().split("\n")).toEqual([
      "PASS ci probe one-shell-script: 2 check(s) selected",
      "PASS ci probe lockfile: 3 check(s) selected",
      "PASS ci probe odd-name: 2 check(s) selected",
    ]);
    expect(ok.code).toBe(0);
    // A probe path reaches the planner on stdin: it is never part of a command line.
    expect(NodeFS.existsSync(NodePath.join(repo.root, "pwned"))).toBe(false);

    const json = playbook(repo.root, ["ci-probes", "--json"]);
    expect(json.code).toBe(0);
    const recorded = JSON.parse(json.out) as { probes: Array<{ name: string; files: string[] }> };
    expect(recorded.probes.map((p) => p.name)).toEqual([
      "one-shell-script",
      "lockfile",
      "odd-name",
    ]);
    expect(recorded.probes[2]!.files).toEqual([hostile]);
    writeEvidence(repo, "ci", { probes: recorded.probes });
    expect((await checkCi(repo, base)).status).toBe("PASS");

    const over = playbook(repo.root, ["ci-probes"], { PLAN_E2E: "e2e-web" });
    expect(over.code).toBe(1);
    expect(over.out).toContain(
      "FAIL ci probe lockfile: ci probe 'lockfile' selects check 'e2e-web' at tier 3, over maxTier 2 (§14.2)",
    );
    expect(over.out).toContain(`  fix: ${ADAPTIVE_FIX}`);

    repo.write("scripts/ci/plan.mjs", "process.exit(3);\n");
    repo.commit("break the planner");
    const broken = playbook(repo.root, ["ci-probes"]);
    expect(broken.code).toBe(1);
    expect(broken.out).toContain("FAIL ci probe lockfile: the planner exited 3");

    const none = makeFixtureRepo();
    none.writeJson("playbook.json", bareCiDeclaration({}));
    expect(playbook(none.root, ["ci-probes"])).toMatchObject({
      code: 2,
      err: "playbook ci-probes: playbook.json must declare ci.planner and ci.probes\n",
    });
  });
});

describe("adaptive ci: the ratchet", () => {
  const probe = {
    name: "one-shell-script",
    files: ["scripts/deploy.sh"],
    maxChecks: 2,
    maxTier: 1,
  };
  const strict = bareCiDeclaration({
    adaptive: true,
    planner: "node scripts/ci/plan.mjs",
    probes: [{ ...probe, forbid: ["typecheck", "e2e-*"] }],
  });
  const problems = (head: object, base: object) =>
    declarationRatchet(head as never, base as never).problems;

  it("holds setting adaptive false, removing planner or probes, and raising limits", () => {
    expect(problems(bareCiDeclaration({}), strict)).toEqual([
      "ci.planner removed (§14.2)",
      "ci.probes removed probe 'one-shell-script' (§14.2)",
    ]);
    // Removing a redundant adaptive: true while keeping planner and probes is not a loosening.
    expect(
      problems(
        bareCiDeclaration({
          planner: "node scripts/ci/plan.mjs",
          probes: [{ ...probe, forbid: ["typecheck", "e2e-*"] }],
        }),
        strict,
      ),
    ).toEqual([]);
    const raised = bareCiDeclaration({
      adaptive: false,
      planner: "node scripts/ci/plan2.mjs",
      probes: [
        { ...probe, files: ["README.md"], maxChecks: 5, maxTier: undefined, forbid: ["typecheck"] },
      ],
    });
    expect(problems(raised, strict)).toEqual([
      "ci.adaptive turned off (§14.2)",
      'ci.probes \'one-shell-script\' files changed: ["scripts/deploy.sh"] -> ["README.md"]',
      "ci.probes 'one-shell-script' maxChecks raised: 2 -> 5 (§14.2)",
      "ci.probes 'one-shell-script' maxTier raised: 1 -> None (§14.2)",
      "ci.probes 'one-shell-script' forbid removed: e2e-* (§14.2)",
    ]);
    expect(reportedCommandChanges(raised as never, strict as never)).toEqual([
      'ci.planner: "node scripts/ci/plan.mjs" -> "node scripts/ci/plan2.mjs"',
    ]);
  });

  it("lets a branch add probes, add forbids, and lower limits", () => {
    expect(problems(strict, bareCiDeclaration({}))).toEqual([]);
    const tighter = bareCiDeclaration({
      adaptive: true,
      planner: "node scripts/ci/plan.mjs",
      probes: [
        { ...probe, maxChecks: 1, forbid: ["typecheck", "e2e-*", "migrations"] },
        { name: "lockfile", files: ["pnpm-lock.yaml"], maxTier: 2 },
      ],
    });
    expect(problems(tighter, strict)).toEqual([]);
  });
});
