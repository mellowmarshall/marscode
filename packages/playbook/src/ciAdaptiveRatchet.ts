/**
 * The ratchet over the adaptive CI settings (§14.2): turning `ci.adaptive` off, removing the
 * planner or a probe, or raising a probe's limits loosens; turning it on, adding a probe or
 * lowering a limit does not.
 */
import { isEquivalentPlainForbidMigration } from "./ciPathInputs.ts";
import { proofLoosenings } from "./ciProofs.ts";
import { declaredProbes, type CiProbe } from "./ciProbes.ts";

type Settings = Readonly<Record<string, unknown>>;

const byName = (ci: Settings): ReadonlyMap<string, CiProbe> =>
  new Map(declaredProbes(ci).map((probe) => [probe.name, probe]));

export function adaptiveCiProblems(oldCi: Settings, nextCi: Settings): string[] {
  const problems = proofLoosenings(oldCi, nextCi);
  if (oldCi.adaptive === true && nextCi.adaptive !== true) {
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
    const removed = before.forbid.filter(
      (entry) => !isEquivalentPlainForbidMigration(entry, after.forbid),
    );
    if (removed.length > 0) {
      problems.push(`ci.probes '${name}' forbid removed: ${removed.join(", ")} (§14.2)`);
    }
  }
  return problems;
}
