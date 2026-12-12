// oxlint-disable effecttsgo/node-builtin-import -- Static Rust workspace build-hygiene gate enforced for every Rust repo.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { contractsOf, type DeclarationData } from "./declaration.ts";
import { git, parseConf, readWorktreeFile } from "./git.ts";
import { failed, type CheckResult } from "./result.ts";
import { isRecord } from "./strictJson.ts";

const TREE_GUARD = ".tree-guard.conf";
const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  ".venv",
  "venv",
  "dist",
  "build",
]);
const SCRIPT_EXTS = new Set([".sh", ".bash", ".mjs", ".js", ".ts", ".py", ".rs"]);
const MAX_SCRIPT_BYTES = 256 * 1024;
const STANDALONE_TEST_BIN_RE = /^(?:(.+)\/)?tests\/[^/]+\.rs$/;
const SCCACHE_ASSIGN_RE =
  /(?:(?<![$\w])RUSTC_WRAPPER\s*=\s*["']?(?:[^"'\s;]*\/)?sccache(?:["'\s;]|$)|(?<![$\w])RUSTC_WRAPPER\s*=\s*["']?\$\([^)]*\bsccache\b[^)]*\)["']?|["']?RUSTC_WRAPPER["']?\s*(?:\]\s*=\s*|[,:=]\s*)["'](?:[^"']*\/)?sccache["'])/;
const SCCACHE_GUARD_RE =
  /\b(?:unset|delete)\b|[!=]=|\[\s+[^\]]*RUSTC_WRAPPER[^\]]*\s=\s|^\s*(?:#|\/\/|\*)/;

const ALLOWED_DEV_DEBUG = new Set([
  '"line-tables-only"',
  "'line-tables-only'",
  '"line-directives-only"',
  "'line-directives-only'",
  "false",
  "0",
  '"none"',
  "'none'",
]);
const ALLOWED_DEP_DEBUG = new Set(["false", "0", '"none"', "'none'"]);

function isRegularFile(filePath: string): boolean {
  try {
    return NodeFS.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function normalizeSectionName(raw: string): string {
  return raw
    .trim()
    .replace(/\s*\.\s*/g, ".")
    .replace(/'\*'/g, '"*"');
}

function parseTomlSectionKeys(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current = "";
  const ensure = (section: string): Map<string, string> => {
    let map = sections.get(section);
    if (!map) {
      map = new Map();
      sections.set(section, map);
    }
    return map;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[[")) {
      current = "__array__";
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      current = normalizeSectionName(line.slice(1, -1));
      ensure(current);
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const rawKey = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1).trim();
    if (!rawKey || !value) continue;
    const fullKey = current
      ? `${current}.${normalizeSectionName(rawKey)}`
      : normalizeSectionName(rawKey);
    const lastDot = fullKey.lastIndexOf(".");
    if (lastDot === -1) {
      ensure("").set(fullKey, value);
    } else {
      ensure(fullKey.slice(0, lastDot)).set(fullKey.slice(lastDot + 1), value);
    }
  }
  return sections;
}

function discoverRustManifests(root: string): ReadonlyArray<string> {
  if (isRegularFile(NodePath.join(root, "Cargo.toml"))) return ["Cargo.toml"];
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const manifests: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_SCAN_DIRS.has(entry.name)) continue;
    if (isRegularFile(NodePath.join(root, entry.name, "Cargo.toml"))) {
      manifests.push(`${entry.name}/Cargo.toml`);
    }
  }
  return manifests.toSorted();
}

function checkCargoProfiles(
  root: string,
  relManifest: string,
  errors: string[],
  files: Set<string>,
): void {
  const text = readWorktreeFile(root, relManifest);
  if (text === null) return;
  const sections = parseTomlSectionKeys(text);
  const devDebug = sections.get("profile.dev")?.get("debug");
  if (!devDebug || !ALLOWED_DEV_DEBUG.has(devDebug)) {
    files.add(relManifest);
    errors.push(
      `${relManifest}: [profile.dev] must set debug = "line-tables-only" (or false/0) to avoid multi-GB full DWARF artifacts`,
    );
  }
  const depDebug = sections.get('profile.dev.package."*"')?.get("debug");
  if (!depDebug || !ALLOWED_DEP_DEBUG.has(depDebug)) {
    files.add(relManifest);
    errors.push(
      `${relManifest}: [profile.dev.package."*"] must set debug = false (or 0) so third-party crates emit no debuginfo`,
    );
  }
  const testDebug = sections.get("profile.test")?.get("debug");
  if (testDebug && !ALLOWED_DEV_DEBUG.has(testDebug)) {
    files.add(relManifest);
    errors.push(
      `${relManifest}: [profile.test] debug = ${testDebug} re-enables full debuginfo; inherit from [profile.dev] or use "line-tables-only"/false`,
    );
  }
  const testDepDebug = sections.get('profile.test.package."*"')?.get("debug");
  if (testDepDebug && !ALLOWED_DEP_DEBUG.has(testDepDebug)) {
    files.add(relManifest);
    errors.push(
      `${relManifest}: [profile.test.package."*"] debug = ${testDepDebug} re-enables dependency debuginfo; set debug = false or remove it`,
    );
  }
}

function checkCargoConfigOverrides(
  root: string,
  manifests: ReadonlyArray<string>,
  errors: string[],
  files: Set<string>,
): void {
  const candidates = new Set<string>([".cargo/config.toml", ".cargo/config"]);
  for (const manifest of manifests) {
    const dir = NodePath.posix.dirname(manifest);
    if (dir && dir !== ".") {
      candidates.add(`${dir}/.cargo/config.toml`);
      candidates.add(`${dir}/.cargo/config`);
    }
  }
  for (const rel of candidates) {
    const text = readWorktreeFile(root, rel);
    if (text === null) continue;
    const sections = parseTomlSectionKeys(text);
    const targetDir = sections.get("build")?.get("target-dir");
    if (targetDir) {
      files.add(rel);
      errors.push(
        `${rel}: remove build.target-dir = ${targetDir}; CARGO_TARGET_DIR is managed by worktree overlays and ship-queue CI slots`,
      );
    }
    const rustcWrapper = sections.get("build")?.get("rustc-wrapper");
    if (rustcWrapper && /(?:^|["'/\s])sccache(?:["'\s]|$)/.test(rustcWrapper)) {
      files.add(rel);
      errors.push(
        `${rel}: remove build.rustc-wrapper = ${rustcWrapper}; sccache is retired in favor of warm CI slots`,
      );
    }
  }
}

function hasSccacheString(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => item === "sccache");
  return false;
}

function checkSccacheReferences(
  root: string,
  head: DeclarationData,
  errors: string[],
  files: Set<string>,
): void {
  const rawHead = head as Readonly<Record<string, unknown>>;
  const rawCi = isRecord(head.ci) ? head.ci : null;
  const rawToolsContract = contractsOf(head).tools;
  const rawTools = isRecord(rawToolsContract) ? rawToolsContract : null;
  if (
    hasSccacheString(rawHead.tools) ||
    hasSccacheString(rawCi?.tools) ||
    hasSccacheString(rawTools?.tools)
  ) {
    files.add("playbook.json");
    errors.push('playbook.json: remove retired "sccache" from declared tools');
  }
  const confText = readWorktreeFile(root, TREE_GUARD);
  if (confText !== null) {
    const conf = parseConf(confText);
    const ciTools = conf.ship_ci_tool ?? [];
    if (ciTools.some((entry) => entry.trim().split(/\s+/).includes("sccache"))) {
      files.add(TREE_GUARD);
      errors.push(`${TREE_GUARD}: remove retired "sccache" from ship_ci_tool`);
    }
  }
  const scriptsRoot = NodePath.join(root, "scripts");
  if (!NodeFS.existsSync(scriptsRoot)) return;
  const stack = [scriptsRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (SKIP_SCAN_DIRS.has(entry.name)) continue;
      const abs = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!entry.isFile() || !SCRIPT_EXTS.has(NodePath.extname(entry.name))) continue;
      try {
        if (NodeFS.statSync(abs).size > MAX_SCRIPT_BYTES) continue;
        const text = NodeFS.readFileSync(abs, "utf8");
        for (const line of text.split(/\r?\n/)) {
          if (SCCACHE_GUARD_RE.test(line)) continue;
          if (SCCACHE_ASSIGN_RE.test(line)) {
            const rel = NodePath.relative(root, abs).replaceAll("\\", "/");
            files.add(rel);
            errors.push(
              `${rel}: remove RUSTC_WRAPPER=sccache wiring (retired in favor of warm CI slots)`,
            );
            break;
          }
        }
      } catch {
        // Ignore unreadable script files.
      }
    }
  }
}

function collectStandaloneTestBins(paths: ReadonlyArray<string>): Set<string> {
  const cargoDirs = new Set<string>();
  for (const rel of paths) {
    if (rel === "Cargo.toml") {
      cargoDirs.add("");
    } else if (rel.endsWith("/Cargo.toml")) {
      cargoDirs.add(rel.slice(0, -"/Cargo.toml".length));
    }
  }
  const bins = new Set<string>();
  for (const rel of paths) {
    const match = STANDALONE_TEST_BIN_RE.exec(rel);
    if (!match) continue;
    const crateDir = match[1] ?? "";
    if (cargoDirs.has(crateDir)) bins.add(rel);
  }
  return bins;
}

function checkTestBinaryRatchet(
  root: string,
  baseSha: string | null,
  errors: string[],
  files: Set<string>,
): void {
  if (!baseSha) return;
  const mbRes = git(root, ["merge-base", "HEAD", baseSha]);
  const effectiveBase = mbRes.code === 0 && mbRes.stdout.trim() ? mbRes.stdout.trim() : baseSha;
  const baseRes = git(root, [
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    "--end-of-options",
    effectiveBase,
  ]);
  if (baseRes.code !== 0) return;
  const baseBins = collectStandaloneTestBins(baseRes.stdout.split("\0").filter(Boolean));
  const headRes = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (headRes.code !== 0) return;
  const headPaths = headRes.stdout
    .split("\0")
    .filter((rel) => rel.length > 0 && isRegularFile(NodePath.join(root, rel)));
  const headBins = collectStandaloneTestBins(headPaths);
  if (headBins.size <= baseBins.size) return;
  const added = [...headBins].filter((rel) => !baseBins.has(rel)).toSorted();
  for (const rel of added) files.add(rel);
  const preview =
    added.length <= 4
      ? added.join(", ")
      : `${added.slice(0, 4).join(", ")} (+${added.length - 4} more)`;
  errors.push(
    `integration test binary count grew from ${baseBins.size} to ${headBins.size} (${preview}); consolidate tests as submodules inside an existing tests/<suite>/ harness`,
  );
}

/**
 * Enforces Rust workspace build-artifact hygiene across all present and future Rust repos:
 * dev/dependency debuginfo caps, no `.cargo/config*.toml` `target-dir` override, no retired
 * `sccache` wiring, and a no-growth ratchet on standalone `tests/*.rs` integration binaries.
 *
 * Returns `null` on non-Rust repos or passing Rust repos so existing reports stay unchanged.
 */
export function checkRustBuildHygiene(
  root: string,
  head: DeclarationData,
  baseSha: string | null,
): CheckResult | null {
  const manifests = discoverRustManifests(root);
  if (manifests.length === 0) return null;

  const errors: string[] = [];
  const files = new Set<string>();
  for (const manifest of manifests) {
    checkCargoProfiles(root, manifest, errors, files);
  }
  checkCargoConfigOverrides(root, manifests, errors, files);
  checkSccacheReferences(root, head, errors, files);
  checkTestBinaryRatchet(root, baseSha, errors, files);

  if (errors.length === 0) return null;
  return failed("rust-build", errors[0]!, {
    files: [...files].toSorted(),
    errors,
    fix: 'set [profile.dev] debug = "line-tables-only" and [profile.dev.package."*"] debug = false in Cargo.toml, remove sccache and .cargo/config*.toml target-dir overrides, and consolidate new integration tests into existing tests/<suite>/ harnesses',
  });
}
