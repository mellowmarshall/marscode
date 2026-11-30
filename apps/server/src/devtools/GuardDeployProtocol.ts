// @effect-diagnostics nodeBuiltinImport:off - Server-side validation and prod-guard enforcement for interactive deploy approval requests.
import { DEPLOY_APPROVAL_GUARD } from "@t3tools/guard-protocol/deploy-approval";
import {
  parseGuardDeploySpec,
  type GuardDeployRequestSpec,
} from "@t3tools/guard-protocol/deploy-request";
import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { defaultDeps } from "@t3tools/ship-queue/cli";
import {
  evaluateProdGuard,
  hasTestEnvironment,
  listRepoDeployStates,
  readRepoDeployState,
  type RepoDeployState,
} from "@t3tools/ship-queue/deployState";

export function parseDeployRequestMessage(
  op: string,
  guard: string,
  msg: Record<string, unknown>,
):
  | { readonly ok: true; readonly deploy: GuardDeployRequestSpec | undefined }
  | { readonly ok: false; readonly error: string } {
  if (msg.deploy === undefined && guard !== DEPLOY_APPROVAL_GUARD) {
    return { ok: true, deploy: undefined };
  }
  if (op !== "request") {
    return { ok: false, error: "deploy requests require op 'request'" };
  }
  if (guard !== DEPLOY_APPROVAL_GUARD) {
    return { ok: false, error: `deploy requests must use guard '${DEPLOY_APPROVAL_GUARD}'` };
  }
  if (msg.wait === false) {
    return { ok: false, error: "deploy requests must wait for the owner decision" };
  }
  return parseGuardDeploySpec(msg.deploy);
}

function findRepoDeployState(queueRoot: string, repoSlug: string): RepoDeployState | null {
  const direct = readRepoDeployState(queueRoot, repoSlug);
  if (direct) return direct;
  const target = normalizeRepoSlug(repoSlug);
  return listRepoDeployStates(queueRoot).find((s) => normalizeRepoSlug(s.repo) === target) ?? null;
}

/**
 * Recomputes `prodGuard` and current Test/Prod SHAs from the server's authoritative ship-queue
 * state on disk so a caller cannot spoof `prodGuard.allowed = true` to bypass prod-ahead-of-test.
 */
export async function resolveAuthoritativeDeploySpec(
  queueRoot: string,
  spec: GuardDeployRequestSpec,
): Promise<GuardDeployRequestSpec> {
  const state = findRepoDeployState(queueRoot, spec.repo);
  let prodGuard: GuardDeployRequestSpec["prodGuard"];
  if (!spec.targets.prod || !hasTestEnvironment(spec.targets)) {
    prodGuard = { allowed: true };
  } else if (!state) {
    prodGuard = {
      allowed: false,
      reason: "Nothing has been deployed to Test yet. Deploy Test (or Both) before deploying Prod.",
    };
  } else {
    prodGuard = await evaluateProdGuard({
      primary: state.primary,
      targetSha: spec.sha,
      targets: spec.targets,
      testSha: state.testSha,
      run: defaultDeps(queueRoot).run,
    });
  }

  return {
    ...spec,
    ...(state?.testSha ? { testSha: state.testSha } : {}),
    ...(state?.prodSha ? { prodSha: state.prodSha } : {}),
    prodGuard,
  };
}
