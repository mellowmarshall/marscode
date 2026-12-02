/**
 * §14.2 adaptive CI, judged from the `ci` receipt of a repository that declares `ci.adaptive`:
 * each check names the inputs that select it or is `always`, a check with inputs ran only for
 * a diff that holds one of them, and the `always` checks together fit the tier 1 ceiling.
 */
import { portableRegexProblem } from "./declarationSchema.ts";
import { changedFiles } from "./git.ts";

export const DEFAULT_MAX_TIER1_MS = 60_000;

/** What to do about a check that is not adaptive, in the order to try it. */
export const ADAPTIVE_FIX =
  "in this order: narrow the check's inputs so it runs only for the diffs that can break it; attach it to the step that already holds its setup; replace the check it supersedes (§14.2)";

/**
 * The paths of the diff the run is judged against: git's BASE...HEAD (a rename gives both
 * paths), else the receipt's `changedFiles`; null when neither is known.
 */
export function ciChangedPaths(
  root: string,
  baseSha: string | null | undefined,
  receipt: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> | null {
  if (baseSha) {
    const files = changedFiles(root, baseSha, "HEAD");
    if (files) return files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
  }
  const recorded = receipt.changedFiles;
  if (Array.isArray(recorded) && recorded.every((p): p is string => typeof p === "string")) {
    return recorded;
  }
  return null;
}

/** The check's inputs as regexes, or why they are not path patterns. */
function compileInputs(inputs: unknown): ReadonlyArray<RegExp> | string {
  if (
    !Array.isArray(inputs) ||
    inputs.length === 0 ||
    !inputs.every((p): p is string => typeof p === "string" && p.length > 0)
  ) {
    return "inputs must be a non-empty array of path patterns";
  }
  const out: RegExp[] = [];
  for (const pattern of inputs) {
    const why = portableRegexProblem(pattern);
    if (why) return `inputs pattern '${pattern}' is not a portable regex: ${why}`;
    out.push(new RegExp(pattern));
  }
  return out;
}

/** Each way the receipt's CHECKS are not adaptive for the diff CHANGED. */
export function adaptiveCiErrors(
  checks: ReadonlyArray<Readonly<Record<string, unknown>>>,
  settings: Readonly<Record<string, unknown>>,
  changed: ReadonlyArray<string>,
): string[] {
  const errors: string[] = [];
  const always: Array<readonly [string, number]> = [];
  for (const item of checks) {
    const name = typeof item.name === "string" ? item.name : "(unnamed)";
    if (item.always !== undefined && item.always !== true) {
      errors.push(`ci check '${name}' always must be true when it is present (§14.2)`);
      continue;
    }
    if (item.always === true) {
      if (item.inputs !== undefined) {
        errors.push(`ci check '${name}' declares both inputs and always: keep one (§14.2)`);
      }
      always.push([name, typeof item.durationMs === "number" ? item.durationMs : 0]);
      continue;
    }
    if (item.inputs === undefined) {
      errors.push(`ci check '${name}' declares neither inputs nor always (§14.2)`);
      continue;
    }
    const patterns = compileInputs(item.inputs);
    if (typeof patterns === "string") {
      errors.push(`ci check '${name}' ${patterns} (§14.2)`);
      continue;
    }
    if (!changed.some((path) => patterns.some((re) => re.test(path)))) {
      errors.push(
        `ci check '${name}' ran, and no changed file matches its inputs (${(item.inputs as ReadonlyArray<string>).join(", ")}) (§14.2)`,
      );
    }
  }
  // A declared ceiling can tighten this limit and never raise it: no approval lifts it.
  const limit = Math.min(
    typeof settings.maxTier1Ms === "number" ? settings.maxTier1Ms : DEFAULT_MAX_TIER1_MS,
    DEFAULT_MAX_TIER1_MS,
  );
  const sum = always.reduce((total, [, ms]) => total + ms, 0);
  if (sum > limit) {
    const slowest = always
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, ms]) => `'${name}' ${Math.round(ms)}ms`)
      .join(", ");
    errors.push(
      `ci always checks take ${Math.round(sum)}ms, over the tier 1 ceiling ${limit}ms (slowest: ${slowest}); no exception lifts this (§14.2)`,
    );
  }
  return errors;
}
