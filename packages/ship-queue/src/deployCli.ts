// @effect-diagnostics nodeBuiltinImport:off - `ship-queue deploy REPO|DIR`: the repo's declared `ship_deploy` from its base's step scripts, after its `ship_deploy_gate` (or a pass record of that gate).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { parseShipDeclaration, type ShipDeclaration } from "./declaration.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { git, gitOut } from "./gitQueries.ts";
import { defaultPassDeps, runPass } from "./passCli.ts";
import { runPassRun } from "./passRun.ts";
import { PassRefusal } from "./passTypes.ts";
import { discoverRegisteredRepos } from "./repoRequirements.ts";
import { resolveStepArgv } from "./stepRunner.ts";
import { buildToolchainEnv } from "./toolchainEnv.ts";
import type { ShipQueueDeps } from "./types.ts";

export interface DeployRepo {
  readonly primary: string;
  readonly ref: string;
  readonly sha: string;
  readonly decl: ShipDeclaration;
}

/** A registered repo by name, or a checkout; its declaration at origin's default branch. */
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
  return { primary, ref, sha, decl: parseShipDeclaration(conf, playbook, ".tree-guard.conf") };
}

/** One step from the base's tree, with the caller's environment and the queue's step names. */
function runDeployStep(input: {
  readonly repo: DeployRepo;
  readonly root: string;
  readonly stepTree: string;
  readonly cmdline: string;
  readonly io: SubcommandIo;
}): number {
  const resolved = resolveStepArgv(input.stepTree, input.cmdline);
  if (!resolved.ok) {
    input.io.stderr(`ship-queue: ${resolved.error}\n`);
    return 1;
  }
  const { decl } = input.repo;
  // The same state directory a job's steps of this repo get (repos/<owner>/<name>).
  const state = NodePath.join(input.root, "repos", decl.ghRepo || decl.repo);
  NodeFS.mkdirSync(state, { recursive: true });
  const dataRoot = input.io.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "";
  const env = {
    ...buildToolchainEnv({ ...process.env, ...input.io.env }, { dataRoot: dataRoot || undefined }),
    SHIP_QUEUE_JOB: "",
    SHIP_QUEUE_REPO: decl.repo,
    SHIP_QUEUE_PRIMARY: input.repo.primary,
    SHIP_QUEUE_BASE_REF: decl.baseRef || input.repo.ref,
    SHIP_QUEUE_GH_REPO: decl.ghRepo,
    SHIP_QUEUE_BASE_TREE: input.stepTree,
    SHIP_QUEUE_STATE: state,
    SHIP_QUEUE_WORKTREE: "",
    SHIP_QUEUE_BRANCH: "",
  };
  const [command, ...args] = resolved.argv;
  const child = NodeChildProcess.spawnSync(command!, args, {
    cwd: input.repo.primary,
    stdio: "inherit",
    env,
  });
  if (child.error) {
    input.io.stderr(`ship-queue: cannot run ${input.cmdline}: ${child.error.message}\n`);
    return 127;
  }
  return child.status ?? 1;
}

/**
 * The deploy gate first: a recorded pass of the primary's tree skips it, else it runs under the
 * repo's CI turn (and records when the repo declares `ship_pass_record=deploy`). Then the deploy.
 */
export async function runDeploySubcommand(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  if (args.length !== 1) {
    io.stderr("ship-queue: usage: deploy REPO|DIR\n");
    return 1;
  }
  const loaded = await loadDeployRepo(root, args[0]!, deps);
  if (typeof loaded === "string") {
    io.stderr(`ship-queue: ${loaded}\n`);
    return 1;
  }
  const { decl } = loaded;
  if (!decl.deploy.trim()) {
    io.stderr(`ship-queue: ${decl.repo || loaded.primary} declares no ship_deploy\n`);
    return 1;
  }
  const tree = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-steps-"));
  try {
    const stepTree = NodePath.join(tree, "base");
    const extracted = await extractBaseStepTree({
      run: deps.run,
      primary: loaded.primary,
      baseSha: loaded.sha,
      decl,
      destDir: stepTree,
    });
    if (!extracted.ok) {
      io.stderr(`ship-queue: cannot extract the steps of ${loaded.ref}\n`);
      return 1;
    }
    if (decl.deployGate.trim()) {
      // The gate runs as a pass run does (a clean primary with the base, the CI turn, no vendor
      // token), and records only when the repo declares ship_pass_record=deploy.
      const ctx = { root, io, deps, pass: defaultPassDeps(io, deps) };
      let gate: number;
      try {
        gate =
          decl.passStages.includes("deploy") &&
          (await runPass(ctx, ["query", "deploy", loaded.primary])) === 0
            ? 0
            : await runPassRun(ctx, false, "deploy", loaded.primary, "", { gateOnly: true });
      } catch (err) {
        if (!(err instanceof PassRefusal)) throw err;
        io.stderr(`ship-queue: ${err.message}\n`);
        gate = 1;
      }
      if (gate !== 0) {
        io.stderr(`ship-queue: the deploy gate of ${decl.repo} failed; nothing was deployed\n`);
        return 1;
      }
    }
    return runDeployStep({ repo: loaded, root, stepTree, cmdline: decl.deploy.trim(), io });
  } finally {
    NodeFS.rmSync(tree, { recursive: true, force: true });
  }
}
