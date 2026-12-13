import { assert, describe, it } from "@effect/vitest";

import { parseHostIpcFactor } from "../packages/playbook/src/hostIpcFactor.ts";
import {
  changedInputs,
  defaultStepTimeoutSeconds,
  runVerdict,
  selectTier,
  tierLine,
  tiers,
} from "./check-changed-tiers.ts";

describe("check:changed tiers", () => {
  it("names the tier and its bound, by how much work the run selected", () => {
    const quiet = { knip: false, tests: false, patchCheck: false, typecheckPackages: 8 };
    assert.strictEqual(selectTier(quiet), tiers.static);
    assert.strictEqual(selectTier({ ...quiet, knip: true }), tiers.heavy);
    assert.strictEqual(selectTier({ ...quiet, tests: true }), tiers.heavy);
    assert.strictEqual(selectTier({ ...quiet, patchCheck: true }), tiers.heavy);
    // A root config change (tsconfig.base.json, vite.config.ts) typechecks every package.
    assert.strictEqual(selectTier({ ...quiet, typecheckPackages: 52 }), tiers.heavy);
    // Whole-repo dependency/codemod migrations need both manifest/lockfile changes and 50+ test files.
    assert.strictEqual(selectTier({ ...quiet, patchCheck: true, testFiles: 49 }), tiers.heavy);
    assert.strictEqual(selectTier({ ...quiet, tests: true, testFiles: 70 }), tiers.heavy);
    assert.strictEqual(
      selectTier({ ...quiet, patchCheck: true, tests: true, testFiles: 50 }),
      tiers.migration,
    );
    assert.match(
      tierLine(tiers.heavy),
      /^check:changed tier: Tier 2 \(.*\), bound 180s wall time$/,
    );
    assert.match(
      tierLine(tiers.migration),
      /^check:changed tier: Tier 3 \(.*\), bound 900s wall time$/,
    );
    assert.strictEqual(
      tierLine(tiers.static),
      "check:changed tier: Tier 1 (format, lint, generated code, typecheck of up to 8 affected packages), bound 60s wall time",
    );
    assert.strictEqual(defaultStepTimeoutSeconds(tiers.static), 120);
    assert.strictEqual(defaultStepTimeoutSeconds(tiers.heavy), 360);
    assert.strictEqual(defaultStepTimeoutSeconds(tiers.migration), 1800);
  });

  it("fails a passing run that took longer than its tier bound, with the times named", () => {
    const over = runVerdict({
      tier: tiers.static,
      passed: true,
      elapsedSeconds: 61.25,
      changed: undefined,
    });
    assert.isFalse(over.ok);
    assert.deepStrictEqual(over.lines, [
      "  FAIL  Tier 1 bound exceeded: the run took 61.3s, not under its 60s bound. " +
        "Find the slow step in the times above and make it faster, or split the change.",
    ]);

    const within = runVerdict({
      tier: tiers.heavy,
      passed: true,
      elapsedSeconds: 120,
      changed: undefined,
    });
    assert.deepStrictEqual(within, {
      ok: true,
      lines: ["  Tier 2 within bound: 120.0s of 180s"],
    });
    // The bound is a ceiling: a run of exactly 60 s fails Tier 1.
    assert.isFalse(
      runVerdict({ tier: tiers.static, passed: true, elapsedSeconds: 60, changed: undefined }).ok,
    );
    assert.isTrue(
      runVerdict({ tier: tiers.static, passed: true, elapsedSeconds: 59.9, changed: undefined }).ok,
    );
    assert.isFalse(
      runVerdict({ tier: tiers.heavy, passed: false, elapsedSeconds: 5, changed: undefined }).ok,
    );
  });

  it("fails a run whose checked inputs changed while it ran", () => {
    const before = new Map([
      ["(diff against base)", "a"],
      ["packages/shared/src/gen.d.ts", "b"],
      ["apps/marketing/.astro/types.d.ts", "c"],
    ]);
    const after = new Map([
      ["(diff against base)", "a"],
      ["packages/shared/src/gen.d.ts", "B"],
      ["apps/marketing/.astro/types.d.ts", "C"],
      ["apps/web/.env.local", "new"],
    ]);
    const changed = changedInputs(before, after);
    assert.deepStrictEqual(changed, [
      "apps/marketing/.astro/types.d.ts",
      "apps/web/.env.local",
      "packages/shared/src/gen.d.ts",
    ]);
    const verdict = runVerdict({ tier: tiers.heavy, passed: true, elapsedSeconds: 10, changed });
    assert.isFalse(verdict.ok);
    assert.strictEqual(
      verdict.lines[1],
      "  FAIL  checked inputs changed during the run: apps/marketing/.astro/types.d.ts, apps/web/.env.local, packages/shared/src/gen.d.ts. " +
        "A check wrote into a file check:changed reads, or the tree was edited while it ran. " +
        "Move that output out of the checked inputs, or rerun on an unchanged tree.",
    );
    // A changed key with no changed input still fails rather than passing silently.
    assert.isFalse(
      runVerdict({ tier: tiers.heavy, passed: true, elapsedSeconds: 10, changed: [] }).ok,
    );
  });

  it("normalizes tier bounds and scales step timeouts inversely with PLAYBOOK_HOST_IPC_FACTOR", () => {
    assert.deepStrictEqual(parseHostIpcFactor({}), { ok: true, factor: 1 });
    assert.deepStrictEqual(parseHostIpcFactor({ PLAYBOOK_HOST_IPC_FACTOR: "0.6" }), {
      ok: true,
      factor: 0.6,
    });
    assert.isFalse(parseHostIpcFactor({ PLAYBOOK_HOST_IPC_FACTOR: "0" }).ok);
    assert.isFalse(parseHostIpcFactor({ PLAYBOOK_HOST_IPC_FACTOR: "0.05" }).ok);
    assert.isFalse(parseHostIpcFactor({ PLAYBOOK_HOST_IPC_FACTOR: "10.5" }).ok);
    assert.isFalse(parseHostIpcFactor({ PLAYBOOK_HOST_IPC_FACTOR: "fast" }).ok);

    assert.strictEqual(defaultStepTimeoutSeconds(tiers.heavy, 1), 360);
    assert.strictEqual(defaultStepTimeoutSeconds(tiers.heavy, 1.5), 360);
    assert.strictEqual(defaultStepTimeoutSeconds(tiers.heavy, 0.5), 720);
    assert.strictEqual(defaultStepTimeoutSeconds(tiers.heavy, 0.6), 600);

    assert.strictEqual(
      tierLine(tiers.heavy, 0.6),
      `${tierLine(tiers.heavy)}, host IPC factor 0.6x`,
    );

    const slowerHostPass = runVerdict({
      tier: tiers.heavy,
      passed: true,
      elapsedSeconds: 250,
      changed: undefined,
      ipcFactor: 0.6,
    });
    assert.deepStrictEqual(slowerHostPass, {
      ok: true,
      lines: ["  Tier 2 within bound: 150.0s normalized (250.0s raw × 0.6) of 180s"],
    });

    const slowerHostFail = runVerdict({
      tier: tiers.heavy,
      passed: true,
      elapsedSeconds: 310,
      changed: undefined,
      ipcFactor: 0.6,
    });
    assert.isFalse(slowerHostFail.ok);
    assert.deepStrictEqual(slowerHostFail.lines, [
      "  FAIL  Tier 2 bound exceeded: the run took 186.0s normalized (310.0s raw × 0.6), not under its 180s bound. " +
        "Find the slow step in the times above and make it faster, or split the change.",
    ]);

    const fasterHostFail = runVerdict({
      tier: tiers.static,
      passed: true,
      elapsedSeconds: 40,
      changed: undefined,
      ipcFactor: 1.5,
    });
    assert.isFalse(fasterHostFail.ok);
  });
});
