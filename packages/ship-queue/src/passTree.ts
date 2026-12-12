// oxlint-disable effecttsgo/node-builtin-import -- The pass-record key: a file tree less the excluded paths, the base's step scripts, and a clean checkout.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { declaredStepPaths, type ShipDeclaration } from "./declaration.ts";
import type { PassStageName } from "./passTypes.ts";
import type { ProcessResult, ProcessRunner } from "./types.ts";

/** The variables that point git at another repository than the one named. */
const GIT_REPO_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
];

/** A network git call (ls-remote, fetch) ends after this; it then exits 124. */
export const PASS_NET_TIMEOUT_MS = 30_000;

export interface PassGit {
  readonly run: ProcessRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** git in DIR, blind to any repository the caller's environment points at (sq_git). */
export function passGit(
  g: PassGit,
  dir: string,
  args: ReadonlyArray<string>,
  options: {
    readonly extraEnv?: Readonly<Record<string, string>> | undefined;
    readonly stdin?: string | undefined;
    readonly timeoutMs?: number | undefined;
  } = {},
): Promise<ProcessResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(g.env)) {
    if (v !== undefined && !GIT_REPO_VARS.includes(k)) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  Object.assign(env, options.extraEnv ?? {});
  return g.run({
    command: "git",
    args: ["-C", dir, ...args],
    cwd: NodeOS.tmpdir(),
    env,
    replaceEnv: true,
    stdin: options.stdin,
    timeoutMs: options.timeoutMs,
  });
}

export async function passGitOut(
  g: PassGit,
  dir: string,
  args: ReadonlyArray<string>,
): Promise<string | null> {
  const res = await passGit(g, dir, args);
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

/** STAGE's declared step, as the declaration writes it (pass_stage_cmd). */
export function passStageCommand(decl: ShipDeclaration, stage: PassStageName): string {
  if (stage === "ci") return decl.ci;
  if (stage === "merge") return decl.mergeGate;
  return decl.deployGate;
}

/**
 * The stages whose record lets STAGE be skipped: its own, and for a deploy gate that is the merge
 * gate's step the merge's too. One way: a deploy-gate run never stands for a merge gate.
 */
export function passReadStages(
  decl: ShipDeclaration,
  stage: PassStageName,
): ReadonlyArray<PassStageName> {
  return stage === "deploy" && decl.passDeployAs === "merge" ? ["deploy", "merge"] : [stage];
}

/**
 * The key: REV's file tree less the excluded paths, built in an index of its own; the checkout
 * and its index are not touched. `null` when git cannot read it.
 */
export async function passTreeKey(
  g: PassGit,
  wt: string,
  rev: string,
  excludes: ReadonlyArray<string>,
): Promise<string | null> {
  if (excludes.length === 0) {
    const res = await passGit(g, wt, ["rev-parse", "-q", "--verify", `${rev}^{tree}`]);
    return res.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : null;
  }
  const idx = NodePath.join(
    NodeOS.tmpdir(),
    `ship-queue-pass-index.${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
  const withIdx = { extraEnv: { GIT_INDEX_FILE: idx } };
  try {
    if ((await passGit(g, wt, ["read-tree", rev], withIdx)).exitCode !== 0) return null;
    const spec = excludes.map((p) => `:(top,literal)${p}`);
    const listed = await passGit(g, wt, ["ls-files", "-z", "--", ...spec], withIdx);
    if (listed.exitCode !== 0) return null;
    const removed = await passGit(g, wt, ["update-index", "-z", "--force-remove", "--stdin"], {
      ...withIdx,
      stdin: listed.stdout,
    });
    if (removed.exitCode !== 0) return null;
    const tree = await passGit(g, wt, ["write-tree"], withIdx);
    return tree.exitCode === 0 && tree.stdout.trim() ? tree.stdout.trim() : null;
  } finally {
    NodeFS.rmSync(idx, { force: true });
    NodeFS.rmSync(`${idx}.lock`, { force: true });
  }
}

/** No uncommitted file outside the excluded paths; ignored files are not work. */
export async function passClean(
  g: PassGit,
  wt: string,
  excludes: ReadonlyArray<string>,
): Promise<boolean> {
  const spec = [":(top)", ...excludes.map((p) => `:(top,exclude,literal)${p}`)];
  const res = await passGit(g, wt, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    ...spec,
  ]);
  return res.exitCode === 0 && res.stdout.trim() === "";
}

/** The agent stamp the submit adds (who ships, not what ships) and blank lines. */
const CONTEXT_DROP_RE = /^(Co-authored-by|Agent (Session|Window|Unit|Thread)):|^[ \t\n\v\f\r]*$/;

/**
 * What the step reads besides the tree, as one id: the step scripts and, for ci only, the base
 * commit (`PLAYBOOK_BASE`) and body (`BODYFILE`). `null` when the step scripts cannot be read.
 */
export async function passContext(
  g: PassGit,
  input: {
    readonly primary: string;
    readonly stepsSha: string;
    readonly baseSha?: string | undefined;
    readonly decl: ShipDeclaration;
    readonly stage: PassStageName;
    readonly bodyFile?: string | undefined;
  },
): Promise<string | null> {
  const paths = declaredStepPaths(input.decl);
  const ls = await passGit(g, input.primary, ["ls-tree", "-r", input.stepsSha, "--", ...paths]);
  const listing = ls.stdout.replace(/\n+$/, "");
  if (ls.exitCode !== 0 || !listing) return null;
  let text = `${listing}\n`;
  if (input.stage === "ci" && input.baseSha) text += `--- base\n${input.baseSha}\n`;
  text += "--- body\n";
  const body = input.stage === "ci" ? (input.bodyFile ?? "") : "";
  if (body) {
    try {
      text += NodeFS.readFileSync(body, "utf8");
    } catch {
      // An unreadable body matches no record.
      text += `--- unreadable ${NodeCrypto.randomBytes(8).toString("hex")}\n`;
    }
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const kept = lines.filter((line) => !CONTEXT_DROP_RE.test(line));
  const filtered = kept.length > 0 ? `${kept.join("\n")}\n` : "";
  const hashed = await passGit(g, input.primary, ["hash-object", "--stdin"], { stdin: filtered });
  return hashed.exitCode === 0 && hashed.stdout.trim() ? hashed.stdout.trim() : null;
}
