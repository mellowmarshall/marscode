// oxlint-disable effecttsgo/node-builtin-import -- Bounded streaming directory reads prevent unbounded enumeration/sorting on large directories.
import * as NodeFS from "node:fs";

import type { HostStateAgentConfigFile } from "@t3tools/contracts/hostState";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  ANTIGRAVITY_RULES_PREFIX,
  classifyAgentConfigPath,
  entryWireBytes,
  EXCLUDED_SKILL_NAMES,
  extractReferencedCompanionDocs,
  GLOBAL_RULE_PATHS,
  isPathWithinRoot,
  isSafeAgentConfigContent,
  isSafeSegment,
  isValidRuleLinkTarget,
  MAX_COMPANION_DOCS,
  MAX_SCAN_ENTRIES,
  MAX_SUBPATH_DEPTH,
  MAX_SYNC_AGENT_CONFIG_FILES,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_SKILL_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  MAX_SYNC_WIRE_BYTES,
  normalizeSyncMtimeMs,
  SKILL_ROOT_PREFIXES,
} from "./PeerAgentConfigSyncRules.ts";

const WIRE_ENVELOPE_BYTES = 16;

interface BoundedDirReadResult {
  readonly entries: ReadonlyArray<{ readonly name: string }>;
  readonly truncated: boolean;
}

/**
 * Streams at most `limit` directory entries via `opendir` before sorting, ensuring directory
 * enumeration and sorting obey a fixed work bound even on oversized directories.
 */
function readDirectoryBounded(
  dirPath: string,
  limit: number,
): Effect.Effect<BoundedDirReadResult | null> {
  if (limit <= 0) return Effect.succeed({ entries: [], truncated: true });
  return Effect.promise(async () => {
    try {
      const dir = await NodeFS.promises.opendir(dirPath);
      const items: Array<{ readonly name: string }> = [];
      let truncated = false;
      try {
        for await (const dirent of dir) {
          if (items.length >= limit) {
            truncated = true;
            break;
          }
          items.push({ name: dirent.name });
        }
      } finally {
        await dir.close().catch(() => undefined);
      }
      return {
        entries: items.toSorted((left, right) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
        ),
        truncated,
      };
    } catch {
      return null;
    }
  });
}

function toPosixRelative(
  realPath: string,
  realHome: string,
  pathService: Pick<Path.Path, "relative" | "sep">,
): string {
  const rel = pathService.relative(realHome, realPath);
  return pathService.sep === "/" ? rel : rel.replaceAll(pathService.sep, "/");
}

function fileMtimeMs(info: FileSystem.File.Info, nowMs: number): number {
  const raw = Option.match(info.mtime, {
    onNone: () => 0,
    onSome: (date) => date.getTime(),
  });
  return normalizeSyncMtimeMs(raw, nowMs);
}

/**
 * Collects portable global agent rules, referenced top-level Markdown companion docs,
 * and portable non-executable custom skill files from `homeDir`.
 */
export const collectSyncableAgentConfigFiles = Effect.fn(
  "PeerAgentConfigSync.collectSyncableAgentConfigFiles",
)(function* (
  homeDir: string,
  platform: NodeJS.Platform,
  explicitNowMs?: number,
  maxWireBytesOverride?: number,
): Effect.fn.Return<
  ReadonlyArray<HostStateAgentConfigFile>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const nowMs = explicitNowMs ?? (yield* Clock.currentTimeMillis);
  const wireBudgetBytes =
    maxWireBytesOverride !== undefined && Number.isFinite(maxWireBytesOverride)
      ? Math.max(0, Math.min(Math.floor(maxWireBytesOverride), MAX_SYNC_WIRE_BYTES))
      : MAX_SYNC_WIRE_BYTES;
  const realHome = yield* fs.realPath(homeDir).pipe(Effect.orElseSucceed(() => null));
  if (realHome === null || wireBudgetBytes <= WIRE_ENVELOPE_BYTES) return [];

  const files: Array<HostStateAgentConfigFile> = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  let totalWireBytes = WIRE_ENVELOPE_BYTES;
  let remainingScanEntries = MAX_SCAN_ENTRIES;

  const canFit = (rawBytes: number, wireBytes: number, additionalCount = 1) =>
    files.length + additionalCount <= MAX_SYNC_AGENT_CONFIG_FILES &&
    totalBytes + rawBytes <= MAX_SYNC_TOTAL_BYTES &&
    totalWireBytes + wireBytes <= wireBudgetBytes;

  const readConfinedFile = Effect.fnUntraced(function* (
    relPath: string,
    confinedRoot: string,
    allowRuleLinkTarget: boolean,
  ): Effect.fn.Return<HostStateAgentConfigFile | null, never, never> {
    const absPath = pathService.join(homeDir, ...relPath.split("/"));
    const lstatInfo = yield* fs.lstat(absPath).pipe(Effect.orElseSucceed(() => null));
    if (lstatInfo === null) return null;
    if (lstatInfo.type !== "File" && lstatInfo.type !== "SymbolicLink") return null;

    const resolved = yield* fs.realPath(absPath).pipe(Effect.orElseSucceed(() => null));
    if (resolved === null || !isPathWithinRoot(resolved, confinedRoot, platform, pathService.sep)) {
      return null;
    }
    const statInfo = yield* fs.stat(resolved).pipe(Effect.orElseSucceed(() => null));
    if (statInfo === null || statInfo.type !== "File") return null;
    if (statInfo.size > BigInt(MAX_SYNC_FILE_BYTES)) return null;

    const content = yield* fs.readFileString(resolved).pipe(Effect.orElseSucceed(() => null));
    if (content === null || !isSafeAgentConfigContent(content)) return null;

    let linkTarget: string | undefined;
    if (allowRuleLinkTarget && lstatInfo.type === "SymbolicLink") {
      const targetRel = toPosixRelative(resolved, realHome, pathService);
      if (isValidRuleLinkTarget(relPath, targetRel)) {
        linkTarget = targetRel;
      }
    }

    return {
      path: relPath,
      content,
      mtimeMs: fileMtimeMs(statInfo, nowMs),
      ...(linkTarget === undefined ? {} : { linkTarget }),
    };
  });

  const addFile = (entry: HostStateAgentConfigFile): boolean => {
    if (seenPaths.has(entry.path)) return false;
    const rawBytes = Buffer.byteLength(entry.content, "utf8");
    const wireBytes = entryWireBytes(entry);
    if (!canFit(rawBytes, wireBytes)) return false;
    seenPaths.add(entry.path);
    files.push(entry);
    totalBytes += rawBytes;
    totalWireBytes += wireBytes;
    return true;
  };

  // 1. Global rule files (highest priority)
  const referencedDocs = new Set<string>();
  for (const relPath of [...GLOBAL_RULE_PATHS].toSorted()) {
    const entry = yield* readConfinedFile(relPath, realHome, true);
    if (entry === null) continue;
    if (addFile(entry)) {
      for (const doc of extractReferencedCompanionDocs(entry.content)) {
        referencedDocs.add(doc);
      }
    }
  }

  // 2. Referenced top-level Markdown companion docs
  for (const docName of [...referencedDocs].toSorted().slice(0, MAX_COMPANION_DOCS)) {
    const entry = yield* readConfinedFile(docName, realHome, false);
    if (entry !== null) addFile(entry);
  }

  // 3. Global Antigravity rules directory (.gemini/config/rules/**/*.md), strictly confined to realRulesDir
  const rulesRootAbs = pathService.join(homeDir, ...ANTIGRAVITY_RULES_PREFIX.split("/"));
  const realRulesRoot = yield* fs.realPath(rulesRootAbs).pipe(Effect.orElseSucceed(() => null));
  if (
    realRulesRoot !== null &&
    isPathWithinRoot(realRulesRoot, realHome, platform, pathService.sep)
  ) {
    const visitedRulesDirs = new Set<string>();
    const collectMarkdownTree: (
      dirAbs: string,
      relPrefix: string,
      depth: number,
    ) => Effect.Effect<void> = Effect.fnUntraced(function* (
      dirAbs: string,
      relPrefix: string,
      depth: number,
    ) {
      if (
        depth > MAX_SUBPATH_DEPTH ||
        remainingScanEntries <= 0 ||
        files.length >= MAX_SYNC_AGENT_CONFIG_FILES
      ) {
        return;
      }
      const realDir = yield* fs.realPath(dirAbs).pipe(Effect.orElseSucceed(() => null));
      if (
        realDir === null ||
        !isPathWithinRoot(realDir, realRulesRoot, platform, pathService.sep) ||
        visitedRulesDirs.has(realDir)
      ) {
        return;
      }
      visitedRulesDirs.add(realDir);
      const readRes = yield* readDirectoryBounded(realDir, remainingScanEntries);
      if (readRes === null) return;
      remainingScanEntries = Math.max(0, remainingScanEntries - readRes.entries.length);
      for (const item of readRes.entries) {
        if (!isSafeSegment(item.name)) continue;
        const childRel = `${relPrefix}/${item.name}`;
        const childAbs = pathService.join(dirAbs, item.name);
        const childStat = yield* fs.stat(childAbs).pipe(Effect.orElseSucceed(() => null));
        if (childStat === null) continue;
        if (childStat.type === "Directory") {
          yield* collectMarkdownTree(childAbs, childRel, depth + 1);
        } else if (childStat.type === "File") {
          if (classifyAgentConfigPath(childRel)?.kind !== "antigravity-rule") continue;
          const entry = yield* readConfinedFile(childRel, realRulesRoot, false);
          if (entry !== null) addFile(entry);
        }
      }
    });

    yield* collectMarkdownTree(rulesRootAbs, ANTIGRAVITY_RULES_PREFIX, 1);
  }

  // 4. Portable custom skills (descendants strictly confined to realSkillDir)
  const collectSkillDir = Effect.fnUntraced(function* (
    root: (typeof SKILL_ROOT_PREFIXES)[number],
    skillName: string,
    skillAbs: string,
  ): Effect.fn.Return<ReadonlyArray<HostStateAgentConfigFile> | null, never, never> {
    const realSkillDir = yield* fs.realPath(skillAbs).pipe(Effect.orElseSucceed(() => null));
    if (
      realSkillDir === null ||
      !isPathWithinRoot(realSkillDir, realHome, platform, pathService.sep)
    ) {
      return null;
    }
    const collected: Array<HostStateAgentConfigFile> = [];
    const visitedSkillDirs = new Set<string>();
    let skillBytes = 0;
    let hasManifest = false;
    let overflowed = false;

    const walk: (dirAbs: string, relPrefix: string, depth: number) => Effect.Effect<void> =
      Effect.fnUntraced(function* (dirAbs: string, relPrefix: string, depth: number) {
        if (overflowed || depth > MAX_SUBPATH_DEPTH) return;
        if (remainingScanEntries <= 0) {
          overflowed = true;
          return;
        }
        const realDir = yield* fs.realPath(dirAbs).pipe(Effect.orElseSucceed(() => null));
        if (
          realDir === null ||
          !isPathWithinRoot(realDir, realSkillDir, platform, pathService.sep) ||
          visitedSkillDirs.has(realDir)
        ) {
          return;
        }
        visitedSkillDirs.add(realDir);
        const readRes = yield* readDirectoryBounded(realDir, remainingScanEntries);
        if (readRes === null) return;
        remainingScanEntries = Math.max(0, remainingScanEntries - readRes.entries.length);
        if (readRes.truncated) {
          overflowed = true;
          return;
        }
        for (const item of readRes.entries) {
          if (overflowed) return;
          if (!isSafeSegment(item.name)) continue;
          const childRel = `${relPrefix}/${item.name}`;
          const childAbs = pathService.join(dirAbs, item.name);
          const childStat = yield* fs.stat(childAbs).pipe(Effect.orElseSucceed(() => null));
          if (childStat === null) continue;
          if (childStat.type === "Directory") {
            if (EXCLUDED_SKILL_NAMES.has(item.name.toLowerCase())) continue;
            yield* walk(childAbs, childRel, depth + 1);
          } else if (childStat.type === "File") {
            const classified = classifyAgentConfigPath(childRel);
            if (classified?.kind !== "skill-file") continue;
            const entry = yield* readConfinedFile(childRel, realSkillDir, false);
            if (entry === null) continue;
            const bytes = Buffer.byteLength(entry.content, "utf8");
            if (skillBytes + bytes > MAX_SYNC_SKILL_BYTES) {
              overflowed = true;
              return;
            }
            skillBytes += bytes;
            if (classified.isSkillManifest) hasManifest = true;
            collected.push(entry);
          }
        }
      });

    yield* walk(skillAbs, `${root}/${skillName}`, 1);
    if (overflowed || !hasManifest || collected.length === 0) return null;
    return collected;
  });

  for (const root of SKILL_ROOT_PREFIXES) {
    if (remainingScanEntries <= 0) break;
    const rootAbs = pathService.join(homeDir, ...root.split("/"));
    const rootReal = yield* fs.realPath(rootAbs).pipe(Effect.orElseSucceed(() => null));
    if (rootReal === null || !isPathWithinRoot(rootReal, realHome, platform, pathService.sep)) {
      continue;
    }
    const readRes = yield* readDirectoryBounded(rootReal, remainingScanEntries);
    if (readRes === null) continue;
    remainingScanEntries = Math.max(0, remainingScanEntries - readRes.entries.length);
    for (const item of readRes.entries) {
      if (!isSafeSegment(item.name) || EXCLUDED_SKILL_NAMES.has(item.name.toLowerCase())) {
        continue;
      }
      const skillAbs = pathService.join(rootAbs, item.name);
      const skillStat = yield* fs.stat(skillAbs).pipe(Effect.orElseSucceed(() => null));
      if (skillStat === null || skillStat.type !== "Directory") continue;
      const skillFiles = yield* collectSkillDir(root, item.name, skillAbs);
      if (skillFiles === null) continue;
      const skillRawBytes = skillFiles.reduce(
        (sum, entry) => sum + Buffer.byteLength(entry.content, "utf8"),
        0,
      );
      const skillWireBytes = skillFiles.reduce((sum, entry) => sum + entryWireBytes(entry), 0);
      if (!canFit(skillRawBytes, skillWireBytes, skillFiles.length)) continue;
      for (const entry of skillFiles) {
        addFile(entry);
      }
    }
  }

  return files;
});
