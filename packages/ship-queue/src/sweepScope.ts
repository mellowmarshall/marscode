// @effect-diagnostics nodeBuiltinImport:off - Which clones the idle sweep may read: repos a submit registered, owned by the host's owner, not exempt, whose default branch still declares their ship.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { parseGithubSlug } from "@t3tools/host-guards/repo-scope";

import { parseShipDeclaration } from "./declaration.ts";
import { git, gitOut } from "./gitQueries.ts";
import { discoverRegisteredRepos } from "./repoRequirements.ts";
import type { ProcessRunner } from "./types.ts";

export const OWNER_FATAL =
  "ship-queue sweep: fatal: cannot resolve repository owner. Configure owner in ~/.local/lib/marscode/storage.json or git config github.user";

/**
 * The owner whose repos are swept: storage.json's `owner`, else `git config github.user`, else the
 * login `gh` is signed in as; null when none answers.
 */
export async function resolveSweepOwner(
  run: ProcessRunner,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<string | null> {
  // MarsCode's own host overlay (~/.local/lib/marscode), never a repo's file.
  const confPath =
    env.MARSCODE_STORAGE_CONFIG ||
    NodePath.join(env.HOME || NodeOS.homedir(), ".local", "lib", "marscode", "storage.json");
  try {
    const owner = (JSON.parse(NodeFS.readFileSync(confPath, "utf8")) as { owner?: unknown }).owner;
    if (typeof owner === "string" && owner) return owner;
  } catch {
    // no storage.json, or not JSON
  }
  const fromGit = await gitOut(run, cwd, ["config", "--get", "github.user"]);
  if (fromGit) return fromGit;
  const gh = await run({
    command: "gh",
    args: ["api", "user", "--jq", ".login"],
    cwd,
    env: { GH_PROMPT_DISABLED: "1" },
  });
  const login = gh.exitCode === 0 ? gh.stdout.trim() : "";
  return login || null;
}

export interface SweepScope {
  readonly owner: string;
  /** Repo names (lowercase) the host guards exempt. */
  readonly exemptRepos: ReadonlySet<string>;
}

/** `owner/name`, lowercase, when URL is a GitHub repo of the owner that is not exempt; else null. */
export function inScopeSlug(url: string | null, scope: SweepScope): string | null {
  if (!url) return null;
  const slug = parseGithubSlug(url);
  if (!slug || slug.owner !== scope.owner.toLowerCase()) return null;
  if (scope.exemptRepos.has(slug.name)) return null;
  return `${slug.owner}/${slug.name}`;
}

/** The origin URL as configured (never rewritten by insteadOf). */
export const originUrl = (run: ProcessRunner, dir: string) =>
  gitOut(run, dir, ["config", "--get", "remote.origin.url"]);

function realpathOr(p: string): string {
  try {
    return NodeFS.realpathSync(p);
  } catch {
    return p;
  }
}

export interface ShippingPrimary {
  readonly primary: string;
  readonly slug: string;
}

/** The primary checkout of each in-scope repo a submit registered, once each, in path order. */
export async function shippingPrimaries(
  run: ProcessRunner,
  root: string,
  scope: SweepScope,
): Promise<ShippingPrimary[]> {
  const seen = new Map<string, ShippingPrimary>();
  for (const reg of discoverRegisteredRepos(root)) {
    const primary = realpathOr(reg.primary);
    if (seen.has(primary)) continue;
    const slug = inScopeSlug(await originUrl(run, primary), scope);
    if (slug) seen.set(primary, { primary, slug });
  }
  return [...seen.values()].toSorted((a, b) => a.primary.localeCompare(b.primary));
}

/** Whether the declaration at REV names a `ship_repo`: the repo still ships there. */
export async function declNamesRepo(
  run: ProcessRunner,
  primary: string,
  rev: string,
): Promise<boolean> {
  const sha =
    (await gitOut(run, primary, ["rev-parse", "-q", "--verify", `${rev}^{commit}`])) ?? rev;
  const conf = await git(run, primary, ["show", `${sha}:.tree-guard.conf`]);
  if (conf.exitCode !== 0) return false;
  const playbook = (await gitOut(run, primary, ["show", `${sha}:playbook.json`])) ?? "";
  return parseShipDeclaration(conf.stdout, playbook, ".tree-guard.conf").repo !== "";
}

export interface BranchPr {
  readonly number: number;
  readonly state: string;
  readonly head: string;
}

/**
 * The newest pull request whose head is BRANCH (an open one first): null when GitHub did not
 * answer (no PR is not known then), `"none"` when it has none.
 */
export async function branchPr(
  run: ProcessRunner,
  slug: string,
  branch: string,
): Promise<BranchPr | "none" | null> {
  const res = await run({
    command: "gh",
    args: [
      "pr",
      "list",
      "-R",
      slug,
      "--head",
      branch,
      "--state",
      "all",
      "--limit",
      "20",
      "--json",
      "number,state,headRefOid",
    ],
    cwd: "/",
    env: { GH_PROMPT_DISABLED: "1" },
  });
  if (res.exitCode !== 0) return null;
  let rows: Array<{ number?: unknown; state?: unknown; headRefOid?: unknown }>;
  try {
    const parsed: unknown = JSON.parse(res.stdout || "[]");
    if (!Array.isArray(parsed)) return null;
    rows = parsed as typeof rows;
  } catch {
    return null;
  }
  const prs = rows
    .filter((r) => typeof r.number === "number")
    .map((r) => ({
      number: r.number as number,
      state: typeof r.state === "string" ? r.state : "",
      head: typeof r.headRefOid === "string" ? r.headRefOid : "",
    }))
    .toSorted((a, b) => b.number - a.number);
  return prs.find((p) => p.state === "OPEN") ?? prs[0] ?? "none";
}
