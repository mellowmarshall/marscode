// Verified repo Primitives Index filesystem & git checks (PLAYBOOK §4.3 & §12).
import { git, readWorktreeFile, resolveCommit, showFile } from "./git.ts";
import {
  parsePrimitivesIndex,
  PRIMITIVES_FILENAME,
  type PrimitivesCheckResult,
  type PrimitivesFinding,
  type PrimitivesIndex,
} from "./primitivesSchema.ts";

const DUP_WINDOW_LINES = 8;
const MIN_COLLISION_NAME_LEN = 6;

const TEST_OR_GENERATED_RE =
  /(?:^|\/)(?:__tests__|fixtures|testkit)\/|\.(?:test|spec|media)\.[cm]?[jt]sx?$|\.d\.ts$/;
const SOURCE_CODE_RE = /\.(?:[cm]?[jt]sx?|py|rs|go)$/;

export function readPrimitivesIndex(root: string, rev?: string): PrimitivesIndex | null {
  const text = rev
    ? showFile(root, rev, PRIMITIVES_FILENAME)
    : readWorktreeFile(root, PRIMITIVES_FILENAME);
  if (text === null) return null;
  return parsePrimitivesIndex(text).index;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when SOURCE exports SYMBOL in TS/JS, Python, or Rust. */
function sourceExportsSymbol(relPath: string, source: string, symbol: string): boolean {
  const esc = escapeRegExp(symbol);
  if (relPath.endsWith(".py")) {
    return new RegExp(
      `(?:^|\\n)(?:async\\s+)?(?:def|class)\\s+${esc}\\b|(?:^|\\n)${esc}\\s*=`,
    ).test(source);
  }
  if (relPath.endsWith(".rs")) {
    return new RegExp(
      `(?:^|\\n)\\s*pub(?:\\([^)]*\\))?\\s+(?:async\\s+)?(?:fn|struct|enum|trait|const|type|mod)\\s+${esc}\\b`,
    ).test(source);
  }
  const directDecl = new RegExp(
    `(?:^|\\n)\\s*export\\s+(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:function|const|let|var|class|interface|type|enum)\\s+${esc}\\b`,
  );
  if (directDecl.test(source)) return true;
  const braceBlocks = source.matchAll(/(?:^|\n)\s*export\s+(?:type\s+)?\{([^}]*)\}/g);
  const memberRe = new RegExp(`(?:^|,)\\s*(?:type\\s+)?(?:[\\w$]+\\s+as\\s+)?${esc}\\s*(?:,|$)`);
  for (const match of braceBlocks) {
    if (memberRe.test(match[1] ?? "")) return true;
  }
  return false;
}

function extractDefinedNames(relPath: string, source: string): ReadonlySet<string> {
  const names = new Set<string>();
  const patterns = relPath.endsWith(".py")
    ? [/(?:^|\n)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/g]
    : relPath.endsWith(".rs")
      ? [/(?:^|\n)\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)\b/g]
      : [
          /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g,
          /(?:^|\n)\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g,
        ];
  for (const re of patterns) {
    for (const m of source.matchAll(re)) {
      const name = m[1];
      if (name && name.length >= MIN_COLLISION_NAME_LEN) names.add(name);
    }
  }
  return names;
}

function normalizedCodeLines(
  source: string,
): Array<{ readonly line: number; readonly text: string }> {
  const out: Array<{ readonly line: number; readonly text: string }> = [];
  let inBlockComment = false;
  const rawLines = source.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    let line = rawLines[i] ?? "";
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    const blockStart = line.indexOf("/*");
    if (blockStart !== -1) {
      const blockEnd = line.indexOf("*/", blockStart + 2);
      if (blockEnd === -1) {
        line = line.slice(0, blockStart);
        inBlockComment = true;
      } else {
        line = `${line.slice(0, blockStart)} ${line.slice(blockEnd + 2)}`;
      }
    }
    const slashComment = line.indexOf("//");
    if (slashComment !== -1) line = line.slice(0, slashComment);
    const trimmed = line.replace(/\s+/g, " ").replace(/;$/, "").trim();
    if (trimmed.length < 14) continue;
    if (
      trimmed.startsWith("import ") ||
      trimmed.startsWith("export type ") ||
      trimmed.startsWith("from ") ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("readonly ")
    ) {
      continue;
    }
    out.push({ line: i + 1, text: trimmed });
  }
  return out;
}

function listChangedWorkingFiles(root: string, baseRef: string): ReadonlyArray<string> | null {
  const baseSha = resolveCommit(root, baseRef);
  if (!baseSha) return null;
  const mb = git(root, ["merge-base", "--", baseSha, "HEAD"]);
  const compareSha = mb.code === 0 && mb.stdout.trim().length > 0 ? mb.stdout.trim() : baseSha;
  const files = new Set<string>();
  const diff = git(root, ["diff", "--name-status", "-z", "--end-of-options", compareSha]);
  if (diff.code !== 0) return null;
  const parts = diff.stdout.split("\0").filter((p) => p.length > 0);
  for (let i = 0; i < parts.length;) {
    const status = parts[i] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      const next = parts[i + 2];
      if (next) files.add(next);
      i += 3;
    } else {
      const next = parts[i + 1];
      if (next && !status.startsWith("D")) files.add(next);
      i += 2;
    }
  }
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (untracked.code === 0) {
    for (const p of untracked.stdout.split("\0")) {
      if (p) files.add(p);
    }
  }
  return [...files].toSorted();
}

export function verifyPrimitivesIndex(
  root: string,
  options: { readonly baseRef?: string | undefined } = {},
): PrimitivesCheckResult {
  const rawText = readWorktreeFile(root, PRIMITIVES_FILENAME);
  if (rawText === null) {
    return {
      ok: false,
      fileCount: 0,
      exportCount: 0,
      checkedChangedFiles: 0,
      findings: [
        {
          kind: "missing_file",
          path: PRIMITIVES_FILENAME,
          detail: `${PRIMITIVES_FILENAME} not found (or is not a regular file inside repo root)`,
        },
      ],
    };
  }
  const parsed = parsePrimitivesIndex(rawText);
  const findings: PrimitivesFinding[] = [...parsed.findings];
  if (!parsed.index) {
    return { ok: false, fileCount: 0, exportCount: 0, checkedChangedFiles: 0, findings };
  }

  let fileCount = 0;
  let exportCount = 0;
  const declaredPaths = new Set<string>();
  const exportOwnerByName = new Map<string, string>();
  const primitiveWindows = new Map<string, { readonly path: string; readonly line: number }>();

  for (const group of parsed.index.groups) {
    for (const entry of group.entries) {
      fileCount += 1;
      declaredPaths.add(entry.path);
      const source = readWorktreeFile(root, entry.path);
      if (source === null) {
        findings.push({
          kind: "missing_file",
          path: entry.path,
          detail: `declared primitive file does not exist as a regular file inside repo root`,
        });
        continue;
      }
      for (const sym of entry.exports) {
        exportCount += 1;
        if (!sourceExportsSymbol(entry.path, source, sym)) {
          findings.push({
            kind: "missing_export",
            path: entry.path,
            detail: `declared export ${JSON.stringify(sym)} not found in ${entry.path}`,
          });
        } else if (sym.length >= MIN_COLLISION_NAME_LEN && !exportOwnerByName.has(sym)) {
          exportOwnerByName.set(sym, entry.path);
        }
      }
      const norm = normalizedCodeLines(source);
      for (let i = 0; i + DUP_WINDOW_LINES <= norm.length; i += 1) {
        const key = norm
          .slice(i, i + DUP_WINDOW_LINES)
          .map((item) => item.text)
          .join("\n");
        if (!primitiveWindows.has(key)) {
          primitiveWindows.set(key, { path: entry.path, line: norm[i]!.line });
        }
      }
    }
  }

  let checkedChangedFiles = 0;
  if (options.baseRef) {
    const changed = listChangedWorkingFiles(root, options.baseRef);
    if (changed === null) {
      findings.push({
        kind: "schema",
        path: PRIMITIVES_FILENAME,
        detail: `cannot resolve --base ${JSON.stringify(options.baseRef)}`,
      });
    } else {
      for (const rel of changed) {
        if (declaredPaths.has(rel) || !SOURCE_CODE_RE.test(rel) || TEST_OR_GENERATED_RE.test(rel)) {
          continue;
        }
        const source = readWorktreeFile(root, rel);
        if (source === null) continue;
        checkedChangedFiles += 1;
        for (const defined of extractDefinedNames(rel, source)) {
          const owner = exportOwnerByName.get(defined);
          if (owner) {
            findings.push({
              kind: "name_collision",
              path: rel,
              detail: `defines ${JSON.stringify(defined)}, which is already a canonical primitive in ${owner}`,
            });
          }
        }
        const norm = normalizedCodeLines(source);
        const reportedOwners = new Set<string>();
        for (let i = 0; i + DUP_WINDOW_LINES <= norm.length; i += 1) {
          const key = norm
            .slice(i, i + DUP_WINDOW_LINES)
            .map((item) => item.text)
            .join("\n");
          const match = primitiveWindows.get(key);
          if (match && !reportedOwners.has(match.path)) {
            reportedOwners.add(match.path);
            findings.push({
              kind: "duplicate_body",
              path: rel,
              detail: `line ${norm[i]!.line} duplicates ${DUP_WINDOW_LINES}+ normalized statements from canonical primitive ${match.path}:${match.line}`,
            });
          }
        }
      }
    }
  }

  return {
    ok: findings.length === 0,
    fileCount,
    exportCount,
    checkedChangedFiles,
    findings,
  };
}
