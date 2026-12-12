// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- The one loader for MarsCode's host config files in ~/.local/lib/marscode, with the one-time copy from the retired queue's folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/**
 * MarsCode's host config files. They live in `~/.local/lib/marscode/`, next to
 * `host-guards.json`. The retired bash queue kept them in `~/.local/lib/ship-queue/`.
 */
export type MarscodeConfigFile = "ci-hosts.json" | "host-config.json";

const MARSCODE_CONFIG_FILES: ReadonlyArray<MarscodeConfigFile> = [
  "ci-hosts.json",
  "host-config.json",
];

const CONFIG_REL_DIR = [".local", "lib", "marscode"] as const;
const LEGACY_REL_DIR = [".local", "lib", "ship-queue"] as const;

export interface MarscodeConfigPathOptions {
  /** Home directory; defaults to `$HOME`, then the OS home. */
  readonly homeDir?: string | undefined;
}

export interface MarscodeConfigMigrationOptions extends MarscodeConfigPathOptions {
  /** Receives one line for each migration (or failed migration); defaults to stderr. */
  readonly log?: ((message: string) => void) | undefined;
}

let canonicalConfigHomeDirForTests: string | null = null;

/** Test harness only: points canonical config-home resolution at `dir` (null restores passwd home). */
export function setCanonicalConfigHomeDirForTests(dir: string | null): void {
  canonicalConfigHomeDirForTests = dir;
}

function passwdHomeDir(): string {
  try {
    return NodeOS.userInfo().homedir || NodeOS.homedir();
  } catch {
    return NodeOS.homedir();
  }
}

/**
 * Canonical home directory for security-sensitive host config lookups: ignores caller-controlled
 * `HOME` unless `HOST_GUARDS_TEST=1` (stripped from workers) or set in-process by a test harness.
 */
export function canonicalConfigHomeDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly allowTestOverride?: boolean | undefined },
): string {
  if (canonicalConfigHomeDirForTests !== null) return canonicalConfigHomeDirForTests;
  if (options?.allowTestOverride === true && env.HOST_GUARDS_TEST === "1" && env.HOME?.trim()) {
    return env.HOME.trim();
  }
  return passwdHomeDir();
}

function resolveHomeDir(homeDir: string | undefined): string {
  return homeDir?.trim() || process.env.HOME?.trim() || NodeOS.homedir();
}

export function marscodeConfigDir(homeDir?: string): string {
  return NodePath.join(resolveHomeDir(homeDir), ...CONFIG_REL_DIR);
}

/** The marker that records a finished migration, so the old file is never read again. */
function migrationMarkerPath(dir: string, name: MarscodeConfigFile): string {
  return NodePath.join(dir, `.${name}.migrated`);
}

function isRegularFileNoFollow(filePath: string): boolean {
  try {
    return NodeFS.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultLog(message: string): void {
  process.stderr.write(`${message}\n`);
}

/**
 * The text to write, or why not: an old file that is not a JSON object (half-written, say) is
 * left for a later start, with no copy and no marker. `ci-hosts.json` keeps only `schema` and
 * `hosts`; the tracked catalog gives `toolchain` and `guards`.
 */
function migratedContent(
  name: MarscodeConfigFile,
  legacyText: string,
): { readonly text: string } | { readonly refused: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(legacyText) as unknown;
  } catch (err) {
    return {
      refused: `it is not valid JSON (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { refused: "it is not a JSON object" };
  }
  if (name !== "ci-hosts.json") return { text: legacyText };
  const rec = parsed as Record<string, unknown>;
  return {
    text: `${JSON.stringify({ schema: rec.schema ?? 1, hosts: rec.hosts ?? [] }, null, 2)}\n`,
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Removes `.<name>.migrating.<pid>` files that a dead process left behind. */
function removeStaleTempFiles(dir: string, name: MarscodeConfigFile): void {
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(dir);
  } catch {
    return;
  }
  const prefix = `.${name}.migrating.`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const pid = Number(entry.slice(prefix.length));
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isProcessAlive(pid)) {
      NodeFS.rmSync(NodePath.join(dir, entry), { force: true });
    }
  }
}

/** Writes `text` to a new file and flushes it to disk before it is linked into place. */
function writeDurable(filePath: string, text: string, flag: "wx" | "w" = "wx"): void {
  const fd = NodeFS.openSync(filePath, flag, 0o600);
  try {
    NodeFS.writeSync(fd, text);
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
}

/**
 * Copies `~/.local/lib/ship-queue/<name>` to `~/.local/lib/marscode/<name>` once, flushed and
 * linked so it never replaces a file that appears meanwhile. Silent when the new file is a
 * regular file or the marker exists (every later start); every other refusal logs its reason.
 */
function migrateLegacyFile(
  home: string,
  dir: string,
  target: string,
  name: MarscodeConfigFile,
  log: (message: string) => void,
): boolean {
  const legacy = NodePath.join(home, ...LEGACY_REL_DIR, name);
  const refuse = (why: string): false => {
    log(`marscode: did not migrate ${legacy} to ${target}: ${why}`);
    return false;
  };
  let targetStat: NodeFS.Stats | null = null;
  try {
    targetStat = NodeFS.lstatSync(target);
  } catch {
    // Missing: the case that migrates.
  }
  if (targetStat?.isFile()) return false;
  const marker = migrationMarkerPath(dir, name);
  if (isRegularFileNoFollow(marker)) return false;
  if (!isRegularFileNoFollow(legacy)) return false;
  if (targetStat) {
    const kind = targetStat.isSymbolicLink() ? "a symbolic link" : "not a regular file";
    return refuse(`${target} exists and is ${kind}; remove it, then start again`);
  }
  removeStaleTempFiles(dir, name);
  const tmp = NodePath.join(dir, `.${name}.migrating.${process.pid}`);
  try {
    const content = migratedContent(name, NodeFS.readFileSync(legacy, "utf8"));
    if ("refused" in content)
      return refuse(`${content.refused}; it is tried again at the next start`);
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    NodeFS.rmSync(tmp, { force: true });
    writeDurable(tmp, content.text);
    try {
      NodeFS.linkSync(tmp, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return refuse("another process wrote the new file meanwhile; that file is kept");
      }
      throw err;
    }
    NodeFS.rmSync(marker, { force: true });
    writeDurable(
      marker,
      `${JSON.stringify({ from: legacy, at: new Date().toISOString() })}\n`,
      "wx",
    );
    log(`marscode: migrated ${legacy} to ${target} (the old file is no longer read)`);
    return true;
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  } finally {
    NodeFS.rmSync(tmp, { force: true });
  }
}

/**
 * The path of a MarsCode host config file. Reading never migrates and never reads the old
 * folder; the file can be missing, which callers treat as "not configured".
 */
export function marscodeConfigPath(
  name: MarscodeConfigFile,
  options: MarscodeConfigPathOptions = {},
): string {
  return NodePath.join(resolveHomeDir(options.homeDir), ...CONFIG_REL_DIR, name);
}

/**
 * The one-time migration from the retired queue's folder, for every MarsCode host config
 * file. Each process that reads these files (the server, `ship-queue`, `playbook`) runs it
 * once at start. Returns the files it copied.
 */
export function migrateLegacyMarscodeConfig(
  options: MarscodeConfigMigrationOptions = {},
): ReadonlyArray<MarscodeConfigFile> {
  const home = resolveHomeDir(options.homeDir);
  const dir = NodePath.join(home, ...CONFIG_REL_DIR);
  const log = options.log ?? defaultLog;
  return MARSCODE_CONFIG_FILES.filter((name) =>
    migrateLegacyFile(home, dir, NodePath.join(dir, name), name, log),
  );
}

/** `~/.local/lib/marscode/<name>` in display form, for UI text and messages. */
export function marscodeConfigDisplayPath(name: MarscodeConfigFile): string {
  return `~/${[...CONFIG_REL_DIR, name].join("/")}`;
}

/**
 * The same rule for a remote host, as POSIX sh: sets `$d` (the config folder) and `$p` (the
 * file), and copies the old file once when the new one is missing. Run it before the command
 * that reads or writes `$p`. Only for files that move as they are (`host-config.json`).
 */
export function remoteMarscodeConfigShell(name: "host-config.json"): string {
  const rel = CONFIG_REL_DIR.join("/");
  const legacyRel = LEGACY_REL_DIR.join("/");
  return [
    `d="$HOME/${rel}"; p="$d/${name}"; o="$HOME/${legacyRel}/${name}"; m="$d/.${name}.migrated"`,
    `t="$d/.${name}.migrating.$$"`,
    `if [ ! -f "$p" ] && [ ! -f "$m" ] && [ -f "$o" ]; then if (umask 077; mkdir -p "$d" && cp "$o" "$t" && { ln "$t" "$p" 2>/dev/null || [ -f "$p" ]; } && printf '{"from":"%s"}\\n' "$o" > "$m"); then echo "marscode: migrated $o to $p (the old file is no longer read)" >&2; else echo "marscode: could not migrate $o to $p" >&2; fi; rm -f "$t"; fi`,
  ].join("; ");
}
