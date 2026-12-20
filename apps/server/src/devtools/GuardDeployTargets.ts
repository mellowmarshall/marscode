import type { DeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import {
  parseFleetShapeTargets,
  resolveFleetShapePathFromPlaybook,
} from "@t3tools/guard-protocol/fleet-shape-targets";
import type { ProcessRunner } from "@t3tools/ship-queue/types";

/**
 * Non-matching sentinel target returned when a repo declares production Fly apps in fleet-shape
 * but zero test/sandbox Fly apps, preventing a `test` deploy grant from wildcard-matching prod.
 */
export const NO_TEST_DEPLOY_TARGET_SENTINEL = "__no_test_fly_apps__";
export const NO_SOCIALS_DEPLOY_TARGET_SENTINEL = "__socials_only_no_fly_apps__";

const SANDBOX_ENVS = new Set(["sandbox", "staging", "stage", "test", "dev", "development"]);
const SANDBOX_NAME_RE = /(?:^|[-_])(sbx|sandbox|staging|stage|test|dev)$/;

export interface DeployEnvTargetMap {
  /** All Fly apps declared for the repo (used by `prod`, `both`, and single-target `default`). */
  readonly all: ReadonlyArray<string>;
  /** Non-production Fly apps only (used by `test` deploys so test/auto-test grants cannot touch prod). */
  readonly test: ReadonlyArray<string>;
}

/**
 * Extracts Fly app targets partitioned into `all` and `test` (non-production) sets.
 * Returns `undefined` when the fleet shape declares zero Fly apps (non-Fly repos keep wildcard repo scope).
 */
export function extractFleetTargetsFromJson(shapeText: string): DeployEnvTargetMap | undefined {
  const { flyApps } = parseFleetShapeTargets(shapeText);
  if (flyApps.length === 0) return undefined;

  const allSet = new Set<string>();
  const testSet = new Set<string>();

  for (const app of flyApps) {
    allSet.add(app.name);
    const env = app.environment ?? "";
    const isExplicitProd = env === "production" || env === "prod";
    const isSandbox = !isExplicitProd && (SANDBOX_ENVS.has(env) || SANDBOX_NAME_RE.test(app.name));
    if (isSandbox) {
      testSet.add(app.name);
    }
  }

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
  if (env === "socials") {
    return [NO_SOCIALS_DEPLOY_TARGET_SENTINEL];
  }
  if (!map || map.all.length === 0) return [];
  if (env === "test") {
    return map.test.length > 0 ? map.test : [NO_TEST_DEPLOY_TARGET_SENTINEL];
  }
  return map.all;
}
