/**
 * §14.2 probe diffs: playbook.json declares sample diffs (`ci.probes`) with a limit each, and
 * the repository's planner says which checks it selects for one. `playbook check` reads the
 * selections from the `ci` receipt's `probes[]`; `playbook ci-probes` runs the planner.
 */
import { forbidsCheck } from "./ciPathInputs.ts";
import { isRecord } from "./strictJson.ts";

export interface CiProbe {
  readonly name: string;
  readonly files: ReadonlyArray<string>;
  readonly maxChecks?: number | undefined;
  readonly maxTier?: number | undefined;
  readonly require: ReadonlyArray<string>;
  readonly forbid: ReadonlyArray<string>;
}

export interface PlannedCheck {
  readonly name: string;
  readonly tier: number;
  readonly always: boolean;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];

/** The probes a `ci` block declares (the schema has checked their shape). */
export function declaredProbes(settings: Readonly<Record<string, unknown>>): CiProbe[] {
  const out: CiProbe[] = [];
  for (const item of Array.isArray(settings.probes) ? settings.probes : []) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    out.push({
      name: item.name,
      files: strings(item.files),
      maxChecks: typeof item.maxChecks === "number" ? item.maxChecks : undefined,
      maxTier: typeof item.maxTier === "number" ? item.maxTier : undefined,
      require: strings(item.require),
      forbid: strings(item.forbid),
    });
  }
  return out;
}

/** The planner's selection in VALUE (`{checks: [{name, tier, always}]}`), or why it is not one. */
export function plannedChecks(value: unknown): ReadonlyArray<PlannedCheck> | string {
  if (!isRecord(value) || !Array.isArray(value.checks)) {
    return 'the planner must give {"checks": [{"name", "tier", "always"}]}';
  }
  const out: PlannedCheck[] = [];
  for (let i = 0; i < value.checks.length; i++) {
    const item: unknown = value.checks[i];
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) {
      return `checks[${i}].name must be a non-empty string`;
    }
    if (item.tier !== 1 && item.tier !== 2 && item.tier !== 3) {
      return `checks[${i}] ('${item.name}') tier must be 1, 2 or 3`;
    }
    if (item.always !== undefined && typeof item.always !== "boolean") {
      return `checks[${i}] ('${item.name}') always must be a boolean`;
    }
    out.push({ name: item.name, tier: item.tier, always: item.always === true });
  }
  return out;
}

/** Each limit of PROBE the planner's selection CHECKS breaks. */
export function probeProblems(probe: CiProbe, checks: ReadonlyArray<PlannedCheck>): string[] {
  const problems: string[] = [];
  const { maxChecks, maxTier } = probe;
  if (maxChecks !== undefined && checks.length > maxChecks) {
    problems.push(
      `ci probe '${probe.name}' selects ${checks.length} checks, over maxChecks ${maxChecks}: ${checks.map((c) => c.name).join(", ")} (§14.2)`,
    );
  }
  for (const name of probe.require) {
    if (!checks.some((check) => check.name === name)) {
      problems.push(`ci probe '${probe.name}' did not select required check '${name}' (§14.2)`);
    }
  }
  for (const check of checks) {
    if (maxTier !== undefined && check.tier > maxTier) {
      problems.push(
        `ci probe '${probe.name}' selects check '${check.name}' at tier ${check.tier}, over maxTier ${maxTier} (§14.2)`,
      );
    }
    if (probe.forbid.some((entry) => forbidsCheck(entry, check.name))) {
      problems.push(`ci probe '${probe.name}' selects forbidden check '${check.name}' (§14.2)`);
    }
  }
  return problems;
}

const sameFiles = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  JSON.stringify(a.toSorted()) === JSON.stringify(b.toSorted());

/** Each declared probe the receipt's `probes[]` does not hold within its limits. */
export function receiptProbeErrors(
  settings: Readonly<Record<string, unknown>>,
  receipt: Readonly<Record<string, unknown>>,
): string[] {
  const declarationErrors: string[] = [];
  if (typeof settings.planner !== "string" || !settings.planner.trim()) {
    declarationErrors.push("ci declaration must set ci.planner (§14.2)");
  }
  const probes = declaredProbes(settings);
  if (probes.length === 0) {
    declarationErrors.push("ci declaration must declare at least one probe in ci.probes (§14.2)");
    return declarationErrors;
  }
  if (!Array.isArray(receipt.probes)) {
    return [
      ...declarationErrors,
      "ci evidence must record probes[] {name, files, checks}: the planner's selection for each declared probe, as `playbook ci-probes --json` prints it (§14.3)",
    ];
  }
  const recorded = new Map<string, Readonly<Record<string, unknown>>>();
  for (const entry of receipt.probes as ReadonlyArray<unknown>) {
    if (isRecord(entry) && typeof entry.name === "string") recorded.set(entry.name, entry);
  }
  const errors: string[] = [...declarationErrors];
  const seen = new Set<string>();
  for (const probe of probes) {
    if (seen.has(probe.name)) {
      errors.push(`ci probe '${probe.name}' is declared more than once (§14.2)`);
      continue;
    }
    seen.add(probe.name);
    const entry = recorded.get(probe.name);
    if (!entry) {
      errors.push(
        `ci probe '${probe.name}' has no planner selection in the receipt: write the output of playbook ci-probes --json into it (§14.3)`,
      );
      continue;
    }
    if (!sameFiles(strings(entry.files), probe.files)) {
      errors.push(
        `ci probe '${probe.name}' was planned for other files than playbook.json declares (§14.3)`,
      );
      continue;
    }
    const checks = plannedChecks(entry);
    if (typeof checks === "string") {
      errors.push(`ci probe '${probe.name}': ${checks} (§14.3)`);
      continue;
    }
    errors.push(...probeProblems(probe, checks));
  }
  return errors;
}
