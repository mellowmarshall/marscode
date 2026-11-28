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
} as const satisfies Record<string, Tier>;

export const selectTier = (steps: {
  readonly knip: boolean;
  readonly tests: boolean;
  readonly patchCheck: boolean;
  readonly typecheckPackages: number;
}): Tier =>
  steps.knip || steps.tests || steps.patchCheck || steps.typecheckPackages > tier1TypecheckPackages
    ? tiers.heavy
    : tiers.static;

// A step running past this is a hang: the run already fails its bound by then.
export const defaultStepTimeoutSeconds = (tier: Tier) => tier.boundSeconds * 2;

export const tierLine = (tier: Tier) =>
  `check:changed tier: ${tier.name} (${tier.scope}), bound ${tier.boundSeconds}s wall time`;

export const boundVerdict = (tier: Tier, elapsedSeconds: number) => {
  const elapsed = `${elapsedSeconds.toFixed(1)}s`;
  return elapsedSeconds > tier.boundSeconds
    ? {
        ok: false,
        line:
          `  FAIL  ${tier.name} bound exceeded: the run took ${elapsed}, over its ${tier.boundSeconds}s bound. ` +
          "Find the slow step in the times above and make it faster, or split the change.",
      }
    : {
        ok: true,
        line: `  ${tier.name} within bound: ${elapsed} of ${tier.boundSeconds}s`,
      };
};

// Astro's typecheck rewrites its declarations in the checkout until that write moves out of it.
// Drift in these alone leaves the pass uncached; drift in any other checked input fails the run.
const knownToolOutputs = /^apps\/marketing\/\.astro\//;

export const changedInputs = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
) =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file))
    .toSorted();

export const driftVerdict = (changed: ReadonlyArray<string>) => {
  const named = (files: ReadonlyArray<string>) =>
    files.slice(0, 10).join(", ") + (files.length > 10 ? `, and ${files.length - 10} more` : "");
  const unexpected = changed.filter((file) => !knownToolOutputs.test(file));
  if (unexpected.length > 0 || changed.length === 0) {
    return {
      ok: false,
      line:
        `  FAIL  checked inputs changed during the run: ${named(unexpected) || "the input key"}. ` +
        "A check wrote into a file check:changed reads, or the tree was edited while it ran. " +
        "Move that output out of the checked inputs, or rerun on an unchanged tree.",
    };
  }
  return {
    ok: true,
    line: `  pass not cached: known tool outputs changed during the run: ${named(changed)}`,
  };
};

// The run's verdict: the steps, its tier bound, and whether its inputs held still. `changed` is
// undefined when the steps failed (the inputs are not rechecked) or the input key held.
export const runVerdict = (input: {
  readonly tier: Tier;
  readonly passed: boolean;
  readonly elapsedSeconds: number;
  readonly changed: ReadonlyArray<string> | undefined;
}) => {
  const bound = boundVerdict(input.tier, input.elapsedSeconds);
  const drift = input.changed && driftVerdict(input.changed);
  return {
    ok: input.passed && bound.ok && drift?.ok !== false,
    cache: input.passed && bound.ok && drift === undefined,
    lines: [bound.line, ...(drift ? [drift.line] : [])],
  };
};
