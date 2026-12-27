// oxlint-disable effecttsgo/node-builtin-import -- Resolves a repo's origin/HEAD ship declaration, target env, and clean detached deploy worktree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  readAndVerifyDeployApprovalFile,
  type DeployApprovalEnv,
} from "@t3tools/guard-protocol/deploy-approval";

import { parseShipDeclaration, type ShipDeclaration } from "./declaration.ts";
import { readShipConfAtCommit } from "./declarationFile.ts";
import {
  declaredDeployTargets,
  normalizeDeployRepoKey,
  readRepoDeployState,
  writeRepoDeployState,
  type DeployEnvTarget,
  type RepoDeployRun,
  type RepoDeployState,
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
  const conf = sha ? await readShipConfAtCommit(deps.run, primary, sha) : null;
  if (!sha || conf === null) return `cannot read the declaration of ${primary} at ${ref}`;
  const playbook = (await gitOut(deps.run, primary, ["show", `${sha}:playbook.json`])) ?? "";
  const decl = parseShipDeclaration(conf.text, playbook, conf.file);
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
    if (targets.socials) return { ok: true, env: "socials" };
    return {
      ok: false,
      error: `${repoLabel} declares no ship_deploy, ship_deploy_test, ship_deploy_prod, or ship_deploy_socials`,
    };
  }
  if (requested === "default") {
    if (targets.default) return { ok: true, env: "default" };
    return { ok: false, error: `${repoLabel} declares no single-target ship_deploy` };
  }
  if (requested === "socials") {
    if (targets.socials) return { ok: true, env: "socials" };
    return { ok: false, error: `${repoLabel} declares no ship_deploy_socials` };
  }
  if (requested === "default_and_socials") {
    if (targets.default && targets.socials) return { ok: true, env: "default_and_socials" };
    return {
      ok: false,
      error: `${repoLabel} must declare both ship_deploy and ship_deploy_socials for --env default_and_socials`,
    };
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
  const canonicalPath = (filePath: string): string => {
    try {
      return NodeFS.realpathSync(filePath);
    } catch {
      return NodePath.resolve(filePath);
    }
  };
  const expectedCommon = await gitOut(run, primary, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (!expectedCommon) {
    return { ok: false, error: `cannot resolve git common dir for primary ${primary}` };
  }
  const wantCommon = canonicalPath(expectedCommon);
  const matchesPrimaryCommon = async (): Promise<boolean> => {
    const actual = await gitOut(run, deployTree, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    return actual !== null && canonicalPath(actual) === wantCommon;
  };
  const resetExisting = async (): Promise<boolean> => {
    if (!NodeFS.existsSync(NodePath.join(deployTree, ".git"))) return false;
    if (!(await matchesPrimaryCommon())) return false;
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
  if (status !== "" || head !== sha || !(await matchesPrimaryCommon())) {
    return { ok: false, error: `deploy worktree at ${deployTree} is not cleanly pinned to ${sha}` };
  }
  return { ok: true };
}

/** Verifies an optional signed deploy approval file against repo, target env, commit SHA, and clock. */
export function verifyDeployApprovalForRun(input: {
  readonly approvalFile?: string | undefined;
  readonly repo: string;
  readonly env: DeployApprovalEnv;
  readonly commitSha: string;
  readonly pubkeyPath?: string | undefined;
  readonly clockNowIso: string;
}): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const filePath = input.approvalFile?.trim();
  if (!filePath) return { ok: true };
  const clockMs = Date.parse(input.clockNowIso);
  const verified = readAndVerifyDeployApprovalFile({
    filePath,
    pubkeyPath: input.pubkeyPath,
    repo: input.repo,
    env: input.env,
    commitSha: input.commitSha,
    ...(Number.isFinite(clockMs) ? { nowMs: clockMs } : {}),
  });
  return verified.ok
    ? { ok: true }
    : { ok: false, error: `invalid deploy approval: ${verified.error}` };
}

export function updateStateAfterStep(input: {
  readonly root: string;
  readonly repo: DeployRepo;
  readonly stepEnv: "default" | "test" | "prod" | "socials";
  readonly now: string;
}): RepoDeployState {
  const existing = readRepoDeployState(input.root, input.repo.repoKey);
  const base: RepoDeployState = existing ?? {
    version: 1,
    repo: input.repo.repoKey,
    primary: input.repo.primary,
  };
  const next: RepoDeployState = {
    ...base,
    primary: input.repo.primary,
    ...(input.stepEnv === "test"
      ? { testSha: input.repo.sha, testDeployedAt: input.now }
      : input.stepEnv === "prod"
        ? { prodSha: input.repo.sha, prodDeployedAt: input.now }
        : input.stepEnv === "socials"
          ? { socialsSha: input.repo.sha, socialsDeployedAt: input.now }
          : { defaultSha: input.repo.sha, defaultDeployedAt: input.now }),
  };
  writeRepoDeployState(input.root, input.repo.repoKey, next);
  return next;
}

export function finalizeDeployState(input: {
  readonly root: string;
  readonly repo: DeployRepo;
  readonly runRecord: RepoDeployRun;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly error?: string | undefined;
  readonly now: string;
}): void {
  const existing = readRepoDeployState(input.root, input.repo.repoKey);
  const base: RepoDeployState = existing ?? {
    version: 1,
    repo: input.repo.repoKey,
    primary: input.repo.primary,
  };
  const finished: RepoDeployRun = {
    ...input.runRecord,
    status: input.ok ? "done" : "failed",
    endedAt: input.now,
    exitCode: input.exitCode,
    ...(input.error ? { error: input.error } : {}),
  };
  let nextPrompt = base.prompt ?? null;
  if (input.ok && nextPrompt && nextPrompt.sha === input.repo.sha) {
    const clearPrompt =
      input.runRecord.env === "default" ||
      input.runRecord.env === "prod" ||
      input.runRecord.env === "both" ||
      input.runRecord.env === "socials" ||
      input.runRecord.env === "default_and_socials" ||
      (input.runRecord.env === "test" &&
        (!input.repo.targets.prod || base.prodSha === input.repo.sha));
    if (clearPrompt) nextPrompt = null;
  }
  writeRepoDeployState(input.root, input.repo.repoKey, {
    ...base,
    primary: input.repo.primary,
    prompt: nextPrompt,
    activeRun: null,
    lastRun: finished,
  });
}
