// oxlint-disable effecttsgo/node-builtin-import -- Atomic on-demand repository discovery, clone, gh fallback, and bundle-ready git init bootstrap.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { git, remoteUrl, resolveRepoSlug } from "./gitQueries.ts";
import type { ProcessRunner } from "./types.ts";

const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_REPO_NAME_RE = /^[A-Za-z0-9._-]+$/;

export type EnsureRepoCheckoutResult =
  | {
      readonly ok: true;
      readonly dir: string;
      readonly remoteUrl: string;
      readonly action: "existing" | "discovered" | "cloned" | "initialized";
    }
  | { readonly ok: false; readonly reason: string };

export function isSafeGitHubSlug(slug: string): boolean {
  if (!SAFE_SLUG_RE.test(slug)) return false;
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

/** True ONLY when `dir` is absent (`ENOENT`) or an empty readable directory; fails closed on EACCES/other errors. */
function isDirEmptyOrMissing(dir: string): boolean {
  try {
    const st = NodeFS.lstatSync(dir);
    if (!st.isDirectory()) return false;
    return NodeFS.readdirSync(dir).length === 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }
}

async function isMatchingGitRepo(
  run: ProcessRunner,
  dir: string,
  targetSlugLower: string,
  cloneUrlOverride?: string | undefined,
): Promise<string | null> {
  try {
    NodeFS.accessSync(dir, NodeFS.constants.R_OK | NodeFS.constants.X_OK);
  } catch {
    return null;
  }
  const top = await git(run, dir, ["rev-parse", "--show-toplevel"]).catch(() => ({
    exitCode: 1,
    stdout: "",
    stderr: "",
  }));
  if (top.exitCode !== 0 || !top.stdout.trim()) return null;
  try {
    if (NodeFS.realpathSync(top.stdout.trim()) !== NodeFS.realpathSync(dir)) return null;
  } catch {
    return null;
  }
  const url = await remoteUrl(run, dir, "origin");
  if (cloneUrlOverride && url === cloneUrlOverride.trim()) return url;
  const slug = await resolveRepoSlug(run, dir, "origin");
  if (slug?.toLowerCase() !== targetSlugLower) return null;
  return url ?? `https://github.com/${targetSlugLower}.git`;
}

/**
 * Atomically publishes a staged repo into `destDir` without ever recursively deleting `destDir`.
 * Removes `destDir` ONLY if it is still empty (`rmdirSync` is non-recursive and fails on non-empty).
 */
function tryPublishStagedRepo(stageRepo: string, destDir: string): boolean {
  NodeFS.mkdirSync(NodePath.dirname(destDir), { recursive: true });
  try {
    NodeFS.rmdirSync(destDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") return false;
  }
  try {
    NodeFS.renameSync(stageRepo, destDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensures a local checkout for `repoSlug` exists by reusing a matching repo or staging a clone in
 * a private sibling directory (`git clone` -> `gh repo clone` -> optional empty `git init`) and
 * atomically publishing it into place. Never recursively deletes an unowned destination directory.
 */
export async function ensureLocalRepoCheckout(input: {
  readonly repoSlug: string;
  readonly targetDir: string;
  readonly fallbackDirs?: ReadonlyArray<string> | undefined;
  readonly fallbackCloneDir?: string | undefined;
  readonly allowEmptyInit?: boolean | undefined;
  readonly cloneUrlOverride?: string | undefined;
  readonly run: ProcessRunner;
  readonly log?: ((message: string) => void) | undefined;
}): Promise<EnsureRepoCheckoutResult> {
  const slug = input.repoSlug.trim();
  if (!isSafeGitHubSlug(slug)) {
    return { ok: false, reason: `invalid repository slug '${slug}'` };
  }
  const targetSlugLower = slug.toLowerCase();
  const repoName = slug.split("/")[1] ?? "";
  if (!SAFE_REPO_NAME_RE.test(repoName)) {
    return { ok: false, reason: `invalid repository name '${repoName}'` };
  }

  const existingTargetUrl = await isMatchingGitRepo(
    input.run,
    input.targetDir,
    targetSlugLower,
    input.cloneUrlOverride,
  );
  if (existingTargetUrl) {
    return { ok: true, dir: input.targetDir, remoteUrl: existingTargetUrl, action: "existing" };
  }

  for (const candidate of input.fallbackDirs ?? []) {
    if (!candidate || candidate === input.targetDir) continue;
    const foundUrl = await isMatchingGitRepo(
      input.run,
      candidate,
      targetSlugLower,
      input.cloneUrlOverride,
    );
    if (foundUrl) {
      return { ok: true, dir: candidate, remoteUrl: foundUrl, action: "discovered" };
    }
  }

  const candidateCloneDirs: string[] = [];
  if (isDirEmptyOrMissing(input.targetDir)) candidateCloneDirs.push(input.targetDir);
  if (
    input.fallbackCloneDir &&
    input.fallbackCloneDir !== input.targetDir &&
    isDirEmptyOrMissing(input.fallbackCloneDir)
  ) {
    candidateCloneDirs.push(input.fallbackCloneDir);
  }
  const primaryCloneDir = candidateCloneDirs[0];
  if (!primaryCloneDir) {
    return {
      ok: false,
      reason: `destination '${input.targetDir}' already exists and is not a checkout of ${slug}`,
    };
  }

  const parentDir = NodePath.dirname(primaryCloneDir);
  NodeFS.mkdirSync(parentDir, { recursive: true });
  const stageRoot = NodeFS.mkdtempSync(NodePath.join(parentDir, `.ship-queue-clone-${repoName}-`));
  const stageRepo = NodePath.join(stageRoot, "repo");
  const originUrl = input.cloneUrlOverride?.trim() || `https://github.com/${slug}.git`;

  try {
    let action: "cloned" | "initialized" | null = null;
    let resolvedUrl = originUrl;
    let cloneErrDetail = "";

    // 1. Direct non-interactive git clone into our private staging directory
    const cloned = await input.run({
      command: "git",
      args: [
        "-c",
        "http.lowSpeedLimit=1024",
        "-c",
        "http.lowSpeedTime=15",
        "clone",
        "-q",
        "--",
        originUrl,
        stageRepo,
      ],
      cwd: stageRoot,
      env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      timeoutMs: 120_000,
    });
    if (
      cloned.exitCode === 0 &&
      (await git(input.run, stageRepo, ["rev-parse", "--git-dir"])).exitCode === 0
    ) {
      resolvedUrl = (await remoteUrl(input.run, stageRepo, "origin")) ?? originUrl;
      action = "cloned";
    } else {
      cloneErrDetail =
        (cloned.stderr || cloned.stdout).trim().split("\n").at(-1) ?? `exit ${cloned.exitCode}`;
      NodeFS.rmSync(stageRepo, { recursive: true, force: true });
    }

    // 2. Authenticated GitHub CLI clone fallback (handles private repositories when gh is logged in)
    if (!action && !input.cloneUrlOverride) {
      const ghCloned = await input.run({
        command: "gh",
        args: ["repo", "clone", slug, stageRepo, "--", "-q"],
        cwd: stageRoot,
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        timeoutMs: 300_000,
      });
      if (
        ghCloned.exitCode === 0 &&
        (await git(input.run, stageRepo, ["rev-parse", "--git-dir"])).exitCode === 0
      ) {
        resolvedUrl = (await remoteUrl(input.run, stageRepo, "origin")) ?? originUrl;
        action = "cloned";
      } else {
        NodeFS.rmSync(stageRepo, { recursive: true, force: true });
      }
    }

    // 3. Credential-free bootstrap: initialize empty repo with origin remote so caller imports git bundle
    if (!action && input.allowEmptyInit) {
      NodeFS.mkdirSync(stageRepo, { recursive: true });
      const inited = await git(input.run, stageRepo, ["init", "-q"]);
      if (inited.exitCode === 0) {
        await git(input.run, stageRepo, ["remote", "add", "origin", originUrl]);
        action = "initialized";
      }
    }

    if (!action) {
      return {
        ok: false,
        reason: `could not clone ${slug} on demand into ${primaryCloneDir}: ${cloneErrDetail || "clone failed"}`,
      };
    }

    // Atomically publish staged repo into the first free destination (or reuse if a concurrent clone won with same repo).
    for (const destDir of candidateCloneDirs) {
      if (tryPublishStagedRepo(stageRepo, destDir)) {
        input.log?.(
          action === "initialized"
            ? `initialized ${slug} checkout on demand at ${destDir} for bundle transfer`
            : `cloned ${slug} on demand into ${destDir}`,
        );
        return { ok: true, dir: destDir, remoteUrl: resolvedUrl, action };
      }
      const racedUrl = await isMatchingGitRepo(
        input.run,
        destDir,
        targetSlugLower,
        input.cloneUrlOverride,
      );
      if (racedUrl) {
        return { ok: true, dir: destDir, remoteUrl: racedUrl, action: "existing" };
      }
    }

    return {
      ok: false,
      reason: `destination '${primaryCloneDir}' was populated concurrently by another repository`,
    };
  } finally {
    NodeFS.rmSync(stageRoot, { recursive: true, force: true });
  }
}
