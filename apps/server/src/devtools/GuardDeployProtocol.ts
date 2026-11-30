// @effect-diagnostics nodeBuiltinImport:off - Server-side validation and prod-guard enforcement for interactive deploy approval requests.
import { DEPLOY_APPROVAL_GUARD } from "@t3tools/guard-protocol/deploy-approval";
import {
  parseGuardDeploySpec,
  type GuardDeployCommandsSpec,
  type GuardDeployRequestSpec,
  type GuardDeployTargetsSpec,
} from "@t3tools/guard-protocol/deploy-request";
import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { defaultDeps } from "@t3tools/ship-queue/cli";
import { parseShipDeclaration } from "@t3tools/ship-queue/declaration";
import {
  declaredDeployTargets,
  evaluateProdGuard,
  hasAnyDeployTarget,
  hasTestEnvironment,
  listRepoDeployStates,
  readRepoDeployState,
  type RepoDeployState,
} from "@t3tools/ship-queue/deployState";
import type { ProcessRunner } from "@t3tools/ship-queue/types";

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
  if (typeof msg.job_id !== "string" || !msg.job_id.trim()) {
    return { ok: false, error: "deploy requests require a verified ship-queue job_id" };
  }
  return parseGuardDeploySpec(msg.deploy);
}

function findRepoDeployState(queueRoot: string, repoSlug: string): RepoDeployState | null {
  const direct = readRepoDeployState(queueRoot, repoSlug);
  if (direct) return direct;
  const target = normalizeRepoSlug(repoSlug);
  return listRepoDeployStates(queueRoot).find((s) => normalizeRepoSlug(s.repo) === target) ?? null;
}

async function readDeclaredDeployAtCommit(
  run: ProcessRunner,
  primary: string,
  sha: string,
): Promise<{
  readonly targets: GuardDeployTargetsSpec;
  readonly commands: GuardDeployCommandsSpec;
} | null> {
  if (!primary) return null;
  const confRes = await run({
    command: "git",
    args: ["show", `${sha}:.tree-guard.conf`],
    cwd: primary,
  });
  if (confRes.exitCode !== 0 || !confRes.stdout.trim()) return null;
  const pbRes = await run({
    command: "git",
    args: ["show", `${sha}:playbook.json`],
    cwd: primary,
  });
  const decl = parseShipDeclaration(
    confRes.stdout,
    pbRes.exitCode === 0 ? pbRes.stdout : "",
    ".tree-guard.conf",
  );
  const targets = declaredDeployTargets(decl);
  if (!hasAnyDeployTarget(targets)) return null;
  const cmdDefault = targets.default ? decl.deploy.trim() : "";
  const cmdTest = decl.deployTest.trim() || (targets.postMergeTest ? decl.postMerge.trim() : "");
  const cmdProd = decl.deployProd.trim();
  return {
    targets,
    commands: {
      ...(cmdDefault ? { default: cmdDefault } : {}),
      ...(cmdTest ? { test: cmdTest } : {}),
      ...(cmdProd ? { prod: cmdProd } : {}),
    },
  };
}

/**
 * Recomputes declared deploy targets, commands, `prodGuard`, and current Test/Prod SHAs from the
 * server's authoritative primary checkout and ship-queue state on disk so a caller cannot spoof
 * targets, commands, or `prodGuard.allowed = true` to bypass prod-ahead-of-test.
 */
export async function resolveAuthoritativeDeploySpec(
  queueRoot: string,
  spec: GuardDeployRequestSpec,
  primaryOverride?: string | undefined,
): Promise<GuardDeployRequestSpec> {
  const state = findRepoDeployState(queueRoot, spec.repo);
  const primary = primaryOverride?.trim() || state?.primary || "";
  const run = defaultDeps(queueRoot).run;
  const declared = await readDeclaredDeployAtCommit(run, primary, spec.sha);
  const targets = declared?.targets ?? spec.targets;
  const commands = declared?.commands ?? spec.commands;

  let prodGuard: GuardDeployRequestSpec["prodGuard"];
  if (!targets.prod || !hasTestEnvironment(targets)) {
    prodGuard = { allowed: true };
  } else if (!state) {
    prodGuard = {
      allowed: false,
      reason: "Nothing has been deployed to Test yet. Deploy Test (or Both) before deploying Prod.",
    };
  } else {
    prodGuard = await evaluateProdGuard({
      primary: primary || state.primary,
      targetSha: spec.sha,
      targets,
      testSha: state.testSha,
      run,
    });
  }

  return {
    ...spec,
    targets,
    ...(commands ? { commands } : {}),
    ...(state?.testSha ? { testSha: state.testSha } : {}),
    ...(state?.prodSha ? { prodSha: state.prodSha } : {}),
    prodGuard,
  };
}
