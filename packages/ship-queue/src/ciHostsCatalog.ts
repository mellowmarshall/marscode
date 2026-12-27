// oxlint-disable effecttsgo/node-builtin-import -- Live git-committed CI tool catalog loader (origin/main or explicit sourceRef, never uncommitted working tree) with bundled fallback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
  /** Stable cache/invalidation key (`git:<sha>`, `file:<dev>:<ino>:<size>:<mtimeMs>`, or `bundled`). */
  readonly fingerprint: string;
  /** Last modification timestamp (ms) of the live catalog source, or 0 for bundled fallback. */
  readonly mtimeMs: number;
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

function resolveMarscodeCatalogRoot(
  env: Readonly<Record<string, string | undefined>>,
  homeDir?: string,
): string | null {
  const resolvedHome = homeDir ?? env.HOME?.trim() ?? NodeOS.homedir();
  const candidates = [
    env.MARSCODE_ROOT?.trim(),
    NodePath.join(resolvedHome, "Dev", "marscode"),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (
      NodeFS.existsSync(NodePath.join(dir, ".git")) ||
      NodeFS.existsSync(NodePath.join(dir, TOOL_CATALOG_SOURCE))
    ) {
      return dir;
    }
  }
  return null;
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
): {
  readonly sha: string;
  readonly mtimeMs: number;
} | null {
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
      if (sym?.[1]) {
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
    ["-C", repoRoot, "show", `${sha}:${TOOL_CATALOG_SOURCE}`],
    { encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER },
  );
  if (show.status !== 0 || !show.stdout) return null;
  try {
    const parsed = JSON.parse(show.stdout) as unknown;
    if (!isCatalogObject(parsed)) return null;
    if (shaCatalogCache.size >= MAX_CACHED_SHAS) {
      const oldest = shaCatalogCache.keys().next().value;
      if (oldest !== undefined) shaCatalogCache.delete(oldest);
    }
    shaCatalogCache.set(cacheKey, parsed);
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
    if (trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) return null;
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
  sourceRef?: string,
): ResolvedToolCatalog | null {
  const dirs = resolveGitDirs(repoRoot);
  if (dirs) {
    const cacheKey = `${repoRoot}\0${sourceRef?.trim() ?? ""}`;
    const resolvedRef = resolveGitRefToSha(repoRoot, dirs, sourceRef);
    if (!resolvedRef) return null;
    const cached = refCache.get(cacheKey);
    if (cached && cached.statKey === resolvedRef.statKey) {
      return cached.result;
    }
    const catalog = readGitCatalogAtSha(repoRoot, resolvedRef.sha);
    if (!catalog) return null;
    const result: ResolvedToolCatalog = {
      catalog,
      fingerprint: `git:${resolvedRef.sha}`,
      mtimeMs: resolvedRef.mtimeMs,
    };
    refCache.set(cacheKey, { statKey: resolvedRef.statKey, result });
    return result;
  }

  // Non-git directory fallback (used by isolated test fixtures without `.git`).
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
    fileCatalogCache.set(filePath, { statKey: stat.sig, result });
    return result;
  } catch {
    return null;
  }
}

/**
 * Resolves the live committed `infra/ci-host/ci-hosts.json` tool catalog from `marscodeRoot`
 * (or auto-discovered `MARSCODE_ROOT` / `~/Dev/marscode`), falling back to the bundled catalog.
 */
export function resolveLiveToolCatalog(options?: ToolCatalogOptions): ResolvedToolCatalog {
  if (options?.marscodeRoot === null) {
    return { catalog: catalogJson, fingerprint: "bundled", mtimeMs: 0 };
  }
  const env = options?.env ?? process.env;
  const root = options?.marscodeRoot?.trim() || resolveMarscodeCatalogRoot(env, options?.homeDir);
  if (root) {
    const live = loadLiveCatalogFromCheckout(root, options?.sourceRef);
    if (live) return live;
  }
  return { catalog: catalogJson, fingerprint: "bundled", mtimeMs: 0 };
}

/** Returns the current live catalog fingerprint (`git:<sha>`, `file:...`, or `bundled`). */
export function toolCatalogFingerprint(options?: ToolCatalogOptions): string {
  return resolveLiveToolCatalog(options).fingerprint;
}

/** The tracked CI tool catalog (live committed `origin/main` when available, else bundled). */
export function trackedToolCatalog(options?: ToolCatalogOptions): unknown {
  return resolveLiveToolCatalog(options).catalog;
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
