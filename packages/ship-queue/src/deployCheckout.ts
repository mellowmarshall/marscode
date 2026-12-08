// @effect-diagnostics nodeBuiltinImport:off - Resolves a repo's origin/HEAD ship declaration, target env, and clean detached deploy worktree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  readAndVerifyDeployApprovalFile,
  type DeployApprovalEnv,
} from "@t3tools/guard-protocol/deploy-approval";

import { parseShipDeclaration, type ShipDeclaration } from "./declaration.ts";
import {
  declaredDeployTargets,
  normalizeDeployRepoKey,
  type DeployEnvTarget,
  type RepoDeployTargets,
} from "./deployState.ts";
import { git, gitOut } from "./gitQueries.ts";
import { discoverRegisteredRepos } from "./repoRequirements.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";

export interface DeployRepo {
  readonly primary: string;
  readonly ref: string;
  readonly sha: string;
  readonly decl: ShipDeclaration;
  readonly repoKey: string;
  readonly targets: RepoDeployTargets;
}

/** Resolves a registered repo name or checkout path and reads its declaration at origin's default branch. */
export async function loadDeployRepo(
  root: string,
  where: string,
  deps: ShipQueueDeps,
): Promise<DeployRepo | string> {
  let dir = where;
  if (!NodeFS.existsSync(where) || !NodeFS.statSync(where).isDirectory()) {
    const found = discoverRegisteredRepos(root).find(
      (r) =>
        r.repo === where ||
        r.repo.split("/").at(-1) === where ||
        NodePath.basename(r.primary) === where,
    );
    if (!found) return `unknown repo ${where}: pass a checkout of it`;
    dir = found.primary;
  }
  const top = await gitOut(deps.run, dir, ["rev-parse", "--show-toplevel"]);
  if (!top) return `${dir} is not a git checkout`;
  const common = await gitOut(deps.run, top, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const primary = common ? NodePath.dirname(common) : top;
  const fetched = await git(deps.run, primary, ["fetch", "-q", "origin"]);
  if (fetched.exitCode !== 0) {
    return `cannot fetch origin for ${primary}: ${fetched.stderr.trim() || `exit ${fetched.exitCode}`}`;
  }
  const ref =
    (await gitOut(deps.run, primary, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])) ??
    "refs/remotes/origin/main";
  const sha = await gitOut(deps.run, primary, ["rev-parse", "-q", "--verify", `${ref}^{commit}`]);
  const conf = sha ? await gitOut(deps.run, primary, ["show", `${sha}:.tree-guard.conf`]) : null;
  if (!sha || conf === null) return `cannot read the declaration of ${primary} at ${ref}`;
  const playbook = (await gitOut(deps.run, primary, ["show", `${sha}:playbook.json`])) ?? "";
  const decl = parseShipDeclaration(conf, playbook, ".tree-guard.conf");
  const repoKey = normalizeDeployRepoKey(decl) || NodePath.basename(primary);
  return { primary, ref, sha, decl, repoKey, targets: declaredDeployTargets(decl) };
}

/** Resolves which target env to run when `--env` is omitted, or validates an explicit choice. */
export function resolveDeployTargetEnv(
  targets: RepoDeployTargets,
  requested: DeployEnvTarget | undefined,
  repoLabel: string,
):
  | { readonly ok: true; readonly env: DeployEnvTarget }
  | { readonly ok: false; readonly error: string } {
  if (!requested) {
    if (targets.default) return { ok: true, env: "default" };
    if (targets.test && !targets.prod) return { ok: true, env: "test" };
    if (targets.prod && !targets.test) return { ok: true, env: "prod" };
    if (targets.test && targets.prod) {
      return {
        ok: false,
        error: `${repoLabel} declares both ship_deploy_test and ship_deploy_prod: pass --env test|prod|both`,
      };
    }
    return {
      ok: false,
      error: `${repoLabel} declares no ship_deploy, ship_deploy_test, or ship_deploy_prod`,
    };
  }
  if (requested === "default") {
    if (targets.default) return { ok: true, env: "default" };
    return { ok: false, error: `${repoLabel} declares no single-target ship_deploy` };
  }
  if (requested === "test") {
    if (targets.test || targets.postMergeTest) return { ok: true, env: "test" };
    return { ok: false, error: `${repoLabel} declares no ship_deploy_test` };
  }
  if (requested === "prod") {
    if (targets.prod) return { ok: true, env: "prod" };
    return { ok: false, error: `${repoLabel} declares no ship_deploy_prod` };
  }
  if ((targets.test || targets.postMergeTest) && targets.prod) return { ok: true, env: "both" };
  return {
    ok: false,
    error: `${repoLabel} must declare both ship_deploy_test and ship_deploy_prod for --env both`,
  };
}

/** Prepares a clean detached worktree at `sha` under `<stateDir>/deploy-tree` so guards verify clean merged bytes. */
export async function prepareCleanDeployWorktree(input: {
  readonly run: ProcessRunner;
  readonly primary: string;
  readonly sha: string;
  readonly deployTree: string;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const { run, primary, sha, deployTree } = input;
  const resetExisting = async (): Promise<boolean> => {
    if (!NodeFS.existsSync(NodePath.join(deployTree, ".git"))) return false;
    const checkout = await git(run, deployTree, ["checkout", "--detach", "--force", sha]);
    if (checkout.exitCode !== 0) return false;
    const clean = await git(run, deployTree, ["clean", "-fdx", "-e", "node_modules"]);
    if (clean.exitCode !== 0) return false;
    const status = await gitOut(run, deployTree, ["status", "--porcelain"]);
    const head = await gitOut(run, deployTree, ["rev-parse", "HEAD"]);
    return status === "" && head === sha;
  };
  if (await resetExisting()) return { ok: true };

  NodeFS.rmSync(deployTree, { recursive: true, force: true });
  await git(run, primary, ["worktree", "prune"]);
  NodeFS.mkdirSync(NodePath.dirname(deployTree), { recursive: true });
  const add = await git(run, primary, ["worktree", "add", "--detach", "--force", deployTree, sha]);
  if (add.exitCode !== 0) {
    return {
      ok: false,
      error: `cannot prepare clean deploy worktree: ${add.stderr.trim() || `exit ${add.exitCode}`}`,
    };
  }
  const status = await gitOut(run, deployTree, ["status", "--porcelain"]);
  const head = await gitOut(run, deployTree, ["rev-parse", "HEAD"]);
  if (status !== "" || head !== sha) {
    return { ok: false, error: `deploy worktree at ${deployTree} is not cleanly pinned to ${sha}` };
  }
  return { ok: true };
}

/** Verifies an explicit signed deploy approval file against repo, target env, and commit SHA. */
export function verifyDeployApprovalInput(input: {
  readonly approvalFile: string;
  readonly repo: string;
  readonly env: DeployApprovalEnv;
  readonly commitSha: string;
  readonly pubkeyPath?: string | undefined;
  readonly nowMs?: number | undefined;
}): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const verified = readAndVerifyDeployApprovalFile({
    filePath: input.approvalFile,
    pubkeyPath: input.pubkeyPath,
    repo: input.repo,
    env: input.env,
    commitSha: input.commitSha,
    ...(input.nowMs !== undefined && Number.isFinite(input.nowMs) ? { nowMs: input.nowMs } : {}),
  });
  return verified.ok
    ? { ok: true }
    : { ok: false, error: `invalid deploy approval: ${verified.error}` };
}
