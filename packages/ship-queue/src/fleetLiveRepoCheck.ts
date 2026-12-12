// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- One registered repo's live fleet check: `playbook check fleet --trigger full` at origin's default branch, in a detached tree of its own.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parseShipDeclaration, type ShipDeclaration } from "./declaration.ts";
import { CI_SECRET_NAMES } from "./dopplerBroker.ts";
import { git, gitOut } from "./gitQueries.ts";
import type { ProcessResult, ProcessRunner } from "./types.ts";

const DECL_FILE = ".tree-guard.conf";
const PLAYBOOK_FILE = "playbook.json";
const GIT_NET_TIMEOUT_MS = 30_000;
/** The check's own limit; a check that runs longer exits 124. */
export const LIVE_CHECK_TIMEOUT_MS = 900_000;
const TREE_NAME = "live-fleet-check";
// The vendor tokens a CI may be given: the check gets only the ones its repo declares.
const SECRET_VARS = new Set([...CI_SECRET_NAMES, "FLY_ACCESS_TOKEN"]);
// What one job's steps are given; never the queue's own, nor a check it starts outside a job.
const JOB_VARS = new Set([
  "SHIP_QUEUE_JOB",
  "SHIP_QUEUE_REPO",
  "SHIP_QUEUE_PRIMARY",
  "SHIP_QUEUE_BASE_REF",
  "SHIP_QUEUE_GH_REPO",
  "SHIP_QUEUE_STATE",
  "SHIP_QUEUE_DATA_ROOT",
  "SHIP_QUEUE_WORKTREE",
  "SHIP_QUEUE_BRANCH",
  "SHIP_QUEUE_REASON_FILE",
  "SHIP_QUEUE_SELF",
  "SHIP_QUEUE_BASE_TREE",
  "SHIP_QUEUE_BASE_SHA",
  "SHIP_QUEUE_ONTO",
  "SHIP_QUEUE_TIP",
  "SHIP_QUEUE_BODYFILE",
  "SHIP_QUEUE_CI",
  "SHIP_QUEUE_REMOTE_CI",
  "SHIP_QUEUE_REMOTE_HOST",
  "SHIP_QUEUE_OVERRIDE_OK",
  "SHIP_QUEUE_ALLOWLIST_OK",
  "SHIP_QUEUE_PR",
  "SHIP_QUEUE_JOBS_BEHIND",
  "SHIP_QUEUE_STAGE_MARK",
]);

export interface LiveRepoCheckContext {
  readonly run: ProcessRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** `<queue root>/live`. */
  readonly liveDir: string;
  /** Appends to the repo's `.out`. */
  readonly emit: (text: string) => void;
  readonly sleepMs?: ((ms: number) => Promise<void>) | undefined;
}

type DeclAtBase =
  | { readonly r: 0; readonly decl: ShipDeclaration; readonly ref: string; readonly sha: string }
  | { readonly r: 1 | 2; readonly why: string };

/** `exempt_repos` from host-guards.conf, lower-cased. */
function exemptRepos(home: string): ReadonlySet<string> {
  for (const conf of [
    NodePath.join(home, ".local", "lib", "host-guards.conf"),
    NodePath.join(home, ".local", "lib", "host-guards", "host-guards.conf"),
  ]) {
    let text: string;
    try {
      text = NodeFS.readFileSync(conf, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n").filter((ln) => ln.startsWith("exempt_repos="));
    const line = lines.length > 0 ? (lines[lines.length - 1] ?? "").slice(13) : "";
    return new Set(
      line
        .toLowerCase()
        .split(/[\s,:]+/)
        .filter(Boolean),
    );
  }
  return new Set();
}

function gitNet(ctx: LiveRepoCheckContext, cwd: string, args: ReadonlyArray<string>) {
  return ctx.run({
    command: "git",
    args: ["-c", "core.hooksPath=/dev/null", ...args],
    cwd,
    env: { GIT_TERMINAL_PROMPT: "0" },
    timeoutMs: GIT_NET_TIMEOUT_MS,
  });
}

const hasCommit = async (ctx: LiveRepoCheckContext, primary: string, sha: string) =>
  (await git(ctx.run, primary, ["cat-file", "-e", `${sha}^{commit}`])).exitCode === 0;

/** Fetches origin until `sha` is here. 0 here; 124 a fetch timed out; 1 not fetched. */
async function fetchFor(ctx: LiveRepoCheckContext, primary: string, sha: string): Promise<number> {
  if (await hasCommit(ctx, primary, sha)) return 0;
  const sleeps = (ctx.env.SHIP_QUEUE_FETCH_RETRY_SLEEPS ?? "1 2 3").split(/\s+/).filter(Boolean);
  const sleep = ctx.sleepMs ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (const s of sleeps) {
    const res = await gitNet(ctx, primary, ["fetch", "-q", "origin"]);
    if (await hasCommit(ctx, primary, sha)) return 0;
    if (res.exitCode === 124) return 124;
    await sleep(Math.max(0, Number(s) || 0) * 1000);
  }
  return 1;
}

/** The repo's declaration at the sha origin's default branch has now. */
async function declAtBase(
  ctx: LiveRepoCheckContext,
  primary: string,
  name: string,
): Promise<DeclAtBase> {
  const exempt = exemptRepos(ctx.env.HOME ?? "");
  if (exempt.has(name.toLowerCase()) || exempt.has(NodePath.basename(primary).toLowerCase())) {
    return { r: 2, why: `${name} is in exempt_repos` };
  }
  if (!isDir(primary)) return { r: 2, why: `its primary checkout ${primary} is gone` };
  const ls = await gitNet(ctx, primary, ["ls-remote", "--symref", "origin", "HEAD"]);
  const branch = /^ref: refs\/heads\/(.*)\tHEAD$/m.exec(ls.stdout)?.[1] ?? "";
  const sha =
    ls.stdout
      .split("\n")
      .map((ln) => ln.split(/\s+/))
      .find((f) => !(f[0] ?? "").startsWith("ref:") && f[1] === "HEAD")?.[0] ?? "";
  if (ls.exitCode !== 0 || !branch || !sha) {
    const how =
      ls.exitCode === 124
        ? `ls-remote timed out after ${GIT_NET_TIMEOUT_MS / 1000}s`
        : "ls-remote failed";
    return { r: 1, why: `cannot ask origin of ${primary} for its default branch (${how})` };
  }
  const fetched = await fetchFor(ctx, primary, sha);
  if (fetched !== 0) {
    const timedOut =
      fetched === 124 ? ` (fetch timed out after ${GIT_NET_TIMEOUT_MS / 1000}s)` : "";
    return { r: 1, why: `cannot fetch origin/${branch} at ${sha.slice(0, 12)}${timedOut}` };
  }
  const ref = `origin/${branch}`;
  const conf = (await gitOut(ctx.run, primary, ["show", `${sha}:${DECL_FILE}`])) ?? "";
  const playbook = (await gitOut(ctx.run, primary, ["show", `${sha}:${PLAYBOOK_FILE}`])) ?? "";
  const decl = parseShipDeclaration(conf, playbook, DECL_FILE);
  if (!decl.repo)
    return { r: 2, why: `${ref} has no ship declaration (${DECL_FILE} with ship_repo)` };
  return { r: 0, decl, ref, sha };
}

function isDir(path: string): boolean {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a playbook.json declares `contracts.fleet`. */
export function declaresFleet(playbookText: string): boolean {
  try {
    const contracts = (JSON.parse(playbookText) as { contracts?: unknown }).contracts;
    if (Array.isArray(contracts)) return contracts.includes("fleet");
    return typeof contracts === "object" && contracts !== null && Object.hasOwn(contracts, "fleet");
  } catch {
    return false;
  }
}

const resolved = (p: string) => {
  try {
    return NodeFS.realpathSync(p);
  } catch {
    return NodePath.resolve(p);
  }
};

/** Removes the check's tree: only a linked worktree of `primary` at that path, never the primary. */
export async function dropLiveTree(
  run: ProcessRunner,
  primary: string,
  tree: string,
): Promise<boolean> {
  if (!NodeFS.existsSync(tree)) {
    await git(run, primary, ["worktree", "prune"]);
    return true;
  }
  const want = resolved(tree);
  if (want === resolved(primary)) return false;
  const listed = (await gitOut(run, primary, ["worktree", "list", "--porcelain"])) ?? "";
  for (const line of listed.split("\n")) {
    if (!line.startsWith("worktree ") || resolved(line.slice(9)) !== want) continue;
    await git(run, primary, ["worktree", "remove", "--force", tree]);
    return !NodeFS.existsSync(tree);
  }
  return false;
}

/** The check's environment: the queue's own, without any token or job variable, plus the declared tokens. */
function checkEnv(
  ctx: LiveRepoCheckContext,
  name: string,
  decl: ShipDeclaration,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(ctx.env)) {
    if (v === undefined || SECRET_VARS.has(k) || JOB_VARS.has(k)) continue;
    if (k.startsWith("DOPPLER_TOKEN_") || k.startsWith("DOPPLER_CONFIGS_")) continue;
    env[k] = v;
  }
  // The Doppler CLI reads a config of this check's own, never the operator's login.
  const dopplerDir = NodePath.join(ctx.liveDir, "doppler", `live-${name}`, "doppler-config");
  NodeFS.mkdirSync(dopplerDir, { recursive: true });
  env.DOPPLER_CONFIG_DIR = dopplerDir;
  const sent: string[] = [];
  for (const secret of decl.ciSecrets) {
    if (secret === "DOPPLER_TOKEN") {
      ctx.emit(
        "  UNPROVEN: ci secret DOPPLER_TOKEN: this queue does not mint Doppler tokens yet, not sent; the check runs without it\n",
      );
      continue;
    }
    const value = ctx.env[secret];
    if (!value || /[\r\n\0]/.test(value)) {
      ctx.emit(
        `  UNPROVEN: ci secret ${secret}: not in this queue's environment, not sent; the check runs without it\n`,
      );
      continue;
    }
    env[secret] = value;
    if (secret === "FLY_API_TOKEN") env.FLY_ACCESS_TOKEN = value;
    sent.push(secret);
  }
  ctx.emit(`  ci secrets sent: ${sent.length > 0 ? sent.join(" ") : "none"}\n`);
  return env;
}

/**
 * Runs one repo's check, writing its lines through `ctx.emit`. Returns the check's exit; 2 with a
 * first `SKIP` line for nothing to check; 3 with an `UNPROVEN` line when it could not look.
 */
export async function runLiveRepoCheck(
  ctx: LiveRepoCheckContext,
  name: string,
  primary: string,
): Promise<number> {
  const base = await declAtBase(ctx, primary, name);
  if (base.r === 2) {
    ctx.emit(`SKIP ${base.why}\n`);
    return 2;
  }
  if (base.r !== 0) {
    ctx.emit(`UNPROVEN live fleet check: ${base.why}\n`);
    return 3;
  }
  const { decl, ref, sha } = base;
  ctx.emit(`REF ${ref} ${sha}\n`);
  const playbook = await gitOut(ctx.run, primary, ["show", `${sha}:${PLAYBOOK_FILE}`]);
  if (playbook === null || !declaresFleet(playbook)) {
    ctx.emit(`SKIP ${ref} declares no fleet contract (playbook.json contracts.fleet)\n`);
    return 2;
  }
  if (!decl.worktreeRoot.startsWith("/")) {
    ctx.emit(
      `UNPROVEN live fleet check: ship_worktree_root '${decl.worktreeRoot}' is no absolute path to make its tree in\n`,
    );
    return 3;
  }
  const tree = NodePath.join(decl.worktreeRoot, TREE_NAME);
  if (!(await dropLiveTree(ctx.run, primary, tree))) {
    ctx.emit(`UNPROVEN live fleet check: ${tree} is in the way and is no worktree of ${primary}\n`);
    return 3;
  }
  let added: ProcessResult | null = null;
  try {
    NodeFS.mkdirSync(decl.worktreeRoot, { recursive: true });
    added = await git(ctx.run, primary, ["worktree", "add", "-q", "--detach", tree, sha]);
  } catch {
    added = null;
  }
  if (added?.exitCode !== 0) {
    ctx.emit(`UNPROVEN live fleet check: cannot make its tree ${tree} at ${sha.slice(0, 12)}\n`);
    return 3;
  }
  let rc: number;
  try {
    const res = await ctx.run({
      command: "sh",
      args: ["-c", "exec playbook check fleet --trigger full 2>&1 </dev/null"],
      cwd: tree,
      env: checkEnv(ctx, name, decl),
      replaceEnv: true,
      timeoutMs: LIVE_CHECK_TIMEOUT_MS,
    });
    ctx.emit(res.stdout + res.stderr);
    rc = res.exitCode;
  } catch (err) {
    ctx.emit(`the check could not start: ${err instanceof Error ? err.message : String(err)}\n`);
    rc = 126;
  }
  if (!(await dropLiveTree(ctx.run, primary, tree))) {
    ctx.emit(`  the tree ${tree} could not be removed\n`);
  }
  return rc;
}
