// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { normalizeRepoSlug, normalizeSortedUnique } from "./digests.ts";

export const TASK_GUARD = "task";
export const TASK_GRANT_MIN_TTL_MS = 60 * 1000;
export const MIN_REUSE_REMAINING_TTL_MS = 5 * 60 * 1000;
export const TASK_GRANT_DEFAULT_TTL_MS = 30 * 60 * 1000;
export const TASK_GRANT_MAX_TTL_MS = 30 * 60 * 1000;
export const MAX_TASK_CAPABILITIES = 8;
export const MAX_TASK_TARGETS = 32;

const BROAD_SYSTEM_ROOTS = new Set([
  "/tmp",
  "/private/tmp",
  "/var",
  "/private/var",
  "/var/tmp",
  "/private/var/tmp",
  "/etc",
  "/private/etc",
  "/usr",
  "/home",
  "/Users",
  "/opt",
  "/srv",
  "/mnt",
  "/media",
  "/data",
  "/root",
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/boot",
]);

const BROAD_PARENT_ROOTS = new Set([
  "/home",
  "/Users",
  "/data",
  "/opt",
  "/srv",
  "/mnt",
  "/media",
  "/var",
  "/private/var",
  "/etc",
  "/usr",
]);

export const TASK_CAPABLE_GUARDS: ReadonlySet<string> = new Set([
  "fly-deploy",
  "cloud-cli",
  "release-guard",
  "gh",
  "git-push",
  "owner-check",
]);

export const DEPLOY_TASK_CAPABILITIES: ReadonlyArray<string> = [
  "cloud-cli",
  "fly-deploy",
  "gh",
  "release-guard",
];

export const DEPLOY_SCRATCH_TASK_CAPABILITIES: ReadonlyArray<string> = [
  "cloud-cli",
  "fly-deploy",
  "release-guard",
];

export interface GuardTaskSpec {
  readonly repo: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<string>;
  readonly env?: string | undefined;
  readonly summary: string;
  readonly ttlMs: number;
}

export interface ActiveTaskGrant {
  readonly kind: "task_grant";
  readonly grantId: string;
  readonly threadId: string;
  readonly repo: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<string>;
  readonly env?: string | undefined;
  readonly summary: string;
  readonly reason: string;
  readonly approvedVia: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly useCount: number;
  readonly lastUsedAt: string | null;
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function normalizeTaskTarget(raw: string): string {
  return cleanText(raw, 128).toLowerCase();
}

export function parseTaskSpec(
  raw: unknown,
):
  | { readonly ok: true; readonly task: GuardTaskSpec }
  | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid task grant object" };
  }
  const obj = raw as Record<string, unknown>;
  const repo = normalizeRepoSlug(cleanText(obj.repo, 200));
  if (!repo) {
    return { ok: false, error: "task grant requires repo" };
  }
  const rawCaps = Array.isArray(obj.capabilities) ? obj.capabilities : [];
  if (rawCaps.length === 0 || rawCaps.length > MAX_TASK_CAPABILITIES) {
    return { ok: false, error: `task grant requires 1..${MAX_TASK_CAPABILITIES} capabilities` };
  }
  const capabilities: string[] = [];
  for (const item of rawCaps) {
    const cap = cleanText(item, 64).toLowerCase();
    if (!cap || !TASK_CAPABLE_GUARDS.has(cap)) {
      return { ok: false, error: `capability '${cap || "?"}' is not eligible for task grants` };
    }
    capabilities.push(cap);
  }
  const sortedCaps = normalizeSortedUnique(capabilities);
  const rawTargets = Array.isArray(obj.targets) ? obj.targets : [];
  if (rawTargets.length > MAX_TASK_TARGETS) {
    return { ok: false, error: `task grant exceeds max ${MAX_TASK_TARGETS} targets` };
  }
  const targets = normalizeSortedUnique(
    rawTargets
      .map((item) => normalizeTaskTarget(typeof item === "string" ? item : ""))
      .filter(Boolean),
  );
  const env = cleanText(obj.env, 32).toLowerCase() || undefined;
  const rawTtl =
    typeof obj.ttlMs === "number"
      ? obj.ttlMs
      : typeof obj.ttl_ms === "number"
        ? obj.ttl_ms
        : undefined;
  const ttlMs =
    rawTtl !== undefined && Number.isFinite(rawTtl)
      ? Math.max(TASK_GRANT_MIN_TTL_MS, Math.min(TASK_GRANT_MAX_TTL_MS, Math.round(rawTtl)))
      : TASK_GRANT_DEFAULT_TTL_MS;
  const targetNote =
    targets.length > 0
      ? ` (${targets.slice(0, 4).join(", ")}${targets.length > 4 ? ` +${targets.length - 4}` : ""})`
      : "";
  const envNote = env ? ` [${env}]` : "";
  const summary =
    cleanText(obj.summary, 180) ||
    cleanText(`${repo}${envNote}: ${sortedCaps.join(", ")}${targetNote}`, 180);
  return {
    ok: true,
    task: {
      repo,
      capabilities: sortedCaps,
      targets,
      ...(env ? { env } : {}),
      summary,
      ttlMs,
    },
  };
}

export function taskGrantMatchesQuery(
  grant: {
    readonly repo: string;
    readonly capabilities: ReadonlyArray<string>;
    readonly targets: ReadonlyArray<string>;
  },
  query: {
    readonly guard: string;
    readonly repo?: string | undefined;
    readonly target?: string | undefined;
  },
): boolean {
  const guardNorm = query.guard.trim().toLowerCase();
  if (!grant.capabilities.includes(guardNorm)) return false;
  const queryRepo = query.repo ? normalizeRepoSlug(query.repo) : "";
  if (
    grant.repo &&
    queryRepo &&
    grant.repo !== queryRepo &&
    !grant.repo.endsWith(`/${queryRepo}`) &&
    !queryRepo.endsWith(`/${grant.repo}`)
  ) {
    return false;
  }
  if (grant.repo && !queryRepo && grant.targets.length === 0) {
    return false;
  }
  if (grant.targets.length > 0) {
    const queryTarget = query.target ? normalizeTaskTarget(query.target) : "";
    if (!queryTarget || !grant.targets.includes(queryTarget)) return false;
  }
  return true;
}

export function taskGrantCoversSpec(
  existing: {
    readonly repo: string;
    readonly capabilities: ReadonlyArray<string>;
    readonly targets: ReadonlyArray<string>;
    readonly env?: string | undefined;
  },
  requested: Pick<GuardTaskSpec, "repo" | "capabilities" | "targets" | "env">,
): boolean {
  const existingRepo = normalizeRepoSlug(existing.repo);
  const requestedRepo = normalizeRepoSlug(requested.repo);
  if (!existingRepo || !requestedRepo) return false;
  const repoMatches =
    existingRepo === requestedRepo ||
    existingRepo.endsWith(`/${requestedRepo}`) ||
    requestedRepo.endsWith(`/${existingRepo}`);
  if (!repoMatches) return false;

  if (requested.capabilities.length === 0) return false;
  for (const cap of requested.capabilities) {
    if (!existing.capabilities.includes(cap)) return false;
  }

  if (existing.targets.length > 0) {
    if (requested.targets.length === 0) return false;
    for (const target of requested.targets) {
      if (!existing.targets.includes(normalizeTaskTarget(target))) return false;
    }
  }

  const existingEnv = existing.env?.trim().toLowerCase() ?? "";
  const requestedEnv = requested.env?.trim().toLowerCase() ?? "";
  if (existingEnv && existingEnv !== requestedEnv) return false;

  return true;
}

function canonicalRealpath(rawPath: string): string {
  if (!rawPath) return "";
  const resolved = NodePath.resolve(rawPath);
  try {
    return NodeFS.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function resolveGitRepoRoot(rawCwd: string): string {
  if (!rawCwd) return "";
  const homeDir = canonicalRealpath(NodeOS.homedir());
  let cur = canonicalRealpath(rawCwd);
  for (let depth = 0; depth < 32; depth += 1) {
    if (!cur || cur === NodePath.parse(cur).root || (homeDir && cur === homeDir)) return "";
    if (NodeFS.existsSync(NodePath.join(cur, ".git"))) return cur;
    const parent = NodePath.dirname(cur);
    if (parent === cur) return "";
    cur = parent;
  }
  return "";
}

export function resolveGitOriginSlug(repoRoot: string): string {
  if (!repoRoot) return "";
  try {
    const dotGit = NodePath.join(repoRoot, ".git");
    const st = NodeFS.statSync(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      const match = /^gitdir:\s*(.+)$/im.exec(NodeFS.readFileSync(dotGit, "utf8"));
      if (match?.[1]) gitDir = NodePath.resolve(repoRoot, match[1].trim());
    }
    let commonDir = gitDir;
    const commonFile = NodePath.join(gitDir, "commondir");
    if (NodeFS.existsSync(commonFile)) {
      const rel = NodeFS.readFileSync(commonFile, "utf8").trim();
      if (rel) commonDir = NodePath.resolve(gitDir, rel);
    }
    const configPath = NodePath.join(commonDir, "config");
    if (NodeFS.existsSync(configPath)) {
      const cfg = NodeFS.readFileSync(configPath, "utf8");
      const originBlock = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfg);
      const urlMatch = originBlock ? /^\s*url\s*=\s*(.+)$/m.exec(originBlock[1] ?? "") : null;
      const slug = urlMatch?.[1] ? normalizeRepoSlug(urlMatch[1].trim()) : "";
      if (slug) return slug;
    }
    return "";
  } catch {
    return "";
  }
}

export function resolveSafeDirectoryScope(rawCwd: string): string {
  if (!rawCwd) return "";
  let canon: string;
  try {
    canon = NodeFS.realpathSync(NodePath.resolve(rawCwd));
    if (!NodeFS.statSync(canon).isDirectory()) return "";
  } catch {
    return "";
  }
  const root = NodePath.parse(canon).root;
  if (canon === root) return "";
  const homeDir = canonicalRealpath(NodeOS.homedir());
  if (homeDir && canon === homeDir) return "";
  const tmpDir = canonicalRealpath(NodeOS.tmpdir());
  if (tmpDir && canon === tmpDir) return "";
  if (BROAD_SYSTEM_ROOTS.has(canon)) return "";
  const parent = NodePath.dirname(canon);
  if (parent === root) return "";
  if (homeDir && parent === homeDir) return "";
  if (BROAD_PARENT_ROOTS.has(parent)) return "";
  return canon;
}
