// @effect-diagnostics nodeBuiltinImport:off globalDate:off - The one loader for MarsCode's host config files in ~/.local/lib/marscode, with the one-time copy from the retired queue's folder.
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

function isFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultLog(message: string): void {
  process.stderr.write(`${message}\n`);
}

/**
 * The host list is host-local: `ci-hosts.json` in MarsCode's folder holds only `hosts`, and
 * the loader takes `toolchain` and `guards` from the tracked catalog. The retired queue's file
 * carried its own copy of both, so the migration keeps only `schema` and `hosts`. A file that
 * is not a JSON object is copied as it is, so its reader reports the same error as before.
 */
function migratedContent(name: MarscodeConfigFile, legacyText: string): string {
  if (name !== "ci-hosts.json") return legacyText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(legacyText) as unknown;
  } catch {
    return legacyText;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return legacyText;
  const rec = parsed as Record<string, unknown>;
  return `${JSON.stringify({ schema: rec.schema ?? 1, hosts: rec.hosts ?? [] }, null, 2)}\n`;
}

/**
 * Copies `~/.local/lib/ship-queue/<name>` to `~/.local/lib/marscode/<name>` once: only when
 * the new file is missing, the migration did not run before, and the old file exists. The
 * copy is atomic and never replaces a file that appears meanwhile. The old file stays in
 * place but is not read again.
 */
function migrateLegacyFile(
  home: string,
  dir: string,
  target: string,
  name: MarscodeConfigFile,
  log: (message: string) => void,
): boolean {
  if (isFile(target)) return false;
  const marker = migrationMarkerPath(dir, name);
  if (isFile(marker)) return false;
  const legacy = NodePath.join(home, ...LEGACY_REL_DIR, name);
  if (!isFile(legacy)) return false;
  const tmp = NodePath.join(dir, `.${name}.migrating.${process.pid}`);
  try {
    const text = migratedContent(name, NodeFS.readFileSync(legacy, "utf8"));
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(tmp, text, { mode: 0o600, flag: "w" });
    try {
      NodeFS.linkSync(tmp, target);
    } catch (err) {
      // EEXIST: another process wrote the target meanwhile; that file wins.
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
    NodeFS.writeFileSync(
      marker,
      `${JSON.stringify({ from: legacy, at: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    );
    log(`marscode: migrated ${legacy} to ${target} (the old file is no longer read)`);
    return true;
  } catch (err) {
    log(
      `marscode: could not migrate ${legacy} to ${target}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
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
