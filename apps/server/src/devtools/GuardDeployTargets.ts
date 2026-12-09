// @effect-diagnostics nodeBuiltinImport:off - Derives environment-scoped Fly deploy grant targets from a repo's committed fleet-shape.json.
import type { DeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import type { ProcessRunner } from "@t3tools/ship-queue/types";

/**
 * Non-matching sentinel target returned when a repo declares production Fly apps in fleet-shape
 * but zero test/sandbox Fly apps, preventing a `test` deploy grant from wildcard-matching prod.
 */
export const NO_TEST_DEPLOY_TARGET_SENTINEL = "__no_test_fly_apps__";

const SANDBOX_ENVS = new Set(["sandbox", "staging", "stage", "test", "dev", "development"]);
const SANDBOX_NAME_RE = /(?:^|[-_])(sbx|sandbox|staging|stage|test|dev)$/;

export interface DeployEnvTargetMap {
  /** All Fly apps declared for the repo (used by `prod`, `both`, and single-target `default`). */
  readonly all: ReadonlyArray<string>;
  /** Non-production Fly apps only (used by `test` deploys so test/auto-test grants cannot touch prod). */
  readonly test: ReadonlyArray<string>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isSafeRepoRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || /[\0\r\n]/.test(rel)) return false;
  const parts = rel.replaceAll("\\", "/").split("/");
  return parts.every((part) => part !== ".." && part !== ".");
}

function resolveFleetShapePathFromPlaybook(playbookText: string): string {
  if (!playbookText.trim()) return "fleet-shape.json";
  try {
    const parsed = asRecord(JSON.parse(playbookText));
    const contractsFleet = asRecord(asRecord(parsed.contracts).fleet).file;
    if (typeof contractsFleet === "string" && isSafeRepoRelativePath(contractsFleet.trim())) {
      return contractsFleet.trim();
    }
    const intentFleet = asRecord(asRecord(parsed.intent).contracts).fleet;
    if (typeof intentFleet === "string" && isSafeRepoRelativePath(intentFleet.trim())) {
      return intentFleet.trim();
    }
  } catch {
    // Fall back to default fleet-shape.json when playbook.json cannot be parsed.
  }
  return "fleet-shape.json";
}

/**
 * Extracts Fly app targets partitioned into `all` and `test` (non-production) sets.
 * Returns `undefined` when the fleet shape declares zero Fly apps (non-Fly repos keep wildcard repo scope).
 */
export function extractFleetTargetsFromJson(shapeText: string): DeployEnvTargetMap | undefined {
  if (!shapeText.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(shapeText);
  } catch {
    return undefined;
  }
  const apps = asRecord(asRecord(parsed).apps);
  const allSet = new Set<string>();
  const testSet = new Set<string>();

  for (const [appKey, rawApp] of Object.entries(apps)) {
    const rec = asRecord(rawApp);
    const flyBlock = asRecord(rec.fly);
    const provider = typeof rec.provider === "string" ? rec.provider.trim().toLowerCase() : "";
    const flyName =
      typeof flyBlock.app === "string" && flyBlock.app.trim()
        ? flyBlock.app.trim().toLowerCase()
        : provider === "fly" && appKey.trim()
          ? appKey.trim().toLowerCase()
          : "";
    if (!flyName) continue;

    allSet.add(flyName);
    const env = typeof rec.environment === "string" ? rec.environment.trim().toLowerCase() : "";
    const isExplicitProd = env === "production" || env === "prod";
    const isSandbox = !isExplicitProd && (SANDBOX_ENVS.has(env) || SANDBOX_NAME_RE.test(flyName));
    if (isSandbox) {
      testSet.add(flyName);
    }
  }

  if (allSet.size === 0) return undefined;
  return {
    all: Array.from(allSet).toSorted(),
    test: Array.from(testSet).toSorted(),
  };
}

export async function resolveDeployFleetTargets(
  run: ProcessRunner,
  primary: string,
  sha: string,
  playbookText: string,
): Promise<DeployEnvTargetMap | undefined> {
  if (!primary || !sha) return undefined;
  const shapeFile = resolveFleetShapePathFromPlaybook(playbookText);
  const res = await run({
    command: "git",
    args: ["show", `${sha}:${shapeFile}`],
    cwd: primary,
  });
  if (res.exitCode !== 0 || !res.stdout.trim()) return undefined;
  return extractFleetTargetsFromJson(res.stdout);
}

/**
 * Selects the `targets` allowlist to attach to a broker deploy grant for `env`.
 * Returns `[]` only when the repo declares no Fly apps in fleet-shape.json.
 * Returns a non-matching sentinel when `env === "test"` for a repo with only production Fly apps.
 */
export function selectDeployGrantTargets(
  map: DeployEnvTargetMap | undefined,
  env: DeployApprovalEnv,
): ReadonlyArray<string> {
  if (!map || map.all.length === 0) return [];
  if (env === "test") {
    return map.test.length > 0 ? map.test : [NO_TEST_DEPLOY_TARGET_SENTINEL];
  }
  return map.all;
}
