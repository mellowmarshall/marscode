// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue init --doctor`: checks a repo and this host before the repo ships through the queue.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { contractSettings, loadDeclaration } from "@t3tools/playbook/declaration";
import { detectAiWork } from "@t3tools/playbook/rsiDetect";
import { evaluateRsiManifest } from "@t3tools/playbook/rsiEvaluate";
import { loadRsiManifest, RSI_MANIFEST } from "@t3tools/playbook/rsiSchema";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { git, gitOut } from "./gitQueries.ts";
import { gitNet, originDefault } from "./originHead.ts";
import { defaultWorktreeRoot, detectCiEntry } from "./repoInitDetect.ts";
import { SHIP_STEPS, TREE_GUARD } from "./repoInitTemplates.ts";
import type { ProcessRunner } from "./types.ts";

const REQUIRED_KEYS = [
  "ship_repo",
  "ship_gh_repo",
  "base_ref",
  "ship_ci",
  "ship_body_check",
  "ship_merge",
];

export interface DoctorInput {
  readonly target: string;
  readonly baseRef: string;
  readonly worktreeRoot: string;
  readonly ciEntry: string;
}

class Tally {
  ok = 0;
  fail = 0;
  warn = 0;
  private readonly io: SubcommandIo;
  constructor(io: SubcommandIo) {
    this.io = io;
  }
  pass(text: string) {
    this.ok++;
    this.io.stdout(`  [OK]   ${text}\n`);
  }
  failed(text: string) {
    this.fail++;
    this.io.stdout(`  [FAIL] ${text}\n`);
  }
  warned(text: string) {
    this.warn++;
    this.io.stdout(`  [WARN] ${text}\n`);
  }
  info(text: string) {
    this.io.stdout(`  [INFO] ${text}\n`);
  }
  summary(): number {
    this.io.stdout(
      `doctor summary: ${this.ok} passed, ${this.fail} failed, ${this.warn} warning(s)\n`,
    );
    return this.fail === 0 ? 0 : 1;
  }
}

/** The value of the last `KEY=` line of a declaration text; "" when absent. */
function confValue(conf: string | null, key: string): string {
  if (conf === null) return "";
  const lines = conf.split("\n").filter((l) => l.startsWith(`${key}=`));
  return lines.length > 0 ? (lines[0] ?? "").slice(key.length + 1) : "";
}

function isWritableDir(p: string): boolean {
  try {
    if (!NodeFS.statSync(p).isDirectory()) return false;
    NodeFS.accessSync(p, NodeFS.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isExecutable(p: string): boolean {
  try {
    NodeFS.accessSync(p, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function validJson(p: string): boolean {
  try {
    JSON.parse(NodeFS.readFileSync(p, "utf8"));
    return true;
  } catch {
    return false;
  }
}

async function bashSyntaxOk(run: ProcessRunner, file: string): Promise<boolean> {
  const res = await run({ command: "bash", args: ["-n", file], cwd: NodePath.dirname(file) });
  return res.exitCode === 0;
}

async function commandPath(run: ProcessRunner, cwd: string, name: string): Promise<string | null> {
  const res = await run({
    command: "bash",
    args: ["-c", 'command -v -- "$1"', "_", name],
    cwd,
  });
  const out = res.stdout.trim();
  return res.exitCode === 0 && out ? out : null;
}

async function checkHooks(run: ProcessRunner, wt: string, t: Tally): Promise<void> {
  let hooksOk = true;
  // Read as the repo sets it: the queue's own git calls override core.hooksPath.
  const hpRes = await run({ command: "git", args: ["config", "--get", "core.hooksPath"], cwd: wt });
  const hp = hpRes.exitCode === 0 ? hpRes.stdout.trim() : "";
  if (hp) {
    if (hp.startsWith("/") && !hp.startsWith(`${wt}/`)) {
      t.failed(`core.hooksPath (${hp}) points outside repository (refused by host guards)`);
      hooksOk = false;
    } else if (!NodeFS.existsSync(NodePath.join(wt, hp)) && !NodeFS.existsSync(hp)) {
      t.failed(`core.hooksPath (${hp}) points to non-existent directory`);
      hooksOk = false;
    }
  }
  let hookFile = "";
  if (hp && NodeFS.existsSync(NodePath.join(wt, hp, "pre-push"))) {
    hookFile = NodePath.join(wt, hp, "pre-push");
  } else if (NodeFS.existsSync(NodePath.join(wt, ".git", "hooks", "pre-push"))) {
    hookFile = NodePath.join(wt, ".git", "hooks", "pre-push");
  }
  if (hookFile) {
    if (!isExecutable(hookFile)) {
      t.warned(`pre-push hook exists but is not executable: ${hookFile}`);
    } else if (!(await bashSyntaxOk(run, hookFile))) {
      t.failed(`pre-push hook syntax check failed: ${hookFile}`);
      hooksOk = false;
    }
  }
  if (hooksOk) t.pass("git hooks compatible with ship queue");
}

async function checkCiEntry(
  run: ProcessRunner,
  wt: string,
  ciCmd: string,
  t: Tally,
): Promise<void> {
  if (!ciCmd) {
    t.warned("no test entrypoint detected (configure with --ci-entry)");
    return;
  }
  t.pass(`test entrypoint detected: ${ciCmd}`);
  const bin = ciCmd.split(" ")[0] ?? "";
  let scriptPath = "";
  if (bin.startsWith(SHIP_STEPS)) scriptPath = NodePath.join(wt, SHIP_STEPS);
  else if (bin.startsWith("./") || bin.endsWith(".sh")) {
    scriptPath = NodePath.join(wt, bin.replace(/^\.\//, ""));
  }
  if (scriptPath && NodeFS.existsSync(scriptPath) && NodeFS.statSync(scriptPath).isFile()) {
    if (!isExecutable(scriptPath)) t.failed(`test script is not executable: ${scriptPath}`);
    else if (!(await bashSyntaxOk(run, scriptPath))) {
      t.failed(`test script syntax check failed: ${scriptPath}`);
    } else t.pass(`test script syntax check passed (${scriptPath})`);
  }
  if (!bin.startsWith("./") && !bin.startsWith("/") && !bin.endsWith(".sh")) {
    if (await commandPath(run, wt, bin)) t.pass(`test runner available (${bin})`);
    else t.failed(`test runner '${bin}' not found on PATH`);
  }
}

function checkJsonFiles(wt: string, t: Tally): void {
  const pkg = NodePath.join(wt, "package.json");
  if (NodeFS.existsSync(pkg)) {
    if (validJson(pkg)) t.pass("package.json syntax valid");
    else t.failed("package.json is invalid JSON");
  }
  const pb = NodePath.join(wt, "playbook.json");
  if (NodeFS.existsSync(pb)) {
    if (validJson(pb)) t.pass("playbook declaration syntax valid (playbook.json)");
    else t.failed("playbook.json is invalid JSON");
  }
  let count = 0;
  let bad = 0;
  for (const rel of ["config/baselines", "config/playbook"]) {
    let names: string[] = [];
    try {
      names = NodeFS.readdirSync(NodePath.join(wt, rel)).toSorted();
    } catch {
      continue;
    }
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const file = NodePath.join(wt, rel, name);
      if (!NodeFS.statSync(file).isFile()) continue;
      count++;
      if (!validJson(file)) {
        t.failed(`invalid baseline JSON: ${rel}/${name}`);
        bad++;
      }
    }
  }
  if (count > 0 && bad === 0) t.pass(`${count} baseline file(s) verified`);
}

/** Prints one `[OK]/[FAIL]/[WARN]/[INFO]` line per check and a summary; 0 when nothing failed. */
export async function runInitDoctor(
  run: ProcessRunner,
  io: SubcommandIo,
  input: DoctorInput,
): Promise<number> {
  const t = new Tally(io);
  io.stdout(`ship-queue doctor: ${input.target}\n`);
  const wt = NodeFS.existsSync(input.target)
    ? await gitOut(run, input.target, ["rev-parse", "--show-toplevel"])
    : null;
  if (!wt) {
    t.failed(`not a git repository (${input.target})`);
    return t.summary();
  }
  t.pass(`git repository (${wt})`);

  if (!(await commandPath(run, wt, "gh"))) t.failed("gh CLI not found on PATH");
  else if ((await run({ command: "gh", args: ["auth", "status"], cwd: wt })).exitCode !== 0) {
    t.failed("gh auth status failed: run 'gh auth login'");
  } else {
    const user = await run({ command: "gh", args: ["api", "user", "-q", ".login"], cwd: wt });
    const login = user.exitCode === 0 ? user.stdout.trim() : "";
    t.pass(`GitHub authentication active (${login || "authenticated"})`);
  }

  let originOk = false;
  const originUrl = (await gitOut(run, wt, ["config", "--get", "remote.origin.url"])) ?? "";
  if (!originUrl) t.failed("remote 'origin' is not configured");
  else if (!originUrl.includes("github.com")) {
    t.failed(`remote 'origin' (${originUrl}) is not a GitHub repository`);
  } else {
    t.pass(`origin configured (${originUrl})`);
    const def = await originDefault(run, wt);
    if (def) {
      t.pass(`origin reachable (default branch: ${def.branch})`);
      originOk = true;
    } else t.failed("origin is not reachable (ls-remote failed)");
  }

  const confPath = NodePath.join(wt, TREE_GUARD);
  const conf = NodeFS.existsSync(confPath) ? NodeFS.readFileSync(confPath, "utf8") : null;
  const base = input.baseRef || confValue(conf, "base_ref") || "origin/main";
  const baseBranch = base.includes("/") ? base.slice(base.indexOf("/") + 1) : base;
  if ((await git(run, wt, ["rev-parse", "--verify", base])).exitCode === 0) {
    t.pass(`base ref '${base}' exists locally`);
  } else if (
    originOk &&
    (await gitNet(run, wt, ["ls-remote", "--exit-code", "origin", `refs/heads/${baseBranch}`]))
      .exitCode === 0
  ) {
    t.pass(`base ref '${base}' exists on origin`);
  } else t.warned(`base ref '${base}' not found locally or on origin`);

  const wtRoot =
    input.worktreeRoot ||
    confValue(conf, "ship_worktree_root") ||
    defaultWorktreeRoot(NodePath.basename(wt), io.env);
  if (isWritableDir(wtRoot)) t.pass(`worktree root exists and is writable (${wtRoot})`);
  else if (isWritableDir(NodePath.dirname(wtRoot))) {
    t.pass(`worktree root parent is writable (${wtRoot} can be created)`);
  } else t.failed(`worktree root does not exist and parent is not writable (${wtRoot})`);

  await checkHooks(run, wt, t);
  const ciCmd = input.ciEntry || confValue(conf, "ship_ci") || detectCiEntry(wt);
  await checkCiEntry(run, wt, ciCmd, t);
  checkJsonFiles(wt, t);

  const playbook = await commandPath(run, wt, "playbook");
  if (playbook) t.pass(`playbook CLI available (${playbook})`);
  else t.info("playbook CLI not found on PATH (playbook checks will run if installed later)");

  if (conf !== null) {
    const missing = REQUIRED_KEYS.filter(
      (k) => !conf.split("\n").some((l) => l.startsWith(`${k}=`)),
    );
    for (const k of missing) t.failed(`${TREE_GUARD} missing required key: ${k}`);
    if (missing.length === 0) t.pass(`${TREE_GUARD} declaration valid`);
  } else t.info(`${TREE_GUARD} not found (run 'ship-queue init' to scaffold)`);

  const steps = NodePath.join(wt, SHIP_STEPS);
  if (NodeFS.existsSync(steps)) {
    if (isExecutable(steps) && (await bashSyntaxOk(run, steps))) {
      t.pass(`${SHIP_STEPS} executable and syntax valid`);
    } else t.failed(`${SHIP_STEPS} not executable or syntax invalid`);
  }

  const aiWork = detectAiWork(wt);
  if (aiWork.hasAiWork) {
    const decl = loadDeclaration(wt);
    const rsiSettings = contractSettings(decl.data, "rsi");
    const manifestRel =
      typeof rsiSettings.file === "string" && rsiSettings.file.trim()
        ? rsiSettings.file.trim()
        : RSI_MANIFEST;
    const loadedRsi = loadRsiManifest(wt, manifestRel);
    if (loadedRsi.data === null || loadedRsi.errors.length > 0) {
      t.failed(
        `AI/ML/RSI work detected (${aiWork.signals.length} signal(s)) without valid ${manifestRel}: run 'playbook rsi-init' (§17)`,
      );
    } else {
      const rsiEval = evaluateRsiManifest(wt, loadedRsi.data);
      if (rsiEval.errors.length > 0) {
        t.failed(
          `RSI contract has ${rsiEval.errors.length} violation(s): ${rsiEval.errors[0]!.message} (run 'playbook rsi-check')`,
        );
      } else {
        t.pass(`RSI contract valid (Tier ${rsiEval.tier}, ${rsiEval.moduleCount} module(s))`);
      }
    }
  }
  return t.summary();
}
