// oxlint-disable effecttsgo/node-builtin-import -- Fast local filesystem .git check avoids spawning git on non-repository project roots.
/**
 * Native fleet "worktrees" panel: every linked worktree of the T3 projects on this host,
 * with dirty, ahead, merged (via `storageCleanupPullRequestMerged`), stale, and stuck flags.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import { storageCleanupPullRequestMerged } from "../../storageCleanup.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import type { FleetWorktreeItem, FleetWorktreeRepo, FleetWorktreesPanel } from "./FleetTypes.ts";

/** A clean, unmerged worktree with no commit for this long is stale. */
const WORKTREE_STALE_AFTER_MS = 14 * 24 * 60 * 60_000;
/** Local work (uncommitted or on no remote) older than this is stuck. */
const WORKTREE_STUCK_AFTER_MS = 3 * 24 * 60 * 60_000;
const REPO_SCAN_CONCURRENCY = 12;
const WORKTREE_READ_CONCURRENCY = 12;
const COMMIT_DATE_BATCH_SIZE = 64;
const PR_MERGED_CACHE_TTL_MS = 15 * 60_000;
const PR_UNMERGED_CACHE_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 4_000;
const UNBORN_SHA = "0000000000000000000000000000000000000000";

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

interface RepoBase {
  readonly remote: string | null;
  readonly defaultBranch: string | null;
  readonly baseSha: string | null;
}

interface ParsedWorktreeEntry {
  readonly path: string;
  readonly headSha: string;
  readonly branch: string;
  readonly prunable: boolean;
}

interface CachedPrMerged {
  readonly merged: boolean;
  readonly expiresAt: number;
}

function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

/**
 * Resolves the repository's shared `.git` directory without spawning git.
 * Returns `null` when `startDir` does not exist or has no `.git` ancestor.
 */
function resolveCommonGitDir(startDir: string): string | null {
  let cursor = startDir;
  if (!NodeFS.existsSync(cursor)) return null;
  for (let depth = 0; depth < 32; depth += 1) {
    const dotGit = NodePath.join(cursor, ".git");
    try {
      const st = NodeFS.lstatSync(dotGit);
      if (st.isDirectory()) return NodeFS.realpathSync(dotGit);
      if (st.isFile()) {
        const content = NodeFS.readFileSync(dotGit, "utf8").trim();
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (!match?.[1]) return dotGit;
        const gitDir = NodePath.resolve(cursor, match[1].trim());
        const commonFile = NodePath.join(gitDir, "commondir");
        if (NodeFS.existsSync(commonFile)) {
          const relCommon = NodeFS.readFileSync(commonFile, "utf8").trim();
          if (relCommon) {
            const common = NodePath.resolve(gitDir, relCommon);
            return NodeFS.existsSync(common) ? NodeFS.realpathSync(common) : common;
          }
        }
        return NodeFS.existsSync(gitDir) ? NodeFS.realpathSync(gitDir) : gitDir;
      }
    } catch {
      // Not at this ancestor; keep walking up.
    }
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  return null;
}

/** Keeps one root per unique repository that actually has a `<commondir>/worktrees` directory. */
function filterCandidateWorktreeRoots(projectRoots: ReadonlyArray<string>): ReadonlyArray<string> {
  const seenCommonDirs = new Set<string>();
  const out: string[] = [];
  for (const root of projectRoots) {
    const commonDir = resolveCommonGitDir(root);
    if (commonDir === null || seenCommonDirs.has(commonDir)) continue;
    seenCommonDirs.add(commonDir);
    try {
      if (!NodeFS.statSync(NodePath.join(commonDir, "worktrees")).isDirectory()) continue;
    } catch {
      continue;
    }
    out.push(root);
  }
  return out;
}

export function parseWorktreeListPorcelainZ(stdout: string): ReadonlyArray<ParsedWorktreeEntry> {
  const entries: ParsedWorktreeEntry[] = [];
  let path = "";
  let headSha = "";
  let branch = "";
  let prunable = false;
  const flush = () => {
    if (path) entries.push({ path, headSha, branch, prunable });
    path = "";
    headSha = "";
    branch = "";
    prunable = false;
  };
  for (const token of stdout.split("\0")) {
    if (token === "") {
      flush();
      continue;
    }
    if (token.startsWith("worktree ")) {
      if (path) flush();
      path = token.slice("worktree ".length);
    } else if (token.startsWith("HEAD ")) {
      headSha = token.slice("HEAD ".length).trim();
    } else if (token.startsWith("branch ")) {
      const ref = token.slice("branch ".length).trim();
      branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    } else if (token === "prunable" || token.startsWith("prunable ")) {
      prunable = true;
    }
  }
  flush();
  return entries;
}

export const makeFleetWorktreesCollector = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const workflow = yield* GitWorkflowService.GitWorkflowService;
  const gitManager = yield* GitManager.GitManager;

  // Immutable commit timestamps (`repoRoot\0headSha` -> ISO committer date).
  const commitDateCache = new Map<string, string>();
  // Immutable commit distance (`repoRoot\0baseSha\0headSha` -> ahead count).
  const aheadCache = new Map<string, number>();
  // Bounded TTL cache for GitHub PR merged state (`repoRoot\0branch\0defaultBranch\0headSha`).
  const prMergedCache = new Map<string, CachedPrMerged>();

  const run = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    extraEnv?: NodeJS.ProcessEnv,
  ) =>
    git
      .execute({
        operation,
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: 15_000,
        ...(extraEnv ? { env: extraEnv } : {}),
      })
      .pipe(Effect.orElseSucceed(() => null));

  const countCommits = Effect.fn("FleetWorktrees.countCommits")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const res = yield* run("FleetWorktrees.revListCount", cwd, ["rev-list", "--count", ...args]);
    if (res === null || res.exitCode !== 0) return null;
    const n = Number(res.stdout.trim());
    return Number.isInteger(n) && n >= 0 ? n : null;
  });

  const listWorktreeEntries = Effect.fn("FleetWorktrees.listWorktrees")(function* (root: string) {
    const res = yield* run("FleetWorktrees.worktreeList", root, [
      "worktree",
      "list",
      "--porcelain",
      "-z",
    ]);
    if (res === null || res.exitCode !== 0) return [] as ReadonlyArray<ParsedWorktreeEntry>;
    return parseWorktreeListPorcelainZ(res.stdout);
  });

  const readRepoBase = Effect.fn("FleetWorktrees.readRepoBase")(function* (repoRoot: string) {
    const remote = yield* workflow
      .resolvePrimaryRemoteName(repoRoot)
      .pipe(Effect.orElseSucceed(() => null));
    if (remote === null) return { remote, defaultBranch: null, baseSha: null } satisfies RepoBase;
    const defaultBranch = yield* workflow
      .resolveDefaultBranchName(repoRoot, remote)
      .pipe(Effect.orElseSucceed(() => null));
    if (defaultBranch === null) return { remote, defaultBranch, baseSha: null } satisfies RepoBase;
    const base = yield* git
      .resolveCommit({ cwd: repoRoot, revision: `refs/remotes/${remote}/${defaultBranch}` })
      .pipe(Effect.orElseSucceed(() => null));
    return { remote, defaultBranch, baseSha: base?.commitSha ?? null } satisfies RepoBase;
  });

  const loadCommitDatesForRepo = Effect.fn("FleetWorktrees.loadCommitDates")(function* (
    repoRoot: string,
    shas: ReadonlyArray<string>,
  ) {
    const missing = [
      ...new Set(
        shas.filter(
          (sha) =>
            sha.length > 0 && sha !== UNBORN_SHA && !commitDateCache.has(`${repoRoot}\0${sha}`),
        ),
      ),
    ];
    for (let offset = 0; offset < missing.length; offset += COMMIT_DATE_BATCH_SIZE) {
      const slice = missing.slice(offset, offset + COMMIT_DATE_BATCH_SIZE);
      const res = yield* run("FleetWorktrees.commitDates", repoRoot, [
        "show",
        "-s",
        "--no-patch",
        "--format=%H%x00%cI",
        ...slice,
      ]);
      if (res === null || res.exitCode !== 0) continue;
      for (const line of res.stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [sha = "", iso = ""] = trimmed.split("\0");
        if (sha && iso) setBounded(commitDateCache, `${repoRoot}\0${sha}`, iso);
      }
    }
  });

  const readWorktree = Effect.fn("FleetWorktrees.readWorktree")(function* (
    repoRoot: string,
    entry: ParsedWorktreeEntry,
    base: RepoBase,
    nowMs: number,
  ) {
    if (entry.prunable || !entry.headSha || entry.headSha === UNBORN_SHA) return null;
    if (!NodeFS.existsSync(entry.path)) return null;

    const headSha = entry.headSha;
    const branch = entry.branch;
    let lastCommitAt = commitDateCache.get(`${repoRoot}\0${headSha}`) ?? "";
    if (!lastCommitAt) {
      const head = yield* run("FleetWorktrees.head", entry.path, [
        "log",
        "-1",
        "--format=%H%x00%cI",
      ]);
      if (head === null || head.exitCode !== 0) return null;
      const [, iso = ""] = head.stdout.trim().split("\0");
      if (!iso) return null;
      lastCommitAt = iso;
      setBounded(commitDateCache, `${repoRoot}\0${headSha}`, iso);
    }

    const aheadKey = base.baseSha !== null ? `${repoRoot}\0${base.baseSha}\0${headSha}` : null;
    const cachedAhead = aheadKey !== null ? aheadCache.get(aheadKey) : undefined;

    const [statusRes, computedAhead] = yield* Effect.all(
      [
        run("FleetWorktrees.status", entry.path, ["status", "--porcelain"], {
          GIT_OPTIONAL_LOCKS: "0",
        }),
        base.baseSha === null
          ? Effect.succeed(null)
          : cachedAhead !== undefined
            ? Effect.succeed(cachedAhead)
            : countCommits(repoRoot, [`${base.baseSha}..${headSha}`]).pipe(
                Effect.tap((count) => {
                  if (count !== null && aheadKey !== null) setBounded(aheadCache, aheadKey, count);
                  return Effect.void;
                }),
              ),
      ],
      { concurrency: "unbounded" },
    );

    const dirty = statusRes?.exitCode === 0 && statusRes.stdout.trim().length > 0;
    const ahead = computedAhead;
    // `rev-list --count baseSha..headSha === 0` is equivalent to `merge-base --is-ancestor headSha baseSha`.
    const integrated = base.baseSha !== null && ahead === 0;

    // If `headSha` is already an ancestor of `refs/remotes/<remote>/<defaultBranch>`, it is on a remote.
    const needsUnpushed = base.remote !== null && !integrated;
    const needsPrLookup = Boolean(
      branch && base.defaultBranch !== null && branch !== base.defaultBranch,
    );
    const prKey = needsPrLookup
      ? `${repoRoot}\0${branch}\0${base.defaultBranch}\0${headSha}\0${integrated ? 1 : 0}`
      : null;
    const cachedPr = prKey !== null ? prMergedCache.get(prKey) : undefined;
    const prCacheValid = cachedPr !== undefined && cachedPr.expiresAt > nowMs;

    const [unpushed, merged] = yield* Effect.all(
      [
        base.remote === null
          ? Effect.succeed(null)
          : needsUnpushed
            ? countCommits(repoRoot, [headSha, "--not", "--remotes"])
            : Effect.succeed(0),
        !needsPrLookup
          ? Effect.succeed(false)
          : prCacheValid
            ? Effect.succeed(cachedPr.merged)
            : Effect.result(
                gitManager.branchPullRequest(
                  { cwd: entry.path, branch },
                  { includeHeadRepository: true },
                ),
              ).pipe(
                Effect.map((res) => {
                  if (Result.isFailure(res)) return false;
                  const isMerged = storageCleanupPullRequestMerged(res.success, {
                    branch,
                    defaultBranch: base.defaultBranch!,
                    headSha,
                    integrated,
                  });
                  if (prKey !== null) {
                    setBounded(prMergedCache, prKey, {
                      merged: isMerged,
                      expiresAt:
                        nowMs + (isMerged ? PR_MERGED_CACHE_TTL_MS : PR_UNMERGED_CACHE_TTL_MS),
                    });
                  }
                  return isMerged;
                }),
              ),
      ],
      { concurrency: "unbounded" },
    );

    const lastCommitMs = Date.parse(lastCommitAt);
    const idleMs = Number.isFinite(lastCommitMs) ? nowMs - lastCommitMs : 0;
    const stale = !dirty && !merged && idleMs > WORKTREE_STALE_AFTER_MS;
    const hasLocalWork = dirty || (unpushed ?? 0) > 0;
    const stuck = !merged && hasLocalWork && idleMs > WORKTREE_STUCK_AFTER_MS;
    return {
      path: entry.path,
      branch,
      ...(dirty ? { dirty: true } : {}),
      ...(ahead !== null && ahead > 0 ? { ahead } : {}),
      ...(unpushed !== null && unpushed > 0 ? { unpushed } : {}),
      ...(merged ? { merged: true } : {}),
      stale,
      ...(stuck ? { stuck: true } : {}),
      last_commit_at: lastCommitAt,
    } satisfies FleetWorktreeItem;
  });

  /**
   * Reads the linked worktrees of each project's repository; primary checkouts are left out.
   * `git worktree list` names the primary first, so roots in one repository share it.
   */
  const collect = Effect.fn("FleetWorktrees.collect")(function* (input: {
    readonly projectRoots: ReadonlyArray<string>;
    readonly nowMs: number;
  }) {
    const gitRoots = filterCandidateWorktreeRoots(input.projectRoots);
    const listed = yield* Effect.forEach(gitRoots, listWorktreeEntries, {
      concurrency: REPO_SCAN_CONCURRENCY,
    });

    const uniqueRepos: Array<{
      readonly repoRoot: string;
      readonly linked: ReadonlyArray<ParsedWorktreeEntry>;
    }> = [];
    const seenPrimaries = new Set<string>();
    for (const entries of listed) {
      const [primary, ...linked] = entries;
      if (primary === undefined || seenPrimaries.has(primary.path)) continue;
      seenPrimaries.add(primary.path);
      if (linked.length === 0) continue;
      uniqueRepos.push({
        repoRoot: primary.path,
        linked: linked.toSorted((a, b) => a.path.localeCompare(b.path)),
      });
    }

    const repoResults = yield* Effect.forEach(
      uniqueRepos,
      ({ repoRoot, linked }) =>
        Effect.gen(function* () {
          const [base] = yield* Effect.all(
            [
              readRepoBase(repoRoot),
              loadCommitDatesForRepo(
                repoRoot,
                linked.map((entry) => entry.headSha),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const rawItems = yield* Effect.forEach(
            linked,
            (entry) => readWorktree(repoRoot, entry, base, input.nowMs),
            { concurrency: WORKTREE_READ_CONCURRENCY },
          );
          const items: FleetWorktreeItem[] = [];
          for (const item of rawItems) {
            if (item !== null) items.push(item);
          }
          return items.length > 0
            ? ({ repo: basename(repoRoot), root: repoRoot, items } satisfies FleetWorktreeRepo)
            : null;
        }),
      { concurrency: REPO_SCAN_CONCURRENCY },
    );

    const repos: FleetWorktreeRepo[] = [];
    for (const repo of repoResults) {
      if (repo !== null) repos.push(repo);
    }
    repos.sort((a, b) => a.root.localeCompare(b.root));

    const all = repos.flatMap((r) => r.items);
    return {
      total: all.length,
      dirty: all.filter((i) => i.dirty).length,
      stale: all.filter((i) => i.stale).length,
      merged: all.filter((i) => i.merged).length,
      stuck: all.filter((i) => i.stuck).length,
      repos,
    } satisfies FleetWorktreesPanel;
  });

  return { collect } as const;
});
