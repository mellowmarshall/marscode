// oxlint-disable effecttsgo/node-builtin-import -- Shared preflight gates and optional `--commit` staging for one-shot `ship-queue submit` and `preflight`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { gitOut, resolveBaseBranch } from "./gitQueries.ts";
import { houseSecretScan, runDeclaredSecretScan } from "./houseSecretScan.ts";
import { houseTrackedJunk } from "./junkGate.ts";
import { runPlaybookPreflightGate } from "./preflightPlaybook.ts";
import type { CheckedSubmission } from "./submit.ts";
import type { ReviewFlags } from "./submitReview.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";

const UNMERGED_CODES = new Set(["UU", "AA", "DD", "AU", "UA", "DU", "UD"]);

export interface SubmitAndPreflightFlags {
  readonly review: ReviewFlags;
  readonly commitMessage?: string | undefined;
  readonly addPaths: ReadonlyArray<string>;
  readonly skipPreflight: boolean;
  readonly noStart: boolean;
}

export type ParsedActionFlags =
  | {
      readonly ok: true;
      readonly flags: SubmitAndPreflightFlags;
      readonly rest: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly reason: string };

export function parseSubmitAndPreflightFlags(
  args: ReadonlyArray<string>,
  options: {
    readonly usage: string;
    readonly verb: "submit" | "preflight";
  },
): ParsedActionFlags {
  let file: string | undefined;
  let thread: string | undefined;
  let commitMessage: string | undefined;
  const addPaths: string[] = [];
  let skipPreflight = false;
  let noStart = false;
  const rest: string[] = [];
  let positionalOnly = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (positionalOnly) {
      rest.push(arg);
      continue;
    }
    if (arg === "--no-start" && options.verb === "submit") {
      noStart = true;
      continue;
    }
    if (arg === "--skip-preflight" && options.verb === "submit") {
      skipPreflight = true;
      continue;
    }
    if (rest.length > 0) {
      const maxPos = options.verb === "submit" ? 4 : 2;
      if (rest.length >= maxPos && arg.startsWith("-")) {
        return { ok: false, reason: `unknown ${options.verb} option: ${arg} (${options.usage})` };
      }
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "--review" || arg === "--review-thread" || arg === "--commit" || arg === "--add") {
      const next = args[i + 1];
      if (!next) return { ok: false, reason: options.usage };
      if (arg === "--review") file = next;
      else if (arg === "--review-thread") thread = next;
      else if (arg === "--commit") {
        if (!next.trim())
          return { ok: false, reason: "--commit requires a non-empty commit message" };
        commitMessage = next;
      } else {
        addPaths.push(next);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--review=")) {
      file = arg.slice("--review=".length);
      if (!file) return { ok: false, reason: "--review requires a non-empty file path" };
      continue;
    }
    if (arg.startsWith("--review-thread=")) {
      thread = arg.slice("--review-thread=".length);
      if (!thread) return { ok: false, reason: "--review-thread requires a non-empty thread ID" };
      continue;
    }
    if (arg.startsWith("--commit=")) {
      commitMessage = arg.slice("--commit=".length);
      if (!commitMessage.trim())
        return { ok: false, reason: "--commit requires a non-empty commit message" };
      continue;
    }
    if (arg.startsWith("--add=")) {
      const addVal = arg.slice("--add=".length);
      if (!addVal) return { ok: false, reason: "--add requires a non-empty file path" };
      addPaths.push(addVal);
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, reason: `unknown ${options.verb} option: ${arg} (${options.usage})` };
    }
    rest.push(arg);
  }

  if (addPaths.length > 0 && commitMessage === undefined) {
    return { ok: false, reason: "--add requires --commit <message>" };
  }

  return {
    ok: true,
    flags: {
      review: { file, thread },
      commitMessage: commitMessage?.trim(),
      addPaths,
      skipPreflight,
      noStart,
    },
    rest,
  };
}

export type StageCommitResult =
  | { readonly ok: true; readonly committed: boolean; readonly sha?: string | undefined }
  | { readonly ok: false; readonly reason: string };

async function readPorcelainEntries(
  run: ProcessRunner,
  worktree: string,
): Promise<{ readonly ok: true; readonly lines: ReadonlyArray<string> } | { readonly ok: false }> {
  const res = await run({
    command: "git",
    args: ["status", "--porcelain", "--untracked-files=all"],
    cwd: worktree,
  });
  if (res.exitCode !== 0) return { ok: false };
  const lines = res.stdout.split("\n").filter((line) => line.length > 0);
  return { ok: true, lines };
}

function formatUntrackedRefusal(lines: ReadonlyArray<string>): string | null {
  const untracked = lines
    .filter((line) => line.startsWith("?? "))
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  if (untracked.length === 0) return null;
  const preview = untracked.slice(0, 5).join(", ");
  const extra = untracked.length > 5 ? ` (+${untracked.length - 5} more)` : "";
  return `untracked files remain in worktree (${preview}${extra}); pass --add <path> to include them or remove/ignore them`;
}

export async function stageAndCommitWorktree(
  run: ProcessRunner,
  worktree: string,
  commitMessage: string,
  addPaths: ReadonlyArray<string>,
  expectedBranch?: string,
): Promise<StageCommitResult> {
  const dotGit = NodePath.join(worktree, ".git");
  let isLinkedWorktree = false;
  try {
    isLinkedWorktree = NodeFS.statSync(dotGit).isFile();
  } catch {
    return { ok: false, reason: `not a git checkout: ${worktree}` };
  }
  if (!isLinkedWorktree) {
    return {
      ok: false,
      reason: `refusing --commit in primary checkout ${worktree}; use a linked worktree`,
    };
  }
  const branch = await gitOut(run, worktree, ["symbolic-ref", "--short", "-q", "HEAD"]);
  if (!branch) {
    return { ok: false, reason: `worktree ${worktree} is on a detached HEAD` };
  }
  if (expectedBranch && branch !== expectedBranch) {
    return {
      ok: false,
      reason: `worktree ${worktree} is on branch ${branch}, not ${expectedBranch}`,
    };
  }
  const baseBranch = await resolveBaseBranch(run, worktree, "origin");
  if (branch === "main" || branch === "master" || branch === baseBranch) {
    return { ok: false, reason: `refusing --commit on base branch ${branch}` };
  }

  const initial = await readPorcelainEntries(run, worktree);
  if (!initial.ok) {
    return { ok: false, reason: `could not inspect git status in ${worktree}` };
  }
  if (initial.lines.length === 0) {
    return { ok: true, committed: false };
  }
  const unmerged = initial.lines.filter((line) => UNMERGED_CODES.has(line.slice(0, 2)));
  if (unmerged.length > 0) {
    return { ok: false, reason: `unresolved merge conflicts remain in ${worktree}` };
  }
  if (addPaths.length === 0) {
    const untrackedWhy = formatUntrackedRefusal(initial.lines);
    if (untrackedWhy) return { ok: false, reason: untrackedWhy };
  } else {
    const addRes = await run({ command: "git", args: ["add", "--", ...addPaths], cwd: worktree });
    if (addRes.exitCode !== 0) {
      const msg = (addRes.stderr || addRes.stdout).trim() || "git add failed";
      return { ok: false, reason: `--add failed: ${msg}` };
    }
    const afterAdd = await readPorcelainEntries(run, worktree);
    if (!afterAdd.ok) {
      return { ok: false, reason: `could not inspect git status in ${worktree}` };
    }
    const untrackedWhy = formatUntrackedRefusal(afterAdd.lines);
    if (untrackedWhy) return { ok: false, reason: untrackedWhy };
  }

  const trackedRes = await run({ command: "git", args: ["add", "-u"], cwd: worktree });
  if (trackedRes.exitCode !== 0) {
    const msg = (trackedRes.stderr || trackedRes.stdout).trim() || "git add -u failed";
    return { ok: false, reason: msg };
  }
  const cachedDiff = await run({
    command: "git",
    args: ["diff", "--cached", "--quiet"],
    cwd: worktree,
  });
  if (cachedDiff.exitCode === 0) {
    return { ok: true, committed: false };
  }
  const commitRes = await run({
    command: "git",
    args: ["commit", "-m", commitMessage],
    cwd: worktree,
  });
  if (commitRes.exitCode !== 0) {
    const msg = (commitRes.stderr || commitRes.stdout).trim() || "git commit failed";
    return { ok: false, reason: `git commit failed: ${msg}` };
  }
  const sha = (await gitOut(run, worktree, ["rev-parse", "HEAD"])) ?? undefined;
  return { ok: true, committed: true, sha };
}

function safeTmpDir(): string {
  const cand = NodeOS.tmpdir();
  try {
    if (NodeFS.statSync(cand).isDirectory()) return cand;
  } catch {
    // Fall back to /tmp when TMPDIR points at a vanished directory.
  }
  return "/tmp";
}

function emit(io: SubcommandIo, text: string): void {
  if (text) io.stdout(`${text.replace(/\n+$/, "")}\n`);
}

async function declaredSecretScan(
  deps: ShipQueueDeps,
  io: SubcommandIo,
  checked: CheckedSubmission,
  decl: ShipDeclaration,
  branch: string,
  tip: string,
  quietOnPass: boolean,
): Promise<boolean> {
  const scratch = NodeFS.mkdtempSync(NodePath.join(safeTmpDir(), "ship-queue-steps-"));
  try {
    const stepTree = NodePath.join(scratch, "base");
    const extracted = await extractBaseStepTree({
      run: deps.run,
      primary: checked.primary,
      baseSha: checked.baseSha,
      decl,
      destDir: stepTree,
    });
    if (!extracted.ok) {
      io.stderr(
        `ship-queue: cannot extract the steps of ${checked.remote}/${checked.baseBranch}\n`,
      );
      return false;
    }
    const scan = await runDeclaredSecretScan({
      run: deps.run,
      mode: "plain",
      ctx: {
        jobId: "preflight",
        repo: decl.repo || checked.repo,
        primary: checked.primary,
        worktree: checked.worktree,
        branch,
        baseRef: decl.baseRef || `${checked.remote}/${checked.baseBranch}`,
        baseSha: checked.baseSha,
        ontoSha: checked.baseSha,
        tipSha: tip,
        ghRepo: decl.ghRepo || checked.repo,
        queueRoot: NodePath.join(scratch, "queue"),
        stepTree,
        dataRoot: io.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
        worktreeRoot: decl.worktreeRoot || undefined,
      },
      cmdline: decl.secretScan.trim(),
      base: checked.baseSha,
      tip,
    });
    if (!scan.ok || !quietOnPass) emit(io, scan.output);
    return scan.ok;
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

export async function runLocalPreflightGates(
  deps: ShipQueueDeps,
  io: SubcommandIo,
  checked: CheckedSubmission,
  branch: string,
  bodyPath: string,
  mode: "preflight" | "submit" = "preflight",
): Promise<{ readonly ok: boolean; readonly exitCode: number }> {
  const { worktree, baseSha, decl, headSha: tip } = checked;
  const quietOnPass = mode === "submit";
  if (!baseSha) {
    io.stderr(`ship-queue: cannot resolve the base of ${worktree}\n`);
    return { ok: false, exitCode: 1 };
  }
  const secret = await houseSecretScan(
    deps.run,
    worktree,
    baseSha,
    tip,
    Boolean(io.env.SHIP_QUEUE_ALLOWLIST_OK),
  );
  if (mode === "submit" && secret.allowlistBlocked) {
    emit(io, "ship-queue: allowlist diff will request owner approval in the queue worker");
  } else {
    if (!secret.ok || !quietOnPass) emit(io, secret.output);
    if (!secret.ok) return { ok: false, exitCode: 1 };
  }
  if (decl?.secretScan.trim()) {
    const ok = await declaredSecretScan(deps, io, checked, decl, branch, tip, quietOnPass);
    if (!ok) return { ok: false, exitCode: 1 };
  }
  const junk = await houseTrackedJunk(deps.run, worktree, baseSha, tip, decl?.junkAllow ?? []);
  if (!junk.ok || !quietOnPass) emit(io, junk.output);
  if (!junk.ok) return { ok: false, exitCode: 1 };
  if (NodeFS.existsSync(NodePath.join(worktree, "playbook.json"))) {
    return runPlaybookPreflightGate({
      deps,
      io,
      checked,
      branch,
      bodyPath,
      mode,
      safeTmpDir,
    });
  }
  return { ok: true, exitCode: 0 };
}
