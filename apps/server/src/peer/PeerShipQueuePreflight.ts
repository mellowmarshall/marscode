// oxlint-disable effecttsgo/node-builtin-import -- Detached preflight gate execution for PeerLink-forwarded ship-queue submits before superseding challenged jobs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { CliIo } from "@t3tools/ship-queue/cli";
import { parseShipDeclaration } from "@t3tools/ship-queue/declaration";
import {
  git,
  gitOut,
  isAncestor,
  remoteUrl,
  resolveRepoSlug,
  revParse,
} from "@t3tools/ship-queue/gitQueries";
import {
  isEnded,
  listJobIds,
  readJob,
  readRegistration,
  repoKey,
} from "@t3tools/ship-queue/jobStore";
import { junkAllowProblem } from "@t3tools/ship-queue/junkGate";
import { runLocalPreflightGates } from "@t3tools/ship-queue/preflightChecks";
import { discoverRegisteredRepos } from "@t3tools/ship-queue/repoRequirements";
import type { CheckedSubmission } from "@t3tools/ship-queue/submit";
import type { JobRecord, ShipQueueDeps } from "@t3tools/ship-queue/types";

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const RESERVED_BRANCHES = new Set(["main", "master", "HEAD"]);

export async function resolveRegisteredPrimaryForSlug(
  root: string,
  deps: ShipQueueDeps,
  repoSlug: string,
): Promise<string | null> {
  const target = repoSlug.toLowerCase();
  const direct = readRegistration(root, target);
  if (direct?.primary && NodeFS.existsSync(direct.primary)) {
    const slug = await resolveRepoSlug(deps.run, direct.primary, "origin");
    if (slug?.toLowerCase() === target) return direct.primary;
  }
  const wantedKey = repoKey(target).toLowerCase();
  for (const reg of discoverRegisteredRepos(root)) {
    if (reg.repo.toLowerCase() === wantedKey || reg.repo.toLowerCase() === target) {
      const slug = await resolveRepoSlug(deps.run, reg.primary, "origin");
      if (slug?.toLowerCase() === target) return reg.primary;
    }
  }
  for (const reg of discoverRegisteredRepos(root)) {
    const slug = await resolveRepoSlug(deps.run, reg.primary, "origin");
    if (slug?.toLowerCase() === target) return reg.primary;
  }
  return null;
}

export async function validateGitBranchName(
  deps: ShipQueueDeps,
  cwd: string,
  branch: string,
): Promise<boolean> {
  if (
    !branch ||
    branch.length > 200 ||
    branch.startsWith("-") ||
    branch.includes("..") ||
    CTRL_CHAR_RE.test(branch) ||
    RESERVED_BRANCHES.has(branch)
  ) {
    return false;
  }
  return (await git(deps.run, cwd, ["check-ref-format", "--branch", branch])).exitCode === 0;
}

export interface PreflightFailure {
  readonly httpStatus: number;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function runDetachedChecks(input: {
  readonly root: string;
  readonly deps: ShipQueueDeps;
  readonly primary: string;
  readonly repo: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly body: string;
  readonly preflightWt: string;
  readonly bundlesDir: string;
  readonly nonce: string;
  readonly challenged: ReadonlyArray<JobRecord>;
  readonly skipPreflight: boolean;
}): Promise<
  | { readonly ok: true; readonly stdout: string; readonly stderr: string }
  | { readonly ok: false; readonly result: PreflightFailure }
> {
  const {
    root,
    deps,
    primary,
    repo,
    branch,
    baseBranch,
    headSha,
    body,
    preflightWt,
    bundlesDir,
    nonce,
    challenged,
    skipPreflight,
  } = input;
  const fail = (stderr: string): { readonly ok: false; readonly result: PreflightFailure } => ({
    ok: false,
    result: { httpStatus: 200, exitCode: 1, stdout: "", stderr },
  });

  const url = await remoteUrl(deps.run, primary, "origin");
  if (!url) {
    return fail(`ship-queue: refused: cannot read remote 'origin' of ${primary}\n`);
  }
  const reg = readRegistration(root, repo);
  if (reg && reg.primary !== primary) {
    return fail(`ship-queue: refused: ${repo} is registered to ${reg.primary}, not ${primary}\n`);
  }
  if (reg && reg.remoteUrl !== url) {
    return fail(
      `ship-queue: refused: ${repo} is registered to remote ${reg.remoteUrl}, not ${url}\n`,
    );
  }

  const baseSha = await revParse(deps.run, preflightWt, `origin/${baseBranch}`);
  const baseRef = baseSha ?? baseBranch;
  const conf = baseSha
    ? await gitOut(deps.run, preflightWt, ["show", `${baseSha}:.tree-guard.conf`])
    : null;
  const playbook =
    baseSha && conf !== null
      ? ((await gitOut(deps.run, preflightWt, ["show", `${baseSha}:playbook.json`])) ?? "")
      : "";
  const decl = conf !== null ? parseShipDeclaration(conf, playbook, ".tree-guard.conf") : null;
  const declWhy = decl ? junkAllowProblem(decl, `origin/${baseBranch}`) : null;
  if (declWhy) return fail(`ship-queue: refused: ${declWhy}\n`);

  for (const other of listJobIds(root, { open: true })
    .map((id) => readJob(root, id))
    .filter((job): job is JobRecord => job !== null && !isEnded(job))) {
    if (other.repo !== repo || other.branch === branch || !other.head_sha) continue;
    if (await isAncestor(deps.run, preflightWt, other.head_sha, baseRef)) continue;
    if (await isAncestor(deps.run, preflightWt, other.head_sha, headSha)) {
      return fail(
        `ship-queue: refused: ${branch} carries the unmerged commits of ${other.branch}: stacked branches do not ship; ship that one first\n`,
      );
    }
  }

  if (skipPreflight) return { ok: true, stdout: "", stderr: "" };
  const checked: CheckedSubmission = {
    repo,
    primary,
    worktree: preflightWt,
    remote: "origin",
    remoteUrl: url,
    baseBranch,
    baseSha: baseSha ?? "",
    headSha,
    decl,
    challenged,
  };

  let stdout = "";
  let stderr = "";
  const captureIo: CliIo = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env: process.env,
    cwd: preflightWt,
  };
  const bodyTmp = NodePath.join(bundlesDir, `${nonce}-body.md`);
  try {
    NodeFS.writeFileSync(bodyTmp, body, { mode: 0o600 });
    const gates = await runLocalPreflightGates(deps, captureIo, checked, branch, bodyTmp, "submit");
    if (!gates.ok) {
      return {
        ok: false,
        result: { httpStatus: 200, exitCode: gates.exitCode || 1, stdout, stderr },
      };
    }
  } finally {
    NodeFS.rmSync(bodyTmp, { force: true });
  }
  return { ok: true, stdout, stderr };
}
