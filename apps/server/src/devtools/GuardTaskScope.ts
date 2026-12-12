// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";

import { canonicalCwd } from "./GuardSocketPath.ts";

const BROAD_SYSTEM_ROOTS = new Set(["/tmp", "/var", "/var/tmp", "/etc", "/usr", "/home", "/Users"]);

export function resolveGitRepoRoot(rawCwd: string): string {
  if (!rawCwd) return "";
  const homeDir = canonicalCwd(NodeOS.homedir());
  let cur = canonicalCwd(rawCwd);
  for (let depth = 0; depth < 32; depth += 1) {
    if (!cur || cur === NodePath.parse(cur).root || (homeDir && cur === homeDir)) return "";
    if (NodeFS.existsSync(NodePath.join(cur, ".git"))) return cur;
    const parent = NodePath.dirname(cur);
    if (parent === cur) return "";
    cur = parent;
  }
  return "";
}

export function resolveGitOriginSlug(repoRoot: string): string {
  if (!repoRoot) return "";
  try {
    const dotGit = NodePath.join(repoRoot, ".git");
    const st = NodeFS.statSync(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      const match = /^gitdir:\s*(.+)$/im.exec(NodeFS.readFileSync(dotGit, "utf8"));
      if (match?.[1]) gitDir = NodePath.resolve(repoRoot, match[1].trim());
    }
    let commonDir = gitDir;
    const commonFile = NodePath.join(gitDir, "commondir");
    if (NodeFS.existsSync(commonFile)) {
      const rel = NodeFS.readFileSync(commonFile, "utf8").trim();
      if (rel) commonDir = NodePath.resolve(gitDir, rel);
    }
    const configPath = NodePath.join(commonDir, "config");
    if (NodeFS.existsSync(configPath)) {
      const cfg = NodeFS.readFileSync(configPath, "utf8");
      const originBlock = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfg);
      const urlMatch = originBlock ? /^\s*url\s*=\s*(.+)$/m.exec(originBlock[1] ?? "") : null;
      const slug = urlMatch?.[1] ? normalizeRepoSlug(urlMatch[1].trim()) : "";
      if (slug) return slug;
    }
    return "";
  } catch {
    return "";
  }
}

export function resolveSafeDirectoryScope(rawCwd: string): string {
  if (!rawCwd) return "";
  const canon = canonicalCwd(rawCwd);
  if (!canon) return "";
  const root = NodePath.parse(canon).root;
  if (canon === root) return "";
  const homeDir = canonicalCwd(NodeOS.homedir());
  if (homeDir && canon === homeDir) return "";
  const tmpDir = canonicalCwd(NodeOS.tmpdir());
  if (tmpDir && canon === tmpDir) return "";
  if (BROAD_SYSTEM_ROOTS.has(canon)) return "";
  try {
    if (!NodeFS.statSync(canon).isDirectory()) return "";
  } catch {
    return "";
  }
  return canon;
}
