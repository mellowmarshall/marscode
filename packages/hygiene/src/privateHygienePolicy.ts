// oxlint-disable effecttsgo/node-builtin-import -- Symlink-safe reader for per-repo private hygiene opt-in in exceptions.json.
/**
 * Reads owner-configured `hygiene` opt-in entries from `~/.local/lib/exceptions.json`.
 * Public repositories (and unknown visibility) always enforce PLAYBOOK §16 hygiene regardless of
 * this file; private repositories opt in per repo (or via `*`) when slated to go public later.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const MAX_EXCEPTIONS_BYTES = 512 * 1024;
const DISABLED_VALUES = new Set(["off", "exempt", "false", "disabled", "none"]);

export interface PrivateHygienePolicyOptions {
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Programmatic test-only flag allowing `HOST_GUARDS_TEST` + `DEVTOOLS_EXCEPTIONS`. Never enabled in production. */
  readonly allowEnvOverride?: boolean | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalHomeDir(): string {
  try {
    const dir = NodeOS.userInfo().homedir;
    if (dir && dir.trim()) return dir.trim();
  } catch {
    // Fall back to NodeOS.homedir when passwd lookup is unavailable.
  }
  return NodeOS.homedir();
}

export function parseHygieneSetting(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return null;
    return !DISABLED_VALUES.has(trimmed);
  }
  return null;
}

export function repoHygieneKeys(repo: string): {
  readonly full: string | null;
  readonly name: string | null;
} {
  const trimmed = repo.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return { full: null, name: null };
  const lower = trimmed.toLowerCase().replace(/\.git$/, "");
  const slash = lower.indexOf("/");
  if (slash > 0 && slash < lower.length - 1) {
    const owner = lower.slice(0, slash);
    const name = lower.slice(slash + 1);
    if (name && !name.includes("/")) {
      return { full: `${owner}/${name}`, name };
    }
  }
  return { full: lower, name: lower };
}

function candidateExceptionsPaths(options?: PrivateHygienePolicyOptions): ReadonlyArray<string> {
  if (options?.exceptionsPaths) return options.exceptionsPaths;
  if (options?.allowEnvOverride === true) {
    const env = options.env ?? process.env;
    const testOverride = env.DEVTOOLS_EXCEPTIONS?.trim();
    if (env.HOST_GUARDS_TEST && testOverride) return [testOverride];
  }
  const home = canonicalHomeDir();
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

/**
 * Returns `true` when the owner opted private repository `repo` into full PLAYBOOK §16 public
 * hygiene via `exceptions.json` (`hygiene: "enforced"`). Precedence: exact `owner/repo` > bare
 * `repo` > `*`. Defaults to `false`.
 */
export function isPrivateRepoHygieneEnforced(
  repo: string,
  options?: PrivateHygienePolicyOptions,
): boolean {
  const keys = repoHygieneKeys(repo);
  if (!keys.full && !keys.name) return false;
  const doc = readExceptionsDoc(candidateExceptionsPaths(options));
  const repos = doc && isPlainRecord(doc.repos) ? doc.repos : null;
  if (!repos) return false;

  let fullVal: boolean | null = null;
  let nameVal: boolean | null = null;
  let wildcardVal: boolean | null = null;

  for (const [rawKey, entry] of Object.entries(repos)) {
    if (!isPlainRecord(entry)) continue;
    const setting = parseHygieneSetting(entry.hygiene);
    if (setting === null) continue;
    const key = rawKey
      .trim()
      .toLowerCase()
      .replace(/\.git$/, "");
    if (!key) continue;
    if (key === "*") {
      wildcardVal = setting;
    } else if (keys.full && key === keys.full) {
      fullVal = setting;
    } else if (keys.name && key === keys.name) {
      nameVal = setting;
    }
  }

  if (fullVal !== null) return fullVal;
  if (nameVal !== null) return nameVal;
  return wildcardVal ?? false;
}
