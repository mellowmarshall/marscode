import { parseHostIpcFactor } from "../packages/playbook/src/hostIpcFactor.ts";

export { parseHostIpcFactor };

// check:changed (the ship queue's ship_ci) names its PLAYBOOK §15 tier and fails past its
// wall-time bound. Tier 3 work (browser E2E, full suites) is CI's. Raising a bound is a loosening
// whose change states why.
export interface Tier {
  readonly name: string;
  readonly scope: string;
  readonly boundSeconds: number;
}

// A typecheck of more packages than this is whole-workspace work, as a root config change gives.
export const tier1TypecheckPackages = 8;

// Atomic whole-repo dependency or codemod migrations update manifests/lockfiles alongside 50+
// test files across packages (for example, an Effect minor bump or i18n compiler migration).
export const migrationTestFiles = 50;

export const tiers = {
  // Checks scoped to the changed files and the few packages they affect.
  static: {
    name: "Tier 1",
    scope: `format, lint, generated code, typecheck of up to ${tier1TypecheckPackages} affected packages`,
    boundSeconds: 60,
  },
  // knip walks the whole workspace graph (21-85 s on the CI hosts), a root config change
  // typechecks every package, the patch check resolves the whole install, and the tests beside
  // the changed files include the server's stateful suites (SQLite, git, processes).
  heavy: {
    name: "Tier 2",
    scope:
      "Tier 1 checks plus knip, a wider typecheck, the unused-patch install, or the tests beside the changed files",
    boundSeconds: 180,
  },
  // Whole-repo dependency upgrades and codemods touch manifests/lockfiles plus 50+ test files
  // atomically, exceeding the 180 s Tier 2 ceiling even when every individual check is healthy.
  migration: {
    name: "Tier 3",
    scope: `whole-repo dependency or codemod migration (manifest/lockfile change with ${migrationTestFiles}+ test files)`,
    boundSeconds: 900,
  },
} as const satisfies Record<string, Tier>;

export const selectTier = (steps: {
  readonly knip: boolean;
  readonly tests: boolean;
  readonly patchCheck: boolean;
  readonly typecheckPackages: number;
  readonly testFiles?: number;
}): Tier =>
  steps.patchCheck && (steps.testFiles ?? 0) >= migrationTestFiles
    ? tiers.migration
    : steps.knip ||
        steps.tests ||
        steps.patchCheck ||
        steps.typecheckPackages > tier1TypecheckPackages
      ? tiers.heavy
      : tiers.static;

export const normalizeDurationSeconds = (elapsedSeconds: number, ipcFactor = 1) =>
  elapsedSeconds * ipcFactor;

export const defaultStepTimeoutSeconds = (tier: Tier, ipcFactor = 1) => {
  const base = tier.boundSeconds * 2;
  return ipcFactor < 1 ? Math.round(base / ipcFactor) : base;
};

export const tierLine = (tier: Tier, ipcFactor = 1) =>
  `check:changed tier: ${tier.name} (${tier.scope}), bound ${tier.boundSeconds}s wall time` +
  (ipcFactor === 1 ? "" : `, host IPC factor ${ipcFactor}x`);

export const boundVerdict = (tier: Tier, elapsedSeconds: number, ipcFactor = 1) => {
  const normalizedSeconds = normalizeDurationSeconds(elapsedSeconds, ipcFactor);
  const elapsed =
    ipcFactor === 1
      ? `${elapsedSeconds.toFixed(1)}s`
      : `${normalizedSeconds.toFixed(1)}s normalized (${elapsedSeconds.toFixed(1)}s raw × ${ipcFactor})`;
  return normalizedSeconds >= tier.boundSeconds
    ? {
        ok: false,
        line:
          `  FAIL  ${tier.name} bound exceeded: the run took ${elapsed}, not under its ${tier.boundSeconds}s bound. ` +
          "Find the slow step in the times above and make it faster, or split the change.",
      }
    : {
        ok: true,
        line: `  ${tier.name} within bound: ${elapsed} of ${tier.boundSeconds}s`,
      };
};

export const changedInputs = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file))
    .toSorted();

// A check that writes into a file check:changed reads makes the run's key describe a tree no
// check saw, so any changed input fails the run.
export const driftLine = (changed: ReadonlyArray<string>) =>
  `  FAIL  checked inputs changed during the run: ${
    changed.length === 0
      ? "the input key"
      : changed.slice(0, 10).join(", ") +
        (changed.length > 10 ? `, and ${changed.length - 10} more` : "")
  }. A check wrote into a file check:changed reads, or the tree was edited while it ran. ` +
  "Move that output out of the checked inputs, or rerun on an unchanged tree.";

// The run's verdict: the steps, its tier bound, and whether its inputs held still. `changed` is
// undefined when the steps failed (the inputs are not rechecked) or the input key held.
export const runVerdict = (input: {
  readonly tier: Tier;
  readonly passed: boolean;
  readonly elapsedSeconds: number;
  readonly changed: ReadonlyArray<string> | undefined;
  readonly ipcFactor?: number;
}) => {
  const bound = boundVerdict(input.tier, input.elapsedSeconds, input.ipcFactor ?? 1);
  const ok = input.passed && bound.ok && input.changed === undefined;
  return {
    ok,
    lines: [bound.line, ...(input.changed ? [driftLine(input.changed)] : [])],
  };
};
