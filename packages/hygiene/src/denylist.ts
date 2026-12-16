// oxlint-disable effecttsgo/node-builtin-import -- Reads the host-local private denylist; never copies or logs its contents.
/**
 * PLAYBOOK §16.3 host-local private denylist: `@class <id>` headers, then one case-insensitive
 * JavaScript regex per line. It lives outside every repo and must be readable by its owner only.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HYGIENE_CLASSES, type HygieneClass } from "./hygieneCatalog.ts";
import type { DenylistLoad, DenyRule } from "./hygieneTypes.ts";

const CLASS_IDS: ReadonlySet<string> = new Set(HYGIENE_CLASSES);
const MAX_DENYLIST_BYTES = 512 * 1024;

export interface LoadDenylistOptions {
  /** Programmatic test-only flag allowing MARSCODE_HYGIENE_DENYLIST/HOME/XDG_CONFIG_HOME overrides. Never enabled in production. */
  readonly allowEnvOverride?: boolean | undefined;
  /** Explicit file path override (programmatic tests only). */
  readonly path?: string | undefined;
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

export function denylistPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: LoadDenylistOptions,
): string {
  if (options?.path?.trim()) return options.path.trim();
  if (options?.allowEnvOverride === true) {
    const explicit = env.MARSCODE_HYGIENE_DENYLIST?.trim();
    if (explicit) return explicit;
    const home = env.HOME?.trim() || canonicalHomeDir();
    const config = env.XDG_CONFIG_HOME?.trim() || NodePath.join(home, ".config");
    return NodePath.join(config, "marscode", "public-hygiene.denylist");
  }
  const home = canonicalHomeDir();
  return NodePath.join(home, ".config", "marscode", "public-hygiene.denylist");
}

/** A path safe to print: the home directory (which names the owner) becomes `~`. */
export function displayPath(path: string, env: Readonly<Record<string, string | undefined>>) {
  const homes = [canonicalHomeDir(), env.HOME?.trim()].filter((h): h is string => Boolean(h));
  for (const home of homes) {
    if (path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`;
  }
  return path;
}

type ParseResult =
  | { readonly kind: "loaded"; readonly rules: ReadonlyArray<DenyRule> }
  | { readonly kind: "invalid"; readonly line: number };

export function parseDenylist(text: string): ParseResult {
  const rules: DenyRule[] = [];
  let classId: HygieneClass | null = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (!line || line.startsWith("#")) continue;
    const header = /^@class\s+(\S+)$/.exec(line);
    if (header) {
      const id = header[1] ?? "";
      if (!CLASS_IDS.has(id)) return { kind: "invalid", line: i + 1 };
      classId = id as HygieneClass;
      continue;
    }
    if (classId === null) return { kind: "invalid", line: i + 1 };
    try {
      rules.push({ classId, pattern: new RegExp(line, "i"), line: i + 1 });
    } catch {
      return { kind: "invalid", line: i + 1 };
    }
  }
  return { kind: "loaded", rules };
}

export function loadDenylist(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: LoadDenylistOptions,
): DenylistLoad {
  const path = denylistPath(env, options);
  const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = NodeFS.openSync(path, openFlags);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing", path };
    return { kind: "invalid", path, line: 0 };
  }
  let text: string;
  try {
    const stat = NodeFS.fstatSync(fd);
    const wrongOwner = typeof process.getuid === "function" && stat.uid !== process.getuid();
    if (
      !stat.isFile() ||
      (stat.mode & 0o077) !== 0 ||
      wrongOwner ||
      stat.size > MAX_DENYLIST_BYTES
    ) {
      return { kind: "invalid", path, line: 0 };
    }
    text = NodeFS.readFileSync(fd, "utf8");
  } catch {
    return { kind: "invalid", path, line: 0 };
  } finally {
    NodeFS.closeSync(fd);
  }
  const parsed = parseDenylist(text);
  return parsed.kind === "loaded" ? parsed : { kind: "invalid", path, line: parsed.line };
}
