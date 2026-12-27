// oxlint-disable effecttsgo/node-builtin-import -- Live git-committed CI tool catalog loader (origin/main or explicit sourceRef, never uncommitted working tree) with bundled fallback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { canonicalConfigHomeDir } from "@t3tools/guard-protocol/config-home";

import catalogJson from "../../../infra/ci-host/ci-hosts.json" with { type: "json" };

export const TOOL_CATALOG_SOURCE = "infra/ci-host/ci-hosts.json";

const DEFAULT_GIT_REFS = ["refs/remotes/origin/main", "HEAD"] as const;
const HEX_SHA_RE = /^[0-9a-f]{40,64}$/;
const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_CACHED_SHAS = 32;

export interface ToolCatalogOptions {
  /** Explicit MarsCode checkout (`null` disables live checkout lookup and uses the bundled catalog). */
  readonly marscodeRoot?: string | null | undefined;
  /** Optional git ref (e.g. from `provisionCiHost`/`reconcileToolDrift`). Defaults to `origin/main` then `HEAD`. */
  readonly sourceRef?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
}

export interface ResolvedToolCatalog {
  readonly catalog: unknown;
  /** Stable cache/invalidation key (`git:<sha>`, `file:<dev>:<ino>:<size>:<mtimeMs>`, `bundled`, or `error`). */
  readonly fingerprint: string;
  /** Last modification timestamp (ms) of the live catalog source, or 0 for bundled fallback. */
  readonly mtimeMs: number;
  /** Present when an explicit `sourceRef` failed validation, resolution, or parsing (fail-closed). */
  readonly error?: string | undefined;
}

export interface ToolCatalogMerge {
  readonly raw: unknown;
  readonly catalogApplied: boolean;
  readonly warnings: ReadonlyArray<string>;
}

interface RefCacheEntry {
  readonly statKey: string;
  readonly result: ResolvedToolCatalog;
}

interface FileCacheEntry {
  readonly statKey: string;
  readonly result: ResolvedToolCatalog;
}

const refCache = new Map<string, RefCacheEntry>();
const shaCatalogCache = new Map<string, unknown>();
const fileCatalogCache = new Map<string, FileCacheEntry>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_CACHED_SHAS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCatalogObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && isRecord(value.toolchain);
}

function fileStatSig(filePath: string): { readonly sig: string; readonly mtimeMs: number } | null {
  try {
    const st = NodeFS.statSync(filePath, { throwIfNoEntry: false });
    if (!st) return null;
    return {
      sig: `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return null;
  }
}

function isSafeGitRef(ref: string): boolean {
  if (!ref || ref.startsWith("-") || /[\s\0\\]/.test(ref)) return false;
  if (ref.includes("..")) return false;
  return true;
}

/**
 * Resolves the host's canonical MarsCode checkout (`<canonicalHome>/Dev/marscode`). Never reads
 * ambient `MARSCODE_ROOT` from the environment so submitter env cannot inject a forged catalog
 * into a detached worker; explicit callers pass `options.marscodeRoot`.
 */
function resolveAmbientMarscodeRoot(
  env: Readonly<Record<string, string | undefined>>,
  homeDir?: string,
): string | null {
  if (env.VITEST) return null;
  const resolvedHome = homeDir ?? canonicalConfigHomeDir(env);
  const candidate = NodePath.join(resolvedHome, "Dev", "marscode");
  return NodeFS.existsSync(NodePath.join(candidate, ".git")) ? candidate : null;
}

function resolveGitDirs(repoRoot: string): {
  readonly gitDir: string;
  readonly commonDir: string;
} | null {
  const dotGit = NodePath.join(repoRoot, ".git");
  try {
    const st = NodeFS.statSync(dotGit, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
    if (!st.isFile()) return null;
    const raw = NodeFS.readFileSync(dotGit, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/.exec(raw);
    if (!match?.[1]) return null;
    const gitDir = NodePath.resolve(repoRoot, match[1].trim());
    const commondirFile = NodePath.join(gitDir, "commondir");
    const commonDir = NodeFS.existsSync(commondirFile)
      ? NodePath.resolve(gitDir, NodeFS.readFileSync(commondirFile, "utf8").trim())
      : gitDir;
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

function readPackedRefSha(
  commonDir: string,
  refName: string,
): { readonly sha: string; readonly mtimeMs: number } | null {
  const packedPath = NodePath.join(commonDir, "packed-refs");
  const stat = fileStatSig(packedPath);
  if (!stat) return null;
  try {
    const text = NodeFS.readFileSync(packedPath, "utf8");
    const suffix = ` ${refName}`;
    for (const line of text.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      if (line.endsWith(suffix)) {
        const sha = line.slice(0, line.length - suffix.length).trim();
        if (HEX_SHA_RE.test(sha)) return { sha, mtimeMs: stat.mtimeMs };
      }
    }
  } catch {
    // unreadable packed-refs
  }
  return null;
}

function readLooseOrPackedRef(
  dirs: { readonly gitDir: string; readonly commonDir: string },
  refName: string,
): { readonly sha: string; readonly statKey: string; readonly mtimeMs: number } | null {
  if (refName === "HEAD") {
    const headPath = NodePath.join(dirs.gitDir, "HEAD");
    const headStat = fileStatSig(headPath);
    if (!headStat) return null;
    try {
      const content = NodeFS.readFileSync(headPath, "utf8").trim();
      if (HEX_SHA_RE.test(content)) {
        return { sha: content, statKey: `HEAD:${headStat.sig}`, mtimeMs: headStat.mtimeMs };
      }
      const sym = /^ref:\s*(\S+)$/.exec(content);
      if (sym?.[1] && isSafeGitRef(sym[1])) {
        const target = readLooseOrPackedRef(dirs, sym[1]);
        if (target) {
          return {
            sha: target.sha,
            statKey: `HEAD:${headStat.sig}->${target.statKey}`,
            mtimeMs: Math.max(headStat.mtimeMs, target.mtimeMs),
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  const loosePath = NodePath.join(dirs.commonDir, refName);
  const looseStat = fileStatSig(loosePath);
  if (looseStat) {
    try {
      const sha = NodeFS.readFileSync(loosePath, "utf8").trim();
      if (HEX_SHA_RE.test(sha)) {
        return { sha, statKey: `loose:${refName}:${looseStat.sig}`, mtimeMs: looseStat.mtimeMs };
      }
    } catch {
      // fall through to packed-refs
    }
  }
  const packed = readPackedRefSha(dirs.commonDir, refName);
  if (packed) {
    const packedStat = fileStatSig(NodePath.join(dirs.commonDir, "packed-refs"));
    return {
      sha: packed.sha,
      statKey: `packed:${refName}:${packedStat?.sig ?? packed.sha}`,
      mtimeMs: packed.mtimeMs,
    };
  }
  return null;
}

function readGitCatalogAtSha(repoRoot: string, sha: string): unknown | null {
  const cacheKey = `${repoRoot}\0${sha}`;
  if (shaCatalogCache.has(cacheKey)) return shaCatalogCache.get(cacheKey);
  const show = NodeChildProcess.spawnSync(
    "git",
    ["-C", repoRoot, "show", "--end-of-options", `${sha}:${TOOL_CATALOG_SOURCE}`],
    { encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER },
  );
  if (show.status !== 0 || !show.stdout) return null;
  try {
    const parsed = JSON.parse(show.stdout) as unknown;
    if (!isCatalogObject(parsed)) return null;
    setBounded(shaCatalogCache, cacheKey, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function resolveGitRefToSha(
  repoRoot: string,
  dirs: { readonly gitDir: string; readonly commonDir: string },
  explicitRef?: string,
): { readonly sha: string; readonly statKey: string; readonly mtimeMs: number } | null {
  const trimmed = explicitRef?.trim();
  if (trimmed) {
    if (!isSafeGitRef(trimmed)) return null;
    if (HEX_SHA_RE.test(trimmed)) {
      return { sha: trimmed, statKey: `sha:${trimmed}`, mtimeMs: 0 };
    }
    const candidates =
      trimmed.startsWith("refs/") || trimmed === "HEAD"
        ? [trimmed]
        : [`refs/heads/${trimmed}`, `refs/remotes/${trimmed}`, `refs/tags/${trimmed}`];
    for (const refName of candidates) {
      const direct = readLooseOrPackedRef(dirs, refName);
      if (direct) return direct;
    }
    const rev = NodeChildProcess.spawnSync(
      "git",
      ["-C", repoRoot, "rev-parse", "--verify", "--end-of-options", `${trimmed}^{commit}`],
      { encoding: "utf8", timeout: GIT_TIMEOUT_MS },
    );
    const sha = rev.status === 0 ? rev.stdout.trim() : "";
    if (!HEX_SHA_RE.test(sha)) return null;
    const packedMtime = fileStatSig(NodePath.join(dirs.commonDir, "packed-refs"))?.mtimeMs ?? 0;
    return { sha, statKey: `rev:${trimmed}:${sha}`, mtimeMs: packedMtime };
  }

  for (const refName of DEFAULT_GIT_REFS) {
    const direct = readLooseOrPackedRef(dirs, refName);
    if (direct) return direct;
  }
  return null;
}

function loadLiveCatalogFromCheckout(
  repoRoot: string,
  sourceRef: string | undefined,
  allowNonGitFileFallback: boolean,
): ResolvedToolCatalog | null {
  const explicitRef = sourceRef?.trim();
  const dirs = resolveGitDirs(repoRoot);
  if (dirs) {
    const resolvedRef = resolveGitRefToSha(repoRoot, dirs, explicitRef);
    if (!resolvedRef) {
      return explicitRef
        ? {
            catalog: undefined,
            fingerprint: "error",
            mtimeMs: 0,
            error: `cannot resolve catalog ref ${JSON.stringify(explicitRef)} in ${repoRoot}`,
          }
        : null;
    }
    // Full commit SHAs are cached directly in shaCatalogCache, avoiding refCache churn per commit.
    if (explicitRef && HEX_SHA_RE.test(explicitRef)) {
      const catalog = readGitCatalogAtSha(repoRoot, resolvedRef.sha);
      if (!catalog) {
        return {
          catalog: undefined,
          fingerprint: "error",
          mtimeMs: 0,
          error: `cannot read ${TOOL_CATALOG_SOURCE} at ${resolvedRef.sha} in ${repoRoot}`,
        };
      }
      return { catalog, fingerprint: `git:${resolvedRef.sha}`, mtimeMs: 0 };
    }

    const cacheKey = `${repoRoot}\0${explicitRef ?? ""}`;
    const cached = refCache.get(cacheKey);
    if (cached && cached.statKey === resolvedRef.statKey) {
      return cached.result;
    }
    const catalog = readGitCatalogAtSha(repoRoot, resolvedRef.sha);
    if (!catalog) {
      return explicitRef
        ? {
            catalog: undefined,
            fingerprint: "error",
            mtimeMs: 0,
            error: `cannot read ${TOOL_CATALOG_SOURCE} at ${explicitRef} (${resolvedRef.sha}) in ${repoRoot}`,
          }
        : null;
    }
    const result: ResolvedToolCatalog = {
      catalog,
      fingerprint: `git:${resolvedRef.sha}`,
      mtimeMs: resolvedRef.mtimeMs,
    };
    setBounded(refCache, cacheKey, { statKey: resolvedRef.statKey, result });
    return result;
  }

  if (explicitRef) {
    return {
      catalog: undefined,
      fingerprint: "error",
      mtimeMs: 0,
      error: `cannot resolve catalog ref ${JSON.stringify(explicitRef)}: ${repoRoot} is not a git repository`,
    };
  }
  if (!allowNonGitFileFallback) return null;

  // Non-git directory fallback (only for explicit `marscodeRoot` callers such as test fixtures).
  const filePath = NodePath.join(repoRoot, TOOL_CATALOG_SOURCE);
  const stat = fileStatSig(filePath);
  if (!stat) return null;
  const cached = fileCatalogCache.get(filePath);
  if (cached && cached.statKey === stat.sig) return cached.result;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    if (!isCatalogObject(parsed)) return null;
    const result: ResolvedToolCatalog = {
      catalog: parsed,
      fingerprint: `file:${stat.sig}`,
      mtimeMs: stat.mtimeMs,
    };
    setBounded(fileCatalogCache, filePath, { statKey: stat.sig, result });
    return result;
  } catch {
    return null;
  }
}

/**
 * Resolves the live committed `infra/ci-host/ci-hosts.json` tool catalog from an explicit
 * `marscodeRoot` or the host's canonical `~/Dev/marscode` git checkout, falling back to the
 * bundled catalog when absent. Fails closed when an explicit `sourceRef` cannot be resolved.
 */
export function resolveLiveToolCatalog(options?: ToolCatalogOptions): ResolvedToolCatalog {
  const explicitRef = options?.sourceRef?.trim();
  if (explicitRef && !isSafeGitRef(explicitRef)) {
    return {
      catalog: undefined,
      fingerprint: "error",
      mtimeMs: 0,
      error: `invalid catalog ref ${JSON.stringify(explicitRef)}`,
    };
  }
  if (options?.marscodeRoot === null) {
    return { catalog: catalogJson, fingerprint: "bundled", mtimeMs: 0 };
  }
  const env = options?.env ?? process.env;
  const explicitRoot = options?.marscodeRoot?.trim() || null;
  const root = explicitRoot ?? resolveAmbientMarscodeRoot(env, options?.homeDir);
  if (root) {
    const live = loadLiveCatalogFromCheckout(root, explicitRef, explicitRoot !== null);
    if (live) return live;
  } else if (explicitRef) {
    return {
      catalog: undefined,
      fingerprint: "error",
      mtimeMs: 0,
      error: `cannot resolve catalog ref ${JSON.stringify(explicitRef)}: no MarsCode git checkout found`,
    };
  }
  return { catalog: catalogJson, fingerprint: "bundled", mtimeMs: 0 };
}

/** Returns the current live catalog fingerprint (`git:<sha>`, `file:...`, `bundled`, or `error`). */
export function toolCatalogFingerprint(options?: ToolCatalogOptions): string {
  return resolveLiveToolCatalog(options).fingerprint;
}

/** The tracked CI tool catalog (live committed `origin/main` when available, else bundled). */
export function trackedToolCatalog(options?: ToolCatalogOptions): unknown {
  return resolveLiveToolCatalog(options).catalog ?? catalogJson;
}

/**
 * Applies the tracked catalog to a parsed host-local manifest. A manifest that declares no
 * `toolchain` takes `toolchain` and `guards` from the catalog.
 */
export function applyToolCatalog(
  manifest: unknown,
  catalog: unknown = trackedToolCatalog(),
): ToolCatalogMerge {
  if (!isRecord(manifest) || !isRecord(catalog)) {
    return { raw: manifest, catalogApplied: false, warnings: [] };
  }
  if (manifest.toolchain !== undefined) {
    return {
      raw: manifest,
      catalogApplied: false,
      warnings: [
        `the host-local manifest declares its own toolchain, so the tracked catalog (${TOOL_CATALOG_SOURCE}) is not applied; keep only "hosts" in the host-local file`,
      ],
    };
  }
  if (manifest.guards !== undefined) {
    return {
      raw: manifest,
      catalogApplied: false,
      warnings: [
        `the host-local manifest declares guards without a toolchain; keep only "hosts" in the host-local file (${TOOL_CATALOG_SOURCE} holds both)`,
      ],
    };
  }
  if (manifest.prefix_policy !== undefined) {
    return {
      raw: manifest,
      catalogApplied: false,
      warnings: [
        `the host-local manifest declares prefix_policy without a toolchain; keep only "hosts" in the host-local file (${TOOL_CATALOG_SOURCE} holds catalog policy)`,
      ],
    };
  }
  const merged: Record<string, unknown> = {
    ...manifest,
    toolchain: catalog.toolchain,
    ...(catalog.guards !== undefined ? { guards: catalog.guards } : {}),
    ...(catalog.prefix_policy !== undefined ? { prefix_policy: catalog.prefix_policy } : {}),
  };
  if (merged.note === undefined && typeof catalog.note === "string") merged.note = catalog.note;
  return { raw: merged, catalogApplied: true, warnings: [] };
}
