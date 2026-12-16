// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Symlink-safe reading and atomic writing for ~/.local/lib/exceptions.json.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { canonicalConfigHomeDir } from "@t3tools/guard-protocol/config-home";
import { resolveCanonicalPlaybookSections } from "@t3tools/playbook/bypass";

import { readRegularFileRange } from "./GuardAuditFiles.ts";

const MAX_EXCEPTIONS_READ_BYTES = 512 * 1024;
const EXCEPTIONS_CACHE_MAX_ENTRIES = 16;
const EXCEPTIONS_CACHE_SETTLE_MS = 1_000;
const MAX_SLUG_LEN = 128;

interface CachedExceptionsEntry {
  readonly signature: string;
  readonly entries: unknown;
}

const exceptionsFileCache = new Map<string, CachedExceptionsEntry>();
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/;
const PLAYBOOK_KEY_RE = /^(?:\*|[A-Za-z0-9§._ -]+(?:\/[A-Za-z0-9._ -]+)?)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface ExceptionToggleInput {
  readonly repo: string;
  readonly scope: "guards" | "playbook" | "dependencies" | "hygiene";
  readonly key: string;
  readonly enabled: boolean;
}

export type ExceptionToggleWriteResult =
  | { readonly ok: true; readonly path: string; readonly entries: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly error: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exceptionsCandidates(
  exceptionsPathsOverride?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (exceptionsPathsOverride && exceptionsPathsOverride.length > 0) {
    return exceptionsPathsOverride;
  }
  const home = canonicalConfigHomeDir();
  return [
    NodePath.join(home, ".local", "lib", "exceptions.json"),
    NodePath.join(home, ".local", "lib", "host-guards", "exceptions.json"),
  ];
}

function isExceptionsStatSettled(st: NodeFS.Stats, nowMs: number): boolean {
  return (
    Math.abs(nowMs - st.mtimeMs) >= EXCEPTIONS_CACHE_SETTLE_MS &&
    Math.abs(nowMs - st.ctimeMs) >= EXCEPTIONS_CACHE_SETTLE_MS
  );
}

function exceptionsStatSignature(st: NodeFS.Stats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

export function readExceptionsFile(
  exceptionsPathsOverride?: ReadonlyArray<string>,
  options?: { readonly force?: boolean | undefined },
): {
  readonly path: string | null;
  readonly entries: unknown;
} {
  const force = options?.force === true;
  for (const candidate of exceptionsCandidates(exceptionsPathsOverride)) {
    if (!force) {
      try {
        const st = NodeFS.lstatSync(candidate);
        if (
          !st.isFile() ||
          st.isSymbolicLink() ||
          st.size === 0 ||
          st.size > MAX_EXCEPTIONS_READ_BYTES
        ) {
          exceptionsFileCache.delete(candidate);
          continue;
        }
        if (isExceptionsStatSettled(st, Date.now())) {
          const sig = exceptionsStatSignature(st);
          const cached = exceptionsFileCache.get(candidate);
          if (cached && cached.signature === sig) {
            return { path: candidate, entries: cached.entries };
          }
        }
      } catch {
        exceptionsFileCache.delete(candidate);
        continue;
      }
    }
    const res = readRegularFileRange(candidate, MAX_EXCEPTIONS_READ_BYTES, "head");
    if (!res || !res.text.trim()) {
      exceptionsFileCache.delete(candidate);
      continue;
    }
    try {
      const parsed = JSON.parse(res.text) as unknown;
      if (isExceptionsStatSettled(res.stat, Date.now())) {
        if (
          exceptionsFileCache.size >= EXCEPTIONS_CACHE_MAX_ENTRIES &&
          !exceptionsFileCache.has(candidate)
        ) {
          const oldest = exceptionsFileCache.keys().next().value;
          if (oldest !== undefined) exceptionsFileCache.delete(oldest);
        }
        exceptionsFileCache.set(candidate, {
          signature: exceptionsStatSignature(res.stat),
          entries: parsed,
        });
      } else {
        exceptionsFileCache.delete(candidate);
      }
      return { path: candidate, entries: parsed };
    } catch {
      exceptionsFileCache.delete(candidate);
      return { path: candidate, entries: null };
    }
  }
  return { path: null, entries: null };
}

export function validateExceptionToggleInput(
  body: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly value: ExceptionToggleInput }
  | { readonly ok: false; readonly error: string } {
  const rawRepo = typeof body.repo === "string" ? body.repo.trim() : "";
  if (
    !rawRepo ||
    rawRepo.length > MAX_SLUG_LEN ||
    FORBIDDEN_KEYS.has(rawRepo) ||
    rawRepo.includes("..") ||
    (rawRepo !== "*" && !REPO_SLUG_RE.test(rawRepo))
  ) {
    return { ok: false, error: "Invalid repo name" };
  }

  const scope = body.scope;
  if (
    scope !== "guards" &&
    scope !== "playbook" &&
    scope !== "dependencies" &&
    scope !== "hygiene"
  ) {
    return { ok: false, error: "scope must be 'guards', 'dependencies', 'hygiene', or 'playbook'" };
  }

  if (typeof body.enabled !== "boolean") {
    return { ok: false, error: "enabled must be a boolean" };
  }

  if (scope === "guards" || scope === "dependencies" || scope === "hygiene") {
    const rawKey = typeof body.key === "string" ? body.key.trim() : "";
    if (rawKey && rawKey !== scope) {
      return {
        ok: false,
        error: `key must be '${scope}' or omitted when scope is '${scope}'`,
      };
    }
    return {
      ok: true,
      value: { repo: rawRepo, scope, key: scope, enabled: body.enabled },
    };
  }

  const rawKey = typeof body.key === "string" ? body.key.trim() : "";
  if (
    !rawKey ||
    rawKey.length > MAX_SLUG_LEN ||
    FORBIDDEN_KEYS.has(rawKey) ||
    CONTROL_CHAR_RE.test(rawKey)
  ) {
    return { ok: false, error: "Invalid playbook exception key" };
  }
  // Strict charset on enable; on disable allow removing pre-existing keys with punctuation (e.g. parentheses/colons).
  if (body.enabled && !PLAYBOOK_KEY_RE.test(rawKey)) {
    return { ok: false, error: "Invalid playbook exception key" };
  }
  return {
    ok: true,
    value: { repo: rawRepo, scope: "playbook", key: rawKey, enabled: body.enabled },
  };
}

function copySafeRecord(
  input: Readonly<Record<string, unknown>>,
  dropKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (FORBIDDEN_KEYS.has(k) || dropKeys.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function applyPlaybookToggle(
  existingPlaybook: Record<string, unknown>,
  key: string,
  enabled: boolean,
): void {
  const targetSections = resolveCanonicalPlaybookSections(key);
  const keyLower = key.toLowerCase();

  if (enabled) {
    if (targetSections.length === 1 && targetSections[0] !== "*") {
      const canonical = targetSections[0]!;
      for (const existingKey of Object.keys(existingPlaybook)) {
        const resolved = resolveCanonicalPlaybookSections(existingKey);
        if (resolved.length === 1 && resolved[0] === canonical) {
          delete existingPlaybook[existingKey];
        }
      }
      existingPlaybook[canonical] = "waived";
      return;
    }
    existingPlaybook[key] = "waived";
    return;
  }

  // Disabling: remove exact/case-insensitive match AND any alias/numeric key resolving to the same canonical section.
  if (key in existingPlaybook) {
    delete existingPlaybook[key];
  } else {
    const matched = Object.keys(existingPlaybook).find((k) => k.toLowerCase() === keyLower);
    if (matched) delete existingPlaybook[matched];
  }

  if (targetSections.length === 1 && targetSections[0] === "*") {
    for (const existingKey of Object.keys(existingPlaybook)) {
      const resolved = resolveCanonicalPlaybookSections(existingKey);
      if (resolved.length === 1 && resolved[0] === "*") {
        delete existingPlaybook[existingKey];
      }
    }
    return;
  }

  if (targetSections.length === 1) {
    const canonical = targetSections[0]!;
    for (const existingKey of Object.keys(existingPlaybook)) {
      const resolved = resolveCanonicalPlaybookSections(existingKey);
      if (resolved.length === 1 && resolved[0] === canonical) {
        delete existingPlaybook[existingKey];
      } else if (resolved.length > 1 && resolved.includes(canonical)) {
        // Multi-section numeric key (e.g. "1"/"§1" covering ratchet + contracts): split into the remaining sibling keys.
        const prevVal = existingPlaybook[existingKey];
        delete existingPlaybook[existingKey];
        for (const sibling of resolved) {
          if (sibling !== canonical && !(sibling in existingPlaybook)) {
            existingPlaybook[sibling] =
              typeof prevVal === "string" && prevVal.trim() ? prevVal.trim() : "waived";
          }
        }
      }
    }
  }
}

export function toggleExceptionInFile(
  input: ExceptionToggleInput,
  exceptionsPathsOverride?: ReadonlyArray<string>,
): ExceptionToggleWriteResult {
  const candidates = exceptionsCandidates(exceptionsPathsOverride);
  const targetPath = candidates[0]!;
  const parentDir = NodePath.dirname(targetPath);

  try {
    const parentStat = NodeFS.lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return { ok: false, status: 400, error: "Refusing to write inside symlink or non-directory" };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, status: 500, error: "Unable to inspect exceptions directory" };
    }
  }

  let existingDoc: Record<string, unknown> = {};
  let fileMode = 0o644;
  let primaryHasContent = false;
  try {
    const stat = NodeFS.lstatSync(targetPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {
        ok: false,
        status: 400,
        error: "Refusing to modify symlink or non-regular exceptions file",
      };
    }
    // Preserve narrower modes (e.g. 0o600) while never leaving exceptions.json group/world-writable.
    fileMode = stat.mode & 0o644 || 0o600;
    const res = readRegularFileRange(targetPath, MAX_EXCEPTIONS_READ_BYTES, "head");
    if (!res) {
      return {
        ok: false,
        status: 400,
        error: "Refusing to read oversized or inaccessible exceptions file",
      };
    }
    if (res.text.trim()) {
      try {
        const parsed = JSON.parse(res.text) as unknown;
        if (!isPlainRecord(parsed)) {
          return {
            ok: false,
            status: 400,
            error: "Existing exceptions.json must be a JSON object",
          };
        }
        existingDoc = parsed;
        primaryHasContent = true;
      } catch {
        return {
          ok: false,
          status: 400,
          error: "Existing exceptions.json contains malformed JSON",
        };
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, status: 500, error: "Unable to inspect exceptions file" };
    }
  }

  // If primary file is absent or empty, seed from the same fallback candidate that GET reads so waivers are never lost.
  if (!primaryHasContent && candidates.length > 1) {
    const fallback = readExceptionsFile(candidates.slice(1));
    if (isPlainRecord(fallback.entries)) {
      existingDoc = fallback.entries;
    }
  }

  const nextDoc = copySafeRecord(existingDoc, new Set(["_doc", "repos"]));
  const rawRepos = isPlainRecord(existingDoc.repos) ? existingDoc.repos : {};
  const nextRepos: Record<string, unknown> = copySafeRecord(rawRepos, new Set());

  const targetLower = input.repo.toLowerCase();
  const matchedRepoKey =
    Object.keys(nextRepos).find((k) => k === input.repo) ??
    Object.keys(nextRepos).find((k) => k.toLowerCase() === targetLower) ??
    input.repo;

  const existingEntry = isPlainRecord(nextRepos[matchedRepoKey])
    ? copySafeRecord(nextRepos[matchedRepoKey] as Record<string, unknown>, new Set(["_doc"]))
    : {};

  if (input.scope === "guards" || input.scope === "dependencies") {
    if (input.enabled) {
      existingEntry[input.scope] = "exempt";
    } else {
      delete existingEntry[input.scope];
    }
  } else if (input.scope === "hygiene") {
    if (input.enabled) {
      existingEntry.hygiene = "enforced";
    } else {
      delete existingEntry.hygiene;
    }
  } else {
    const existingPlaybook = isPlainRecord(existingEntry.playbook)
      ? copySafeRecord(existingEntry.playbook as Record<string, unknown>, new Set(["_doc"]))
      : {};
    applyPlaybookToggle(existingPlaybook, input.key, input.enabled);
    if (Object.keys(existingPlaybook).length === 0) {
      delete existingEntry.playbook;
    } else {
      existingEntry.playbook = existingPlaybook;
    }
  }

  if (Object.keys(existingEntry).length === 0) {
    delete nextRepos[matchedRepoKey];
  } else {
    nextRepos[matchedRepoKey] = existingEntry;
  }

  nextDoc.repos = nextRepos;

  const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`;
  let tmpPath: string | null = null;
  try {
    NodeFS.mkdirSync(parentDir, { recursive: true, mode: 0o755 });
    try {
      const recheck = NodeFS.lstatSync(targetPath);
      if (recheck.isSymbolicLink() || !recheck.isFile()) {
        return {
          ok: false,
          status: 400,
          error: "Refusing to modify symlink or non-regular exceptions file",
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
    tmpPath = `${targetPath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
    const flags =
      NodeFS.constants.O_CREAT |
      NodeFS.constants.O_EXCL |
      NodeFS.constants.O_WRONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0);
    const fd = NodeFS.openSync(tmpPath, flags, fileMode);
    try {
      NodeFS.writeSync(fd, serialized, undefined, "utf8");
      NodeFS.fchmodSync(fd, fileMode);
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.renameSync(tmpPath, targetPath);
    tmpPath = null;
    exceptionsFileCache.delete(targetPath);
    return { ok: true, path: targetPath, entries: nextDoc };
  } catch (err) {
    if (tmpPath) {
      try {
        NodeFS.unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup
      }
    }
    return {
      ok: false,
      status: 500,
      error: err instanceof Error ? err.message : "Failed to write exceptions.json",
    };
  }
}
