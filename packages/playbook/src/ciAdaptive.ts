/**
 * §14.2 adaptive CI, judged from the `ci` receipt of a repository that declares `ci.adaptive`:
 * each check names the inputs that select it or is `always`, a check with inputs ran only for
 * a diff that holds one of them, and the `always` checks together fit the tier 1 ceiling.
 */
import { portableRegexProblem } from "./declarationSchema.ts";
import { changedFiles } from "./git.ts";

export const DEFAULT_MAX_TIER1_MS = 60_000;
const MIN_HOST_IPC_FACTOR = 0.1;
const MAX_HOST_IPC_FACTOR = 10;

/** Host single-thread speed factor from `PLAYBOOK_HOST_IPC_FACTOR` (1.0 = reference; <1 = slower). */
export function parseHostIpcFactor(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly ok: true; readonly factor: number } | { readonly ok: false; readonly error: string } {
  const raw = env.PLAYBOOK_HOST_IPC_FACTOR?.trim();
  if (!raw) return { ok: true, factor: 1 };
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_HOST_IPC_FACTOR || parsed > MAX_HOST_IPC_FACTOR) {
    return {
      ok: false,
      error: `PLAYBOOK_HOST_IPC_FACTOR '${raw}' must be a finite number in [${MIN_HOST_IPC_FACTOR}, ${MAX_HOST_IPC_FACTOR}] (§14.2)`,
    };
  }
  return { ok: true, factor: parsed };
}

/** What to do about a check that is not adaptive, in the order to try it. */
export const ADAPTIVE_FIX =
  "in this order: narrow the check's inputs so it runs only for the diffs that can break it; attach it to the step that already holds its setup; replace the check it supersedes (§14.2)";

/** The failures that ADAPTIVE_FIX answers: a check or a probe selection that is too wide. */
export const ADAPTIVE_FIX_FOR =
  /no changed file matches its inputs|over the tier 1 ceiling|^ci probe '.*' selects /;

/**
 * The paths of the diff the run is judged against: git's BASE...HEAD (a rename gives both
 * paths). The receipt's `changedFiles` is read only when there is no base; a base whose
 * diff cannot be read gives null, never the receipt's own list.
 */
export function ciChangedPaths(
  root: string,
  baseSha: string | null | undefined,
  receipt: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> | null {
  if (baseSha) {
    const files = changedFiles(root, baseSha, "HEAD");
    if (!files) return null;
    return files.flatMap((f) => (f.status === "R" && f.oldPath ? [f.path, f.oldPath] : [f.path]));
  }
  const recorded = receipt.changedFiles;
  if (Array.isArray(recorded) && recorded.every((p): p is string => typeof p === "string")) {
    return recorded;
  }
  return null;
}

/** Paths no repository holds: a pattern that matches one of them matches everything. */
const NO_INPUT_PATHS = [
  "zzq-no-such-input-9f2c/zzq.none",
  ".zzq-no-such-input-9f2c/zzq.none",
  "0zzq-no-such-input-9f2c/zzq.none",
  "Zzq-no-such-input-9f2c/zzq.none",
  "_zzq-no-such-input-9f2c/zzq.none",
];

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
    const regex = new RegExp(pattern);
    if (NO_INPUT_PATHS.some((path) => regex.test(path))) {
      return `inputs pattern '${pattern}' matches paths that no input names: it selects every diff; name the paths, or mark the check always`;
    }
    out.push(regex);
  }
  return out;
}

/** Each way the receipt's CHECKS are not adaptive for the diff CHANGED. */
export function adaptiveCiErrors(
  checks: ReadonlyArray<Readonly<Record<string, unknown>>>,
  settings: Readonly<Record<string, unknown>>,
  changed: ReadonlyArray<string>,
  ipcFactor = 1,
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
      errors.push(
        `ci check '${name}' declares neither inputs nor always: give it inputs, or always: true (§14.2)`,
      );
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
  const normalizedSum = sum * ipcFactor;
  if (normalizedSum > limit) {
    const slowest = always
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, ms]) => `'${name}' ${Math.round(ms)}ms`)
      .join(", ");
    const normNote =
      ipcFactor === 1
        ? ""
        : ` (normalized ${Math.round(normalizedSum)}ms at ipc_factor=${ipcFactor})`;
    errors.push(
      `ci always checks take ${Math.round(sum)}ms${normNote}, over the tier 1 ceiling ${limit}ms (slowest: ${slowest}); no exception lifts this (§14.2)`,
    );
  }
  return errors;
}
