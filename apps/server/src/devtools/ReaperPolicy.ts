// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { MIN_AGE_DAYS, normalizeAgeDays, type ReaperPolicyRule } from "./ReaperPolicyToml.ts";
import {
  dataProposalRefusal,
  gitRuleRefusal,
  hasChildGitCheckout,
  isCacheDirName,
  isTmpOrCacheName,
  type GitTracksFiles,
} from "./ReaperRulePathChecks.ts";

export interface ReaperPolicyDocument {
  readonly policyPath: string;
  readonly rules: ReadonlyArray<ReaperPolicyRule>;
  readonly protectedHistoryRoots: ReadonlyArray<string>;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function defaultReaperPolicyPath(homeDir: string = NodeOS.homedir()): string {
  return NodePath.join(homeDir, ".config", "reaper", "policy.toml");
}

function normalizePosixPath(raw: string, homeDir: string = NodeOS.homedir()): string {
  const trimmed = raw.trim();
  const expanded =
    trimmed.startsWith("~/") || trimmed === "~"
      ? NodePath.join(homeDir, trimmed.slice(1))
      : trimmed;
  const resolved = NodePath.resolve(expanded);
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

export function resolveCanonicalPath(raw: string, homeDir: string = NodeOS.homedir()): string {
  const normalized = normalizePosixPath(raw, homeDir);
  const tail: string[] = [];
  let cursor = normalized;
  while (true) {
    try {
      const real = NodeFS.realpathSync(cursor);
      const joined = tail.length > 0 ? NodePath.join(real, ...tail.toReversed()) : real;
      return joined.length > 1 ? joined.replace(/\/+$/, "") : joined;
    } catch {
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) return normalized;
      tail.push(NodePath.basename(cursor));
      cursor = parent;
    }
  }
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

interface ProtectedCiToolRoot {
  readonly name: string;
  readonly target: string;
}

function isBroadProtectedTarget(target: string, ciRoot: string, canonicalHome: string): boolean {
  if (target === "/" || pathsOverlap(ciRoot, target)) return true;
  const broadRoots = [
    canonicalHome,
    NodePath.join(canonicalHome, "Dev"),
    "/data",
    "/data/Dev",
    "/tmp",
    "/var/tmp",
    "/usr",
    "/usr/bin",
    "/usr/local",
    "/usr/local/bin",
    "/bin",
    "/opt",
  ].map((p) => resolveCanonicalPath(p, canonicalHome));
  return broadRoots.includes(target);
}

function collectProtectedCiToolRoots(canonicalHome: string): {
  readonly ciRoot: string;
  readonly linkedTargets: ReadonlyArray<ProtectedCiToolRoot>;
} {
  const ciRoot = resolveCanonicalPath(
    NodePath.join(canonicalHome, ".local", "share", "ship-queue-ci"),
    canonicalHome,
  );
  const linkedTargets: ProtectedCiToolRoot[] = [];
  const seen = new Set<string>();
  for (const scanDir of [ciRoot, NodePath.join(ciRoot, "bin")]) {
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(scanDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isSymbolicLink()) continue;
      const linkPath = NodePath.join(scanDir, entry.name);
      let target: string;
      try {
        const rawTarget = NodeFS.readlinkSync(linkPath);
        const resolved = NodePath.isAbsolute(rawTarget)
          ? rawTarget
          : NodePath.resolve(scanDir, rawTarget);
        target = resolveCanonicalPath(resolved, canonicalHome);
      } catch {
        continue;
      }
      if (seen.has(target) || isBroadProtectedTarget(target, ciRoot, canonicalHome)) continue;
      seen.add(target);
      linkedTargets.push({ name: entry.name, target });
    }
  }
  return { ciRoot, linkedTargets };
}

function ciToolRuntimeRefusal(
  canonicalPath: string,
  protectedCi: {
    readonly ciRoot: string;
    readonly linkedTargets: ReadonlyArray<ProtectedCiToolRoot>;
  },
): string | null {
  if (pathsOverlap(canonicalPath, protectedCi.ciRoot)) {
    return `Refusing cleanup rule overlapping installed CI tool runtime directory ${protectedCi.ciRoot}: ${canonicalPath}`;
  }
  for (const { name, target } of protectedCi.linkedTargets) {
    if (pathsOverlap(canonicalPath, target)) {
      return `Refusing cleanup rule overlapping installed CI tool runtime ${name} (${target}): ${canonicalPath}`;
    }
  }
  return null;
}

function isRelativeSubpath(root: string, candidate: string, minDepth: number): boolean {
  const rel = NodePath.relative(root, candidate);
  if (!rel || rel.startsWith("..") || NodePath.isAbsolute(rel)) return false;
  return rel.split(NodePath.sep).filter(Boolean).length >= minDepth;
}

function isAllowedHomeCache(canonicalPath: string, canonicalHome: string): boolean {
  const cacheExactOrSub = [
    NodePath.join(canonicalHome, ".npm", "_cacache"),
    NodePath.join(canonicalHome, ".cargo", "registry"),
    NodePath.join(canonicalHome, ".cargo", "git"),
    NodePath.join(canonicalHome, ".pnpm-store"),
    NodePath.join(canonicalHome, ".gradle", "caches"),
    NodePath.join(canonicalHome, ".triton", "cache"),
    NodePath.join(canonicalHome, ".local", "share", "Trash"),
  ].map((p) => resolveCanonicalPath(p, canonicalHome));
  if (
    cacheExactOrSub.some((r) => canonicalPath === r || isRelativeSubpath(r, canonicalPath, 1)) ||
    isRelativeSubpath(
      resolveCanonicalPath(NodePath.join(canonicalHome, ".cache"), canonicalHome),
      canonicalPath,
      1,
    )
  ) {
    return true;
  }
  const localState = resolveCanonicalPath(
    NodePath.join(canonicalHome, ".local", "state"),
    canonicalHome,
  );
  if (isRelativeSubpath(localState, canonicalPath, 2)) {
    const relSegments = NodePath.relative(localState, canonicalPath).split(NodePath.sep);
    if (relSegments[1] === "cache" || relSegments[1] === "caches") return true;
  }
  const localShare = resolveCanonicalPath(
    NodePath.join(canonicalHome, ".local", "share"),
    canonicalHome,
  );
  if (isRelativeSubpath(localShare, canonicalPath, 2)) {
    const relSegments = NodePath.relative(localShare, canonicalPath).split(NodePath.sep);
    const last = relSegments[relSegments.length - 1]!;
    if (relSegments[0] !== "keyrings" && isCacheDirName(last)) return true;
  }
  return false;
}

async function checkAllowedReaperPath(
  canonicalPath: string,
  canonicalHome: string,
  tracksFiles: GitTracksFiles,
  protectedCi = collectProtectedCiToolRoots(canonicalHome),
): Promise<string | null> {
  const ciToolRefusal = ciToolRuntimeRefusal(canonicalPath, protectedCi);
  if (ciToolRefusal) return ciToolRefusal;
  const allowedHomeCache =
    isRelativeSubpath(canonicalHome, canonicalPath, 1) &&
    isAllowedHomeCache(canonicalPath, canonicalHome);
  const gitRefusal = await gitRuleRefusal(
    canonicalPath,
    tracksFiles,
    allowedHomeCache ? { allowUntrackedCheckoutRoot: canonicalHome } : undefined,
  );
  if (gitRefusal) return gitRefusal;
  if (canonicalPath === canonicalHome || isRelativeSubpath(canonicalHome, canonicalPath, 1)) {
    if (
      allowedHomeCache ||
      isRelativeSubpath(
        resolveCanonicalPath(NodePath.join(canonicalHome, "Dev"), canonicalHome),
        canonicalPath,
        2,
      )
    ) {
      return null;
    }
    return `Refusing cleanup rule inside $HOME outside allowed cache/Dev subpaths: ${canonicalPath}`;
  }
  if (
    [
      resolveCanonicalPath("/tmp", canonicalHome),
      resolveCanonicalPath("/var/tmp", canonicalHome),
    ].some((r) => isRelativeSubpath(r, canonicalPath, 1))
  ) {
    return null;
  }
  const dataDevRoot = resolveCanonicalPath("/data/Dev", canonicalHome);
  if (canonicalPath === dataDevRoot || isRelativeSubpath(dataDevRoot, canonicalPath, 1)) {
    if (isRelativeSubpath(dataDevRoot, canonicalPath, 2)) return null;
    const base = NodePath.basename(canonicalPath);
    const matchingHomeRepo = NodePath.join(canonicalHome, "Dev", base);
    if (
      isRelativeSubpath(dataDevRoot, canonicalPath, 1) &&
      isTmpOrCacheName(base) &&
      !NodeFS.existsSync(matchingHomeRepo) &&
      !hasChildGitCheckout(canonicalPath)
    ) {
      return null;
    }
    return `Refusing repository root cleanup rule (target a subdirectory inside the repo): ${canonicalPath}`;
  }
  const dataRoot = resolveCanonicalPath("/data", canonicalHome);
  if (
    isRelativeSubpath(dataRoot, canonicalPath, 2) ||
    (isRelativeSubpath(dataRoot, canonicalPath, 1) &&
      (NodePath.basename(canonicalPath) === "cache" ||
        NodePath.basename(canonicalPath) === "caches") &&
      !hasChildGitCheckout(canonicalPath))
  ) {
    return null;
  }
  return `Refusing cleanup rule outside allowed roots (/tmp/*, /var/tmp/*, ~/.cache/*, /data/*/*, ~/Dev/*/*): ${canonicalPath}`;
}

export function sweepTimeRuleRefusal(
  canonicalPath: string,
  homeDir: string,
  tracksFiles: GitTracksFiles,
): Promise<string | null> {
  return checkAllowedReaperPath(canonicalPath, resolveCanonicalPath(homeDir, homeDir), tracksFiles);
}

export async function validateReaperPolicyRules(
  rules: ReadonlyArray<ReaperPolicyRule>,
  protectedHistoryRoots: ReadonlyArray<string>,
  homeDir: string,
  tracksFiles: GitTracksFiles,
  options: { readonly agentProposal?: boolean } = {},
): Promise<
  | { readonly ok: true; readonly rules: ReadonlyArray<ReaperPolicyRule> }
  | { readonly ok: false; readonly error: string }
> {
  const canonicalHome = resolveCanonicalPath(homeDir, homeDir);
  const protectedCi = collectProtectedCiToolRoots(canonicalHome);
  const dataRoot = resolveCanonicalPath("/data", canonicalHome);
  const canonicalProtected = protectedHistoryRoots.map((root) => ({
    raw: root,
    canonical: resolveCanonicalPath(root, homeDir),
  }));
  const seen = new Set<string>();
  const cleaned: ReaperPolicyRule[] = [];

  for (const raw of rules) {
    const trimmed = raw.path.trim();
    if (!trimmed || (!trimmed.startsWith("/") && !trimmed.startsWith("~/"))) {
      return { ok: false, error: `Cleanup rule path must be absolute: "${trimmed || "(empty)"}"` };
    }
    if (CONTROL_CHAR_RE.test(trimmed)) {
      return { ok: false, error: "Cleanup rule path contains invalid control characters" };
    }
    const normalized = normalizePosixPath(trimmed, homeDir);
    try {
      const stat = NodeFS.lstatSync(normalized);
      if (stat.isSymbolicLink()) {
        return { ok: false, error: `Refusing symlink cleanup rule path: ${normalized}` };
      }
      if (!stat.isDirectory()) {
        return { ok: false, error: `Cleanup rule path must be a directory: ${normalized}` };
      }
    } catch {
      // Missing path is checked via canonical ancestor rules below.
    }
    const canonical = resolveCanonicalPath(trimmed, homeDir);
    const disallowedReason =
      (await checkAllowedReaperPath(canonical, canonicalHome, tracksFiles, protectedCi)) ??
      (options.agentProposal ? dataProposalRefusal(canonical, { canonicalHome, dataRoot }) : null);
    if (disallowedReason) {
      return { ok: false, error: disallowedReason };
    }
    for (const root of canonicalProtected) {
      if (pathsOverlap(canonical, root.canonical)) {
        return {
          ok: false,
          error: `Cleanup rule "${canonical}" overlaps hard-protected T3 history path "${root.raw}"`,
        };
      }
    }
    if (seen.has(canonical)) {
      return { ok: false, error: `Duplicate cleanup rule path: ${canonical}` };
    }
    seen.add(canonical);
    const maxAgeDays = Number(raw.maxAgeDays);
    const keepLatest = Number(raw.keepLatest);
    if (!Number.isFinite(maxAgeDays) || maxAgeDays < MIN_AGE_DAYS || maxAgeDays > 3650) {
      return {
        ok: false,
        error: `maxAgeDays out of range (${MIN_AGE_DAYS}..3650) for ${canonical}`,
      };
    }
    if (!Number.isFinite(keepLatest) || keepLatest < 0 || keepLatest > 1000) {
      return { ok: false, error: `keepLatest out of range (0..1000) for ${canonical}` };
    }
    cleaned.push({
      path: canonical,
      maxAgeDays: normalizeAgeDays(maxAgeDays),
      keepLatest: Math.round(keepLatest),
      enabled: raw.enabled === true,
    });
  }
  return { ok: true, rules: cleaned };
}
