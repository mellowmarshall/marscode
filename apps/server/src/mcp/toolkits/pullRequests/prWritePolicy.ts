// oxlint-disable effecttsgo/node-builtin-import -- Enforces ship-queue merge-only policy on MCP pull_request_merge calls.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { OrchestrationProjectShell } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { PullRequestForgeError } from "./tools.ts";

const SHIP_REPO_RE = /^\s*ship_repo\s*=\s*(\S+)/m;

function passwdHomeDir(): string {
  try {
    const dir = NodeOS.userInfo().homedir;
    if (dir && dir.trim()) return dir.trim();
  } catch {
    // fallback
  }
  return NodeOS.homedir();
}

function isGuardsExempt(repoKey: string): boolean {
  const lower = repoKey.trim().toLowerCase();
  if (!lower) return false;
  const shortName = lower.includes("/") ? (lower.split("/").at(-1) ?? lower) : lower;
  const exceptionsPath = NodePath.join(passwdHomeDir(), ".local", "lib", "exceptions.json");
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(exceptionsPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const repos = (parsed as { readonly repos?: unknown }).repos;
    if (!repos || typeof repos !== "object" || Array.isArray(repos)) return false;
    for (const [key, entry] of Object.entries(repos as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const guards = (entry as { readonly guards?: unknown }).guards;
      if (guards !== true && (typeof guards !== "string" || !guards.trim())) continue;
      const k = key.trim().toLowerCase();
      if (k === "*" || k === lower || k === shortName) return true;
    }
  } catch {
    // missing or unreadable exceptions.json -> fail closed (not exempt)
  }
  return false;
}

/**
 * Refuses direct MCP `pull_request_merge` calls on repositories managed by `ship-queue`
 * (those declaring `ship_repo=` in `.tree-guard.conf` and not exempted under `guards` in
 * `~/.local/lib/exceptions.json`), keeping the host merge guard consistent across CLI and MCP.
 */
export function assertMergeAllowedForRepository(
  project: OrchestrationProjectShell,
): Effect.Effect<void, PullRequestForgeError> {
  return Effect.suspend(() => {
    const confPath = NodePath.join(project.workspaceRoot, ".tree-guard.conf");
    let confText: string;
    try {
      confText = NodeFS.readFileSync(confPath, "utf8");
    } catch {
      return Effect.void;
    }
    const match = SHIP_REPO_RE.exec(confText);
    const shipRepo = match?.[1]?.trim();
    if (!shipRepo) return Effect.void;
    if (isGuardsExempt(shipRepo)) return Effect.void;
    return Effect.fail(
      new PullRequestForgeError({
        detail:
          `host merge guard: refusing MCP pull_request_merge on ship-queue-managed repo ${shipRepo}. ` +
          "Only the host ship-queue daemon merges into the base branch; ship via `ship-queue submit` and `ship-queue watch <job>`.",
      }),
    );
  });
}
