// oxlint-disable effecttsgo/node-builtin-import -- Detached preflight gate execution and bounded scans for PeerLink-forwarded ship-queue submits.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { CliIo } from "@t3tools/ship-queue/cli";
import { parseShipDeclaration } from "@t3tools/ship-queue/declaration";
import { readShipConfAtCommit } from "@t3tools/ship-queue/declarationFile";
import {
  git,
  gitOut,
  isAncestor,
  remoteUrl,
  resolveRepoSlug,
  revParse,
  worktreeChanges,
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
import type { RegisteredRepoCheckout } from "@t3tools/ship-queue/repoRequirements";
import type { CheckedSubmission } from "@t3tools/ship-queue/submit";
import type { JobRecord, ShipQueueDeps } from "@t3tools/ship-queue/types";

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const RESERVED_BRANCHES = new Set(["main", "master", "HEAD"]);
export const MAX_REPO_SCAN = 64;
const MAX_OPEN_JOB_SCAN = 256;
const MAX_SWEEP_ENTRIES = 32;
const MAX_SWEEP_SCAN = 128;

export function cleanText(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  return raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function isSafeRepoSlug(slug: string): boolean {
  if (!SAFE_REPO_SLUG_RE.test(slug)) return false;
  const [owner, name] = slug.split("/");
  return Boolean(
    owner &&
    name &&
    owner !== "." &&
    owner !== ".." &&
    name !== "." &&
    name !== ".." &&
    !owner.includes("..") &&
    !name.includes("..") &&
    !owner.startsWith("-") &&
    !name.startsWith("-"),
  );
}

export function decodeStrictBase64(raw: string): Buffer | null {
  if (!raw || raw.length % 4 !== 0 || !BASE64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, "base64");
  return buf.byteLength > 0 ? buf : null;
}

export function canonicalPath(filePath: string): string {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return NodePath.resolve(filePath);
  }
}

export function isStrictlyInside(candidate: string, rootDir: string): boolean {
  const rel = NodePath.relative(canonicalPath(rootDir), canonicalPath(candidate));
  return Boolean(rel) && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
}

export function parseWorktreeBranches(porcelain: string): ReadonlyArray<{
  readonly worktree: string;
  readonly branchRef: string;
}> {
  const out: Array<{ worktree: string; branchRef: string }> = [];
  let worktree = "";
  let branchRef = "";
  const flush = () => {
    if (worktree && branchRef) out.push({ worktree, branchRef });
    worktree = "";
    branchRef = "";
  };
  for (const rawLine of porcelain.split(/\r?\n/)) {
    if (!rawLine.trim()) {
      flush();
      continue;
    }
    if (rawLine.startsWith("worktree ")) worktree = rawLine.slice("worktree ".length).trim();
    else if (rawLine.startsWith("branch ")) branchRef = rawLine.slice("branch ".length).trim();
  }
  flush();
  return out;
}

/** Reads at most `maxEntries` subdirectories from `<root>/repos` without scanning the full tree. */
export function listRegisteredReposBounded(
  root: string,
  maxEntries = MAX_REPO_SCAN,
): ReadonlyArray<RegisteredRepoCheckout> {
  const reposDir = NodePath.join(root, "repos");
  let dir: NodeFS.Dir;
  try {
    dir = NodeFS.opendirSync(reposDir);
  } catch {
    return [];
  }
  const byPrimary = new Map<string, RegisteredRepoCheckout>();
  let scanned = 0;
  try {
    while (scanned < maxEntries) {
      const entry = dir.readSync();
      if (!entry) break;
      scanned += 1;
      if (!entry.isDirectory()) continue;
      const dirPath = NodePath.join(reposDir, entry.name);
      let primary = "";
      try {
        const parsed = JSON.parse(
          NodeFS.readFileSync(NodePath.join(dirPath, "registration.json"), "utf8"),
        ) as Record<string, unknown>;
        if (typeof parsed.primary === "string") primary = parsed.primary.trim();
      } catch {
        // Fall through to legacy primary file.
      }
      if (!primary) {
        try {
          primary = NodeFS.readFileSync(NodePath.join(dirPath, "primary"), "utf8").trim();
        } catch {
          primary = "";
        }
      }
      if (!primary || !NodePath.isAbsolute(primary)) continue;
      try {
        if (!NodeFS.statSync(primary).isDirectory()) continue;
      } catch {
        continue;
      }
      const resolved = NodePath.resolve(primary);
      if (!byPrimary.has(resolved)) {
        byPrimary.set(resolved, { repo: entry.name, primary: resolved });
      }
    }
  } finally {
    try {
      dir.closeSync();
    } catch {
      // Already closed.
    }
  }
  return [...byPrimary.values()].toSorted((a, b) => a.repo.localeCompare(b.repo));
}

export function findOpenJobsForBranchBounded(
  root: string,
  repo: string,
  branch: string,
):
  | { readonly ok: true; readonly jobs: JobRecord[] }
  | { readonly ok: false; readonly reason: string } {
  const openIds = listJobIds(root, { open: true });
  if (openIds.length > MAX_OPEN_JOB_SCAN) {
    return {
      ok: false,
      reason: `too many open jobs (${openIds.length} > ${MAX_OPEN_JOB_SCAN}) to safely check branch ${branch}`,
    };
  }
  const slugLower = repo.toLowerCase();
  const jobs = openIds
    .map((id) => readJob(root, id))
    .filter(
      (job): job is JobRecord =>
        job !== null &&
        !isEnded(job) &&
        job.repo.toLowerCase() === slugLower &&
        job.branch === branch,
    );
  return { ok: true, jobs };
}

export async function sweepStaleRemoteWorktrees(
  root: string,
  deps: ShipQueueDeps,
  primary: string,
  worktreesDir: string,
  inFlightWorktrees: ReadonlySet<string>,
): Promise<void> {
  const openIds = listJobIds(root, { open: true });
  if (openIds.length > MAX_OPEN_JOB_SCAN) return;
  let dir: NodeFS.Dir;
  try {
    dir = NodeFS.opendirSync(worktreesDir);
  } catch {
    return;
  }
  const activeWorktrees = new Set(
    openIds
      .map((id) => readJob(root, id))
      .filter((job): job is JobRecord => job !== null && !isEnded(job))
      .map((job) => canonicalPath(job.worktree)),
  );
  let scanned = 0;
  let removed = 0;
  try {
    while (scanned < MAX_SWEEP_SCAN && removed < MAX_SWEEP_ENTRIES) {
      const entry = dir.readSync();
      if (!entry) break;
      scanned += 1;
      if (!entry.isDirectory() || entry.name.startsWith("preflight-")) continue;
      const candidate = NodePath.join(worktreesDir, entry.name);
      const canon = canonicalPath(candidate);
      if (activeWorktrees.has(canon) || inFlightWorktrees.has(canon)) continue;
      // Preserve dirty or unreadable worktrees regardless of status.showUntrackedFiles (LEFT_DIRTY).
      const changes = await worktreeChanges(deps.run, candidate).catch(() => ["unreadable"]);
      if (changes.length > 0) continue;
      await git(deps.run, primary, ["worktree", "remove", "--force", candidate]).catch(() => {});
      NodeFS.rmSync(candidate, { recursive: true, force: true });
      removed += 1;
    }
  } finally {
    try {
      dir.closeSync();
    } catch {
      // Already closed.
    }
  }
  if (removed > 0) {
    await git(deps.run, primary, ["worktree", "prune"]).catch(() => {});
  }
}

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
  const registered = listRegisteredReposBounded(root, MAX_REPO_SCAN);
  const prioritized = [
    ...registered.filter(
      (reg) => reg.repo.toLowerCase() === wantedKey || reg.repo.toLowerCase() === target,
    ),
    ...registered.filter(
      (reg) => reg.repo.toLowerCase() !== wantedKey && reg.repo.toLowerCase() !== target,
    ),
  ];
  for (const reg of prioritized) {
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
  const confRead = baseSha ? await readShipConfAtCommit(deps.run, preflightWt, baseSha) : null;
  const playbook =
    baseSha && confRead !== null
      ? ((await gitOut(deps.run, preflightWt, ["show", `${baseSha}:playbook.json`])) ?? "")
      : "";
  const decl =
    confRead !== null ? parseShipDeclaration(confRead.text, playbook, confRead.file) : null;
  const declWhy = decl ? junkAllowProblem(decl, `origin/${baseBranch}`) : null;
  if (declWhy) return fail(`ship-queue: refused: ${declWhy}\n`);

  const openIds = listJobIds(root, { open: true });
  if (openIds.length > MAX_OPEN_JOB_SCAN) {
    return fail(
      `ship-queue: refused: too many open jobs (${openIds.length} > ${MAX_OPEN_JOB_SCAN}) to safely check for stacked branches\n`,
    );
  }
  for (const id of openIds) {
    const other = readJob(root, id);
    if (!other || isEnded(other)) continue;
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
