// @effect-diagnostics nodeBuiltinImport:off - Server-side validation and prod-guard enforcement for interactive deploy approval requests.
import {
  AUTO_DEPLOY_APPROVED_VIA,
  DEPLOY_APPROVAL_GUARD,
} from "@t3tools/guard-protocol/deploy-approval";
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
  declaredDeployCommands,
  declaredDeployTargets,
  evaluateProdGuard,
  hasAnyDeployTarget,
  hasTestEnvironment,
  listRepoDeployStates,
  readRepoDeployState,
  type RepoDeployState,
} from "@t3tools/ship-queue/deployState";
import type { ProcessRunner } from "@t3tools/ship-queue/types";

import type { GuardDeployAutoStore } from "./GuardDeployAutoStore.ts";
import {
  resolveDeployFleetTargets,
  selectDeployGrantTargets,
  type DeployEnvTargetMap,
} from "./GuardDeployTargets.ts";
import type { GuardGrantStore } from "./GuardGrantStore.ts";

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
  readonly commands?: GuardDeployCommandsSpec | undefined;
  readonly fleetTargets?: DeployEnvTargetMap | undefined;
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
  const playbookText = pbRes.exitCode === 0 ? pbRes.stdout : "";
  const decl = parseShipDeclaration(confRes.stdout, playbookText, ".tree-guard.conf");
  const targets = declaredDeployTargets(decl);
  if (!hasAnyDeployTarget(targets)) return null;
  const commands = declaredDeployCommands(decl);
  const fleetTargets = await resolveDeployFleetTargets(run, primary, sha, playbookText);
  return {
    targets,
    ...(commands ? { commands } : {}),
    ...(fleetTargets ? { fleetTargets } : {}),
  };
}

export type AuthoritativeDeploySpecResult =
  | {
      readonly ok: true;
      readonly spec: GuardDeployRequestSpec;
      readonly fleetTargets?: DeployEnvTargetMap | undefined;
    }
  | { readonly ok: false; readonly error: string };

/**
 * Recomputes declared deploy targets, commands, fleet target scopes, `prodGuard`, and current
 * Test/Prod SHAs from the server's authoritative primary checkout and ship-queue state on disk so
 * a caller cannot spoof targets, commands, or `prodGuard.allowed = true`. Fails closed when the
 * commit has no declared deploy targets in the authoritative primary checkout.
 */
export async function resolveAuthoritativeDeploySpec(
  queueRoot: string,
  spec: GuardDeployRequestSpec,
  primaryOverride?: string | undefined,
): Promise<AuthoritativeDeploySpecResult> {
  const { commands: _ignoredCallerCommands, ...baseSpec } = spec;
  const state = findRepoDeployState(queueRoot, spec.repo);
  const primary = primaryOverride?.trim() || state?.primary || "";
  const run = defaultDeps(queueRoot).run;
  const declared = await readDeclaredDeployAtCommit(run, primary, spec.sha);
  if (!declared) {
    return {
      ok: false,
      error: `cannot verify declared deploy targets for ${spec.repo} at ${spec.sha.slice(0, 7)} in primary checkout`,
    };
  }
  const { targets, commands, fleetTargets } = declared;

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
    ok: true,
    spec: {
      ...baseSpec,
      targets,
      ...(commands ? { commands } : {}),
      ...(state?.testSha ? { testSha: state.testSha } : {}),
      ...(state?.prodSha ? { prodSha: state.prodSha } : {}),
      prodGuard,
    },
    ...(fleetTargets ? { fleetTargets } : {}),
  };
}

/** Auto-approves declared `default`/`test` deploys when owner auto-deploy is enabled, and mints an environment-scoped deploy grant. */
export function tryAutoApproveDeployRequest(input: {
  readonly deploy: GuardDeployRequestSpec;
  readonly fleetTargets?: DeployEnvTargetMap | undefined;
  readonly effectiveThreadId: string;
  readonly peerPid: number | undefined;
  readonly store: GuardGrantStore;
  readonly deployAuto: GuardDeployAutoStore;
  readonly broadcastGrantsChanged: () => void;
  readonly writeReply: (payload: Record<string, unknown>) => void;
}): boolean {
  const autoEnv = input.deployAuto.resolveAutoTarget(input.deploy);
  if (!autoEnv) return false;
  if (!input.effectiveThreadId) {
    input.writeReply({ ok: false, error: "override requests require a verified thread_id" });
    return true;
  }
  const signed = input.store.signDeployApproval({
    repo: input.deploy.repo,
    env: autoEnv,
    commitSha: input.deploy.sha,
    threadId: input.effectiveThreadId,
    approvedVia: AUTO_DEPLOY_APPROVED_VIA,
  });
  if (!signed.ok) {
    input.writeReply({ ok: false, error: signed.error });
    return true;
  }
  const p = signed.envelope.payload;
  const reason = `Auto-deploy enabled for ${input.deploy.repo} (${autoEnv})`;
  const targets = selectDeployGrantTargets(input.fleetTargets, autoEnv);
  input.store.tasks.registerDeployGrant({
    repo: input.deploy.repo,
    env: autoEnv,
    targets,
    approvedVia: AUTO_DEPLOY_APPROVED_VIA,
    reason,
    ownerWorkerPid: input.peerPid,
    nowIso: p.approvedAt,
  });
  input.broadcastGrantsChanged();
  input.store.recordEvent({
    ts: p.approvedAt,
    eventType: "approved",
    grantId: p.approvalId,
    threadId: input.effectiveThreadId,
    guard: DEPLOY_APPROVAL_GUARD,
    scope: "once",
    argvSha256: "",
    command: [
      "ship-queue",
      "deploy",
      input.deploy.repo,
      "--env",
      autoEnv,
      "--sha",
      input.deploy.sha,
    ],
    summary: `${input.deploy.repo} auto-deploy ${autoEnv} ${input.deploy.sha.slice(0, 7)}`,
    reason,
  });
  input.writeReply({
    ok: true,
    grant_id: p.approvalId,
    scope: "once",
    env: autoEnv,
    approval: signed.envelope,
    auto: true,
    reason,
    approved_by: "human",
    approved_via: AUTO_DEPLOY_APPROVED_VIA,
    thread_id: input.effectiveThreadId,
  });
  return true;
}
