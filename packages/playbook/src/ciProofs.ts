import type { ContractChange } from "@t3tools/surface";
import { isRecord } from "./strictJson.ts";

type RecordData = Readonly<Record<string, unknown>>;
type Proof = {
  readonly mode: "observe" | "required";
  readonly inputs: readonly string[];
  readonly suites: readonly string[];
  readonly requires: readonly string[];
};

export function capabilityObservations(changes: readonly ContractChange[]): string[] {
  const groups = new Map<string, string[]>();
  for (const { contract, item, action } of changes) {
    if (action === "REMOVE") continue;
    let review: string | undefined;
    if (contract === "fleet") {
      if (item.startsWith("roles.")) review = "recovery, overlap and bounded work";
      if (item.startsWith("stores.")) review = "durability, freshness and growth";
    }
    if (contract === "surface") {
      if (/^(POST|PUT|PATCH|DELETE) /.test(item))
        review = "replay, recovery and transaction integrity";
      if (item.startsWith("GET ")) review = "query count and payload bounds";
    }
    if (!review) continue;
    const items = groups.get(review) ?? [];
    items.push(item);
    groups.set(review, items);
  }
  return Array.from(groups, ([review, items]) => {
    const more = items.length > 3 ? " and " + (items.length - 3) + " more" : "";
    return (
      "ci.proofs observation: review " + review + " for " + items.slice(0, 3).join(", ") + more
    );
  });
}

function declarations(ci: RecordData): ReadonlyMap<string, Proof> {
  return new Map(Object.entries(isRecord(ci.proofs) ? ci.proofs : {}) as [string, Proof][]);
}

function matchesProofInputs(inputs: readonly string[], file: string): boolean {
  return inputs.some(
    (input) =>
      typeof input === "string" && (input.endsWith("/") ? file.startsWith(input) : file === input),
  );
}

export function proofTriggeredSuites(
  ci: RecordData,
  changed: readonly string[],
): ReadonlySet<string> {
  const suites = new Set<string>();
  for (const rule of declarations(ci).values()) {
    if (!Array.isArray(rule.inputs) || !Array.isArray(rule.suites)) continue;
    if (!changed.some((file) => matchesProofInputs(rule.inputs, file))) continue;
    for (const suite of rule.suites) {
      if (typeof suite === "string") suites.add(suite);
    }
  }
  return suites;
}

export function proofLoosenings(base: RecordData, head: RecordData): string[] {
  const next = declarations(head);
  const problems: string[] = [];
  for (const [name, before] of declarations(base)) {
    if (before.mode !== "required") continue;
    const after = next.get(name);
    if (!after || after.mode !== "required") {
      problems.push("ci.proofs." + name + " removed or no longer required");
      continue;
    }
    for (const field of ["inputs", "requires"] as const) {
      if (
        before[field].some(
          (value) =>
            !after[field].some(
              (item) =>
                item === value ||
                (field === "inputs" && item.endsWith("/") && value.startsWith(item)),
            ),
        )
      ) {
        problems.push("ci.proofs." + name + " removed " + field);
      }
    }
    if (after.suites.some((suite) => !before.suites.includes(suite))) {
      problems.push("ci.proofs." + name + " accepts additional suites");
    }
  }
  return problems;
}

function proofResult(
  rule: Proof,
  selected: readonly string[],
  checks: readonly RecordData[],
): { gap: string | null; suite: string | null } {
  const suites = rule.suites.filter((name) => selected.includes(name));
  if (!suites.length)
    return { gap: "planner did not select " + rule.suites.join(" or "), suite: null };
  const results = checks.filter(
    (check) => typeof check.name === "string" && suites.includes(check.name),
  );
  const passed = results.filter((check) => check.status === "pass");
  if (!passed.length) return { gap: "no successful check for " + suites.join(" or "), suite: null };
  const gaps = [];
  for (const check of passed) {
    const proofs =
      Array.isArray(check.proofs) && check.proofs.every((id) => typeof id === "string")
        ? check.proofs
        : [];
    const missing = rule.requires.filter((id) => !proofs.includes(id));
    if (!missing.length) return { gap: null, suite: String(check.name) };
    gaps.push(String(check.name) + " has no execution evidence for " + missing.join(", "));
  }
  return { gap: gaps.join(" or "), suite: null };
}

export interface ProofObservation {
  readonly name: string;
  readonly mode: Proof["mode"];
  readonly trigger: string | null;
  readonly status: "unknown" | "gap" | "covered" | "not-applicable";
  readonly suite: string | null;
  readonly requires: readonly string[];
  readonly reason: string | null;
}

export function evaluateProofs(
  ci: RecordData,
  paths: readonly string[] | null,
  selected: unknown,
  checks: readonly RecordData[],
) {
  const observations: ProofObservation[] = [];
  const reports: string[] = [];
  const missing: string[] = [];
  const suites = Array.isArray(selected)
    ? selected.filter((v): v is string => typeof v === "string")
    : [];
  for (const [name, rule] of declarations(ci)) {
    const path = paths?.find((file) => matchesProofInputs(rule.inputs, file));
    const { gap, suite } = !paths
      ? { gap: "cannot resolve changed files", suite: null }
      : path
        ? proofResult(rule, suites, checks)
        : { gap: null, suite: null };
    observations.push({
      name,
      mode: rule.mode,
      trigger: path ?? null,
      status: !paths ? "unknown" : !path ? "not-applicable" : gap ? "gap" : "covered",
      suite,
      requires: rule.requires,
      reason: gap,
    });
    if (paths && !path) continue;
    const label = "ci.proofs." + name + " (" + (path ?? "unknown diff") + ")";
    if (gap && rule.mode === "required") missing.push(label + " " + gap);
    else
      reports.push(
        label + (gap ? " observation: " + gap : " observed " + rule.requires.join(", ")),
      );
  }
  return { reports, missing, observations };
}
