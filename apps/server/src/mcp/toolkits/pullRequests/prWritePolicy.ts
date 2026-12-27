// oxlint-disable effecttsgo/node-builtin-import -- Enforces ship-queue merge-only policy on MCP pull_request_merge calls.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SHIP_DECLARATION_FILES } from "@t3tools/guard-protocol/protected-rules";
import { loadHostConfig } from "@t3tools/host-guards/host-config";
import * as Effect from "effect/Effect";

import { PullRequestForgeError } from "./tools.ts";

const SHIP_REPO_RE = /^\s*ship_repo\s*=\s*(\S+)/m;
const SHIP_GH_REPO_RE = /^\s*ship_gh_repo\s*=\s*(\S+)/m;
const GIT_REMOTE_SLUG_RE =
  /^(?:(?:https?|ssh|git|git\+ssh|ssh\+git):\/\/(?:[^@/]+@)?[^/]+\/|(?:[^@/]+@)?[^:]+:)\/*([^/]+\/[^/]+?)(?:\.git)?\/*$/i;

export interface MergePolicyOptions {
  readonly queueRoot?: string | undefined;
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
}

function passwdHomeDir(): string {
  try {
    const dir = NodeOS.userInfo().homedir;
    if (dir && dir.trim()) return dir.trim();
  } catch {
    // fallback
  }
  return NodeOS.homedir();
}

function normalizeRepoSlug(raw: string | null | undefined): string {
  if (!raw) return "";
  const trimmed = raw
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "");
  return trimmed.toLowerCase();
}

function slugFromRemoteUrl(remoteUrl: string): string {
  const match = GIT_REMOTE_SLUG_RE.exec(remoteUrl.trim());
  return match?.[1] ? normalizeRepoSlug(match[1]) : "";
}

function readConfSlugs(dir: string): { readonly shipRepo: string; readonly shipGhRepo: string } {
  let shipRepo = "";
  let shipGhRepo = "";
  for (const file of SHIP_DECLARATION_FILES) {
    const filePath = NodePath.join(dir, file);
    try {
      const st = NodeFS.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const confText = NodeFS.readFileSync(filePath, "utf8");
      if (!shipRepo) shipRepo = normalizeRepoSlug(SHIP_REPO_RE.exec(confText)?.[1]);
      if (!shipGhRepo) shipGhRepo = normalizeRepoSlug(SHIP_GH_REPO_RE.exec(confText)?.[1]);
      if (shipRepo && shipGhRepo) break;
    } catch {
      // try next candidate
    }
  }
  return { shipRepo, shipGhRepo };
}

function resolveQueueRoot(options?: MergePolicyOptions): string {
  if (options?.queueRoot?.trim()) return options.queueRoot.trim();
  const home = passwdHomeDir();
  try {
    const cfg = loadHostConfig({ homeDir: home });
    if (cfg.queueRoot.trim()) return cfg.queueRoot.trim();
  } catch {
    // fall back to default queue root
  }
  return NodePath.join(home, ".local", "share", "ship-queue");
}

function isRegisteredShipQueueRepo(targetSlug: string, queueRoot: string): boolean {
  const reposDir = NodePath.join(queueRoot, "repos");
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(reposDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const regPath = NodePath.join(reposDir, entry.name, "registration.json");
    let primary = "";
    let remoteUrl = "";
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(regPath, "utf8")) as Record<string, unknown>;
      if (typeof parsed.primary === "string") primary = parsed.primary.trim();
      if (typeof parsed.remoteUrl === "string") remoteUrl = parsed.remoteUrl.trim();
    } catch {
      continue;
    }
    const remoteSlug = slugFromRemoteUrl(remoteUrl);
    if (remoteSlug && remoteSlug === targetSlug) return true;
    if (primary && NodePath.isAbsolute(primary)) {
      const { shipRepo, shipGhRepo } = readConfSlugs(primary);
      if (shipGhRepo && shipGhRepo === targetSlug) return true;
      if (shipRepo.includes("/") && shipRepo === targetSlug) return true;
    }
  }
  return false;
}

function isLocalWorkspaceManagedRepo(
  project: OrchestrationProjectShell,
  targetSlug: string,
): boolean {
  const { shipRepo, shipGhRepo } = readConfSlugs(project.workspaceRoot);
  if (!shipRepo && !shipGhRepo) return false;
  if (shipGhRepo) return shipGhRepo === targetSlug;
  if (shipRepo.includes("/")) return shipRepo === targetSlug;
  const projectSlug = project.repositoryIdentity
    ? normalizeRepoSlug(`${project.repositoryIdentity.owner}/${project.repositoryIdentity.name}`)
    : "";
  if (projectSlug) return projectSlug === targetSlug;
  const targetName = targetSlug.includes("/") ? (targetSlug.split("/").at(-1) ?? "") : targetSlug;
  return targetName === shipRepo;
}

function isGuardsExempt(repoKey: string, options?: MergePolicyOptions): boolean {
  const lower = normalizeRepoSlug(repoKey);
  if (!lower) return false;
  const shortName = lower.includes("/") ? (lower.split("/").at(-1) ?? lower) : lower;
  const home = passwdHomeDir();
  const paths = options?.exceptionsPaths ?? [
    NodePath.join(home, ".local", "lib", "exceptions.json"),
    NodePath.join(home, ".local", "lib", "host-guards", "exceptions.json"),
  ];
  for (const exceptionsPath of paths) {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(exceptionsPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const repos = (parsed as { readonly repos?: unknown }).repos;
      if (!repos || typeof repos !== "object" || Array.isArray(repos)) continue;
      for (const [key, entry] of Object.entries(repos as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const guards = (entry as { readonly guards?: unknown }).guards;
        if (guards !== true && (typeof guards !== "string" || !guards.trim())) continue;
        const k = normalizeRepoSlug(key);
        if (k === "*" || k === lower || k === shortName) return true;
      }
    } catch {
      // missing or unreadable exceptions.json -> fail closed (not exempt)
    }
  }
  return false;
}

/**
 * Refuses direct MCP `pull_request_merge` calls on repositories managed by `ship-queue`
 * (either registered under `<queueRoot>/repos/<name>/registration.json` or declared via `.tree-guard.conf`
 * in the calling workspace for that target repository, and not exempted under `guards` in
 * `exceptions.json`), keeping the host merge guard consistent across CLI and MCP.
 */
export function assertMergeAllowedForRepository(
  project: OrchestrationProjectShell,
  targetRepository?: string,
  options?: MergePolicyOptions,
): Effect.Effect<void, PullRequestForgeError> {
  return Effect.suspend(() => {
    const targetSlug = normalizeRepoSlug(
      targetRepository ??
        (project.repositoryIdentity
          ? `${project.repositoryIdentity.owner}/${project.repositoryIdentity.name}`
          : ""),
    );
    if (!targetSlug) {
      const { shipRepo, shipGhRepo } = readConfSlugs(project.workspaceRoot);
      const fallbackRepo = shipGhRepo || shipRepo;
      if (!fallbackRepo || isGuardsExempt(fallbackRepo, options)) return Effect.void;
      return Effect.fail(
        new PullRequestForgeError({
          detail:
            `host merge guard: refusing MCP pull_request_merge on ship-queue-managed repo ${fallbackRepo}. ` +
            "Only the host ship-queue daemon merges into the base branch; ship via `ship-queue submit` and `ship-queue watch <job>`.",
        }),
      );
    }
    const managed =
      isRegisteredShipQueueRepo(targetSlug, resolveQueueRoot(options)) ||
      isLocalWorkspaceManagedRepo(project, targetSlug);
    if (!managed) return Effect.void;
    if (isGuardsExempt(targetSlug, options)) return Effect.void;
    return Effect.fail(
      new PullRequestForgeError({
        detail:
          `host merge guard: refusing MCP pull_request_merge on ship-queue-managed repo ${targetSlug}. ` +
          "Only the host ship-queue daemon merges into the base branch; ship via `ship-queue submit` and `ship-queue watch <job>`.",
      }),
    );
  });
}
