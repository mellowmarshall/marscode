// @effect-diagnostics nodeBuiltinImport:off - Per-repo dependency gate exceptions from exceptions.json and host-guards exemptRepos.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { loadHostConfig } from "@t3tools/host-guards/host-config";

import { normalizeDepRepoKey } from "./depsEcosystems.ts";

const MAX_EXCEPTIONS_BYTES = 512 * 1024;

export interface DepsExceptionOptions {
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
  readonly exemptRepos?: ReadonlySet<string> | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readTruthyReason(value: unknown, fallback: string): string | null {
  if (value === true) return fallback;
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

export function depRepoCandidateKeys(repo: string): ReadonlySet<string> {
  const out = new Set<string>();
  const trimmed = repo.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return out;
  const lower = trimmed.toLowerCase();
  out.add(lower);
  const normalized = normalizeDepRepoKey(trimmed).toLowerCase();
  if (normalized) out.add(normalized);

  const slash = lower.indexOf("/");
  if (slash > 0 && slash < lower.length - 1) {
    const owner = lower.slice(0, slash);
    const name = lower.slice(slash + 1).replace(/\.git$/, "");
    if (name && !name.includes("/")) {
      out.add(name);
      out.add(`${owner}/${name}`);
      out.add(`${owner}_${name}`);
    }
    return out;
  }

  const underscore = normalized.indexOf("_");
  if (underscore > 0 && underscore < normalized.length - 1) {
    const owner = normalized.slice(0, underscore);
    const name = normalized.slice(underscore + 1);
    if (name) {
      out.add(name);
      out.add(`${owner}/${name}`);
    }
  }
  return out;
}

function candidateExceptionsPaths(options?: DepsExceptionOptions): ReadonlyArray<string> {
  if (options?.exceptionsPaths) return options.exceptionsPaths;
  const env = options?.env ?? process.env;
  const testOverride = env.DEVTOOLS_EXCEPTIONS?.trim();
  if (env.HOST_GUARDS_TEST && testOverride) return [testOverride];
  const home = NodeOS.homedir();
  return [
    NodePath.join(home, ".local", "lib", "exceptions.json"),
    NodePath.join(home, ".local", "lib", "host-guards", "exceptions.json"),
  ];
}

function readExceptionsDoc(paths: ReadonlyArray<string>): Record<string, unknown> | null {
  for (const candidate of paths) {
    try {
      const st = NodeFS.lstatSync(candidate);
      if (!st.isFile() || st.isSymbolicLink() || st.size === 0 || st.size > MAX_EXCEPTIONS_BYTES) {
        continue;
      }
      const parsed = JSON.parse(NodeFS.readFileSync(candidate, "utf8")) as unknown;
      if (isPlainRecord(parsed)) return parsed;
    } catch {
      continue;
    }
  }
  return null;
}

function entryDepsReason(entry: unknown): string | null {
  if (!isPlainRecord(entry)) return null;
  return (
    readTruthyReason(entry.dependencies, "exempt") ??
    readTruthyReason(entry.guards, "guards_exempt")
  );
}

/**
 * Returns the owner-configured dependency exception reason when `repo` is exempt from Renovate
 * dependency scanning and merge holds via `exceptions.json` (`dependencies` or `guards`) or
 * `host-guards.json` (`exemptRepos`), or `null` when enforced.
 */
export function resolveDepsException(repo: string, options?: DepsExceptionOptions): string | null {
  const candidates = depRepoCandidateKeys(repo);
  if (candidates.size === 0) return null;

  const exemptRepos = options?.exemptRepos ?? loadHostConfig().exemptRepos;
  for (const key of candidates) {
    if (exemptRepos.has(key)) return "exempt_repos";
  }

  const doc = readExceptionsDoc(candidateExceptionsPaths(options));
  const repos = doc && isPlainRecord(doc.repos) ? doc.repos : null;
  if (!repos) return null;

  let wildcardReason: string | null = null;
  for (const [rawKey, entry] of Object.entries(repos)) {
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    const reason = entryDepsReason(entry);
    if (!reason) continue;
    if (key === "*") {
      wildcardReason = reason;
      continue;
    }
    if (candidates.has(key)) return reason;
  }
  return wildcardReason;
}

export function isDepsExemptRepo(repo: string, options?: DepsExceptionOptions): boolean {
  return resolveDepsException(repo, options) !== null;
}
