/**
 * The ratchet over the adaptive CI settings (§14.2): setting `ci.adaptive` to false, removing
 * the planner or a probe, or raising a probe's limits loosens; removing a redundant
 * `ci.adaptive: true`, adding a probe, or lowering a limit does not because adaptive CI is
 * always enforced.
 */
import { proofLoosenings } from "./ciProofs.ts";
import { declaredProbes, type CiProbe } from "./ciProbes.ts";

type Settings = Readonly<Record<string, unknown>>;

const byName = (ci: Settings): ReadonlyMap<string, CiProbe> =>
  new Map(declaredProbes(ci).map((probe) => [probe.name, probe]));

/** Whether CI declares adaptive configuration (planner + probes, or explicit `adaptive: true`). */
export function isDeclaredAdaptive(ci: Settings): boolean {
  return (
    ci.adaptive !== false &&
    (ci.adaptive === true ||
      (typeof ci.planner === "string" &&
        ci.planner.trim().length > 0 &&
        declaredProbes(ci).length > 0))
  );
}

export function adaptiveCiProblems(oldCi: Settings, nextCi: Settings): string[] {
  const problems = proofLoosenings(oldCi, nextCi);
  if (nextCi.adaptive === false) {
    problems.push("ci.adaptive turned off (§14.2)");
  }
  if (typeof oldCi.planner === "string" && typeof nextCi.planner !== "string") {
    problems.push("ci.planner removed (§14.2)");
  }
  const next = byName(nextCi);
  for (const [name, before] of byName(oldCi)) {
    const after = next.get(name);
    if (!after) {
      problems.push(`ci.probes removed probe '${name}' (§14.2)`);
      continue;
    }
    const files = (probe: CiProbe) => JSON.stringify(probe.files.toSorted());
    if (files(before) !== files(after)) {
      problems.push(`ci.probes '${name}' files changed: ${files(before)} -> ${files(after)}`);
    }
    for (const cap of ["maxChecks", "maxTier"] as const) {
      const b = before[cap];
      const a = after[cap];
      if (b !== undefined && (a === undefined || a > b)) {
        problems.push(`ci.probes '${name}' ${cap} raised: ${b} -> ${a ?? "None"} (§14.2)`);
      }
    }
    const dropped = before.require.filter((entry) => !after.require.includes(entry));
    if (dropped.length)
      problems.push(`ci.probes '${name}' require removed: ${dropped.join(", ")} (§14.2)`);
    const removed = before.forbid.filter((entry) => !after.forbid.includes(entry));
    if (removed.length > 0) {
      problems.push(`ci.probes '${name}' forbid removed: ${removed.join(", ")} (§14.2)`);
    }
  }
  return problems;
}
