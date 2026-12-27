import type { PeerLinkAgentConfigFile } from "@t3tools/contracts/peerLink";

export const MAX_SYNC_AGENT_CONFIG_FILES = 256;
export const MAX_SYNC_FILE_BYTES = 64 * 1024;
export const MAX_SYNC_SKILL_BYTES = 256 * 1024;
export const MAX_SYNC_TOTAL_BYTES = 768 * 1024;
// Keep serialized JSON safely below server API_MAX_BODY_BYTES (1 MiB).
export const MAX_SYNC_WIRE_BYTES = 900 * 1024;
export const MAX_COMPANION_DOCS = 16;
export const MAX_SCAN_ENTRIES = 10_000;
export const MAX_SUBPATH_DEPTH = 4;
const MAX_PATH_LENGTH = 240;

const MIN_PLAUSIBLE_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_PLAUSIBLE_EPOCH_MS = Date.UTC(2100, 0, 1);

export const GLOBAL_RULE_PATHS: ReadonlySet<string> = new Set<string>([
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".claude/CLAUDE.md",
  ".codex/AGENTS.md",
  ".gemini/AGENTS.md",
  ".gemini/GEMINI.md",
  ".gemini/config/AGENTS.md",
  ".gemini/config/GEMINI.md",
]);

const RESERVED_ROOT_RULE_BASENAMES_LOWER = new Set<string>(["agents.md", "claude.md", "gemini.md"]);

export const SKILL_ROOT_PREFIXES = [
  ".gemini/config/skills",
  ".gemini/antigravity-cli/skills",
  ".claude/skills",
  ".codex/skills",
] as const;

export const ANTIGRAVITY_RULES_PREFIX = ".gemini/config/rules";

export const EXCLUDED_SKILL_NAMES = new Set<string>([
  "synced",
  "node_modules",
  "__pycache__",
  "dist",
  "build",
]);

const DISALLOWED_SKILL_FILENAMES = new Set<string>([
  "hooks.json",
  "mcp_config.json",
  "config.json",
  "settings.json",
  "settings.local.json",
  ".env",
]);

const ALLOWED_SKILL_EXTENSIONS = [".md", ".txt", ".json", ".yaml", ".yml", ".toml"] as const;

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_BASENAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const CONTROL_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const SENSITIVE_DOC_NAME =
  /(?:^|[._-])(?:secret|secrets|token|tokens|password|passwd|credential|credentials|private|apikey|api[-_]?key|keychain|recovery|backup[-_]?codes?|seed|mnemonic|env)(?:$|[._-])/i;
const COMPANION_DOC_REF =
  /(?:^|[\s`"'([])~\/([A-Za-z0-9][A-Za-z0-9._-]{0,63}\.[Mm][Dd])(?=$|[\s`"'),.;:\]])/g;

const SECRET_CONTENT_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,})\b/,
  /\bAuthorization\s*:\s*Bearer\s+(?!\$\{?[A-Za-z_]|<[A-Za-z_])[A-Za-z0-9._~+/=-]{20,}/i,
  /\b(?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?):\/\/[^/\s:@]*:(?!\$|<)[^/\s@]+@[^\s/]+/i,
];

export type AgentConfigPathClass =
  | { readonly kind: "root-rule" }
  | { readonly kind: "antigravity-rule" }
  | { readonly kind: "companion-doc" }
  | {
      readonly kind: "skill-file";
      readonly root: (typeof SKILL_ROOT_PREFIXES)[number];
      readonly skillName: string;
      readonly isSkillManifest: boolean;
    };

export function isSafeSegment(segment: string): boolean {
  return (
    SAFE_SEGMENT.test(segment) && !segment.endsWith(".") && !WINDOWS_RESERVED_BASENAME.test(segment)
  );
}

export function classifyAgentConfigPath(rawPath: string): AgentConfigPathClass | null {
  if (
    rawPath.length === 0 ||
    rawPath.length > MAX_PATH_LENGTH ||
    rawPath.includes("\\") ||
    rawPath.includes("\0") ||
    rawPath.includes(":") ||
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    rawPath.includes("//") ||
    CONTROL_CHAR.test(rawPath)
  ) {
    return null;
  }

  const segments = rawPath.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 || segment === "." || segment === ".." || segment.trim() !== segment,
    )
  ) {
    return null;
  }

  if (GLOBAL_RULE_PATHS.has(rawPath)) {
    return { kind: "root-rule" };
  }

  if (segments.length === 1) {
    const fileName = segments[0]!;
    const lower = fileName.toLowerCase();
    if (
      lower.endsWith(".md") &&
      isSafeSegment(fileName) &&
      !RESERVED_ROOT_RULE_BASENAMES_LOWER.has(lower) &&
      !SENSITIVE_DOC_NAME.test(fileName)
    ) {
      return { kind: "companion-doc" };
    }
    return null;
  }

  if (rawPath.startsWith(`${ANTIGRAVITY_RULES_PREFIX}/`)) {
    const rest = rawPath.slice(ANTIGRAVITY_RULES_PREFIX.length + 1).split("/");
    if (rest.length === 0 || rest.length > MAX_SUBPATH_DEPTH) return null;
    if (!rest.every(isSafeSegment)) return null;
    if (!rest[rest.length - 1]!.toLowerCase().endsWith(".md")) return null;
    return { kind: "antigravity-rule" };
  }

  for (const root of SKILL_ROOT_PREFIXES) {
    if (!rawPath.startsWith(`${root}/`)) continue;
    const rest = rawPath.slice(root.length + 1).split("/");
    if (rest.length < 2 || rest.length > MAX_SUBPATH_DEPTH + 1) return null;
    const skillName = rest[0]!;
    if (!isSafeSegment(skillName) || EXCLUDED_SKILL_NAMES.has(skillName.toLowerCase())) {
      return null;
    }
    const subpath = rest.slice(1);
    if (!subpath.every(isSafeSegment)) return null;
    if (subpath.slice(0, -1).some((segment) => EXCLUDED_SKILL_NAMES.has(segment.toLowerCase()))) {
      return null;
    }
    const fileNameLower = subpath[subpath.length - 1]!.toLowerCase();
    if (DISALLOWED_SKILL_FILENAMES.has(fileNameLower)) return null;
    if (!ALLOWED_SKILL_EXTENSIONS.some((ext) => fileNameLower.endsWith(ext))) return null;
    return {
      kind: "skill-file",
      root,
      skillName,
      isSkillManifest: subpath.length === 1 && fileNameLower === "skill.md",
    };
  }

  return null;
}

export function isValidRuleLinkTarget(
  entryPath: string,
  linkTarget: string | undefined,
): linkTarget is string {
  if (linkTarget === undefined || linkTarget === entryPath) return false;
  return (
    classifyAgentConfigPath(entryPath)?.kind === "root-rule" &&
    classifyAgentConfigPath(linkTarget)?.kind === "root-rule"
  );
}

export function extractReferencedCompanionDocs(content: string): ReadonlySet<string> {
  const docs = new Set<string>();
  for (const match of content.matchAll(COMPANION_DOC_REF)) {
    const docName = match[1];
    if (docName === undefined) continue;
    if (classifyAgentConfigPath(docName)?.kind === "companion-doc") {
      docs.add(docName);
      if (docs.size >= MAX_COMPANION_DOCS) break;
    }
  }
  return docs;
}

export function isSafeAgentConfigContent(content: string): boolean {
  if (Buffer.byteLength(content, "utf8") > MAX_SYNC_FILE_BYTES) return false;
  if (CONTROL_CHAR.test(content)) return false;
  for (const pattern of SECRET_CONTENT_PATTERNS) {
    if (pattern.test(content)) return false;
  }
  return true;
}

export function normalizeSyncMtimeMs(mtimeMs: number, nowMs: number): number {
  if (!Number.isFinite(mtimeMs) || mtimeMs < 0) return 0;
  const sec = Math.floor(mtimeMs / 1000);
  const ceilingMs =
    Number.isFinite(nowMs) && nowMs >= MIN_PLAUSIBLE_EPOCH_MS ? nowMs : MAX_PLAUSIBLE_EPOCH_MS;
  const maxSec = Math.floor(ceilingMs / 1000);
  return Math.min(sec, maxSec) * 1000;
}

export function isPathWithinRoot(
  candidate: string,
  realRoot: string,
  platform: NodeJS.Platform,
  sep: string,
): boolean {
  const trimSep = (value: string) =>
    value.length > 1 && value.endsWith(sep) ? value.slice(0, -1) : value;
  const root = trimSep(realRoot);
  const target = trimSep(candidate);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (platform === "win32") {
    const lowerRoot = root.toLowerCase();
    const lowerTarget = target.toLowerCase();
    return lowerTarget === lowerRoot || lowerTarget.startsWith(prefix.toLowerCase());
  }
  return target === root || target.startsWith(prefix);
}

export function entryWireBytes(entry: PeerLinkAgentConfigFile): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
}

export function areAgentConfigFilesEqual(
  left: ReadonlyArray<PeerLinkAgentConfigFile>,
  right: ReadonlyArray<PeerLinkAgentConfigFile>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.path !== b.path ||
      a.mtimeMs !== b.mtimeMs ||
      a.linkTarget !== b.linkTarget ||
      a.content !== b.content
    ) {
      return false;
    }
  }
  return true;
}

export function skillKeyOf(
  classified: Extract<AgentConfigPathClass, { readonly kind: "skill-file" }>,
): string {
  return `${classified.root}/${classified.skillName}`;
}
