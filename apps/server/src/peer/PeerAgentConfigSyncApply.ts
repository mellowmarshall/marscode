import type { HostStateAgentConfigFile } from "@t3tools/contracts/hostState";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  classifyAgentConfigPath,
  extractReferencedCompanionDocs,
  GLOBAL_RULE_PATHS,
  isPathWithinRoot,
  isSafeAgentConfigContent,
  isValidRuleLinkTarget,
  MAX_COMPANION_DOCS,
  MAX_SYNC_AGENT_CONFIG_FILES,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_SKILL_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  normalizeSyncMtimeMs,
  skillKeyOf,
} from "./PeerAgentConfigSyncRules.ts";

function entryPriority(entry: HostStateAgentConfigFile): number {
  const classified = classifyAgentConfigPath(entry.path);
  if (classified === null) return 99;
  switch (classified.kind) {
    case "root-rule":
      return entry.linkTarget === undefined ? 0 : 1;
    case "companion-doc":
      return 2;
    case "antigravity-rule":
      return 3;
    case "skill-file":
      return classified.isSkillManifest ? 4 : 5;
  }
}

const readLocalAllowedCompanionDocs = Effect.fn(
  "PeerAgentConfigSyncApply.readLocalAllowedCompanionDocs",
)(function* (
  homeDir: string,
  realHome: string,
  platform: NodeJS.Platform,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
) {
  const docs = new Set<string>();
  for (const relPath of GLOBAL_RULE_PATHS) {
    const absPath = pathService.join(homeDir, ...relPath.split("/"));
    const resolved = yield* fs.realPath(absPath).pipe(Effect.orElseSucceed(() => null));
    if (resolved === null || !isPathWithinRoot(resolved, realHome, platform, pathService.sep)) {
      continue;
    }
    const statInfo = yield* fs.stat(resolved).pipe(Effect.orElseSucceed(() => null));
    if (statInfo === null || statInfo.type !== "File") continue;
    if (statInfo.size > BigInt(MAX_SYNC_FILE_BYTES)) continue;
    const content = yield* fs.readFileString(resolved).pipe(Effect.orElseSucceed(() => null));
    if (content === null) continue;
    for (const doc of extractReferencedCompanionDocs(content)) {
      docs.add(doc);
    }
  }
  return docs;
});

const hasLocalSkillManifest = Effect.fn("PeerAgentConfigSyncApply.hasLocalSkillManifest")(
  function* (
    skillDirAbs: string,
    realHome: string,
    platform: NodeJS.Platform,
    fs: FileSystem.FileSystem,
    pathService: Path.Path,
  ) {
    const realSkillDir = yield* fs.realPath(skillDirAbs).pipe(Effect.orElseSucceed(() => null));
    if (
      realSkillDir === null ||
      !isPathWithinRoot(realSkillDir, realHome, platform, pathService.sep)
    ) {
      return false;
    }
    const entries = yield* fs
      .readDirectoryEntries(realSkillDir)
      .pipe(Effect.orElseSucceed(() => null));
    if (entries === null) return false;
    for (const entry of entries) {
      if (entry.name.toLowerCase() !== "skill.md") continue;
      const manifestAbs = pathService.join(realSkillDir, entry.name);
      const resolved = yield* fs.realPath(manifestAbs).pipe(Effect.orElseSucceed(() => null));
      if (
        resolved === null ||
        !isPathWithinRoot(resolved, realSkillDir, platform, pathService.sep)
      ) {
        continue;
      }
      const statInfo = yield* fs.stat(resolved).pipe(Effect.orElseSucceed(() => null));
      if (statInfo !== null && statInfo.type === "File") return true;
    }
    return false;
  },
);

const ensureConfinedParentDirs = Effect.fn("PeerAgentConfigSyncApply.ensureConfinedParentDirs")(
  function* (
    homeDir: string,
    realHome: string,
    relPath: string,
    platform: NodeJS.Platform,
    fs: FileSystem.FileSystem,
    pathService: Path.Path,
  ): Effect.fn.Return<boolean, never, never> {
    const segments = relPath.split("/").slice(0, -1);
    let current = homeDir;
    for (const segment of segments) {
      current = pathService.join(current, segment);
      let info = yield* fs.lstat(current).pipe(Effect.orElseSucceed(() => null));
      if (info === null) {
        const created = yield* fs.makeDirectory(current, { mode: 0o755 }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (created) continue;
        info = yield* fs.lstat(current).pipe(Effect.orElseSucceed(() => null));
        if (info === null) return false;
      }
      if (info.type === "SymbolicLink") {
        const resolved = yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => null));
        if (resolved === null || !isPathWithinRoot(resolved, realHome, platform, pathService.sep)) {
          return false;
        }
        const targetInfo = yield* fs.stat(resolved).pipe(Effect.orElseSucceed(() => null));
        if (targetInfo === null || targetInfo.type !== "Directory") return false;
        continue;
      }
      if (info.type !== "Directory") return false;
    }
    return true;
  },
);

const atomicWriteFileWithMtime = Effect.fn("PeerAgentConfigSyncApply.atomicWriteFileWithMtime")(
  function* (
    targetPath: string,
    content: string,
    mtimeMs: number,
    platform: NodeJS.Platform,
    fs: FileSystem.FileSystem,
    pathService: Path.Path,
  ): Effect.fn.Return<boolean, never, never> {
    const dir = pathService.dirname(targetPath);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const tempPath = yield* fs.makeTempFileScoped({
          directory: dir,
          prefix: ".t3-agent-sync-",
        });
        yield* fs.writeFileString(tempPath, content);
        if (platform !== "win32") {
          yield* fs.chmod(tempPath, 0o644);
        }
        const mtimeSeconds = Math.floor(mtimeMs / 1000);
        yield* fs.utimes(tempPath, mtimeSeconds, mtimeSeconds);
        yield* fs.rename(tempPath, targetPath);
        return true;
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logDebug("Skipped writing synced agent config file", { targetPath, error }).pipe(
          Effect.as(false),
        ),
      ),
    );
  },
);

const atomicCreateSymlink = Effect.fn("PeerAgentConfigSyncApply.atomicCreateSymlink")(function* (
  linkPath: string,
  targetPath: string,
  fs: FileSystem.FileSystem,
  pathService: Path.Path,
): Effect.fn.Return<boolean, never, never> {
  const dir = pathService.dirname(linkPath);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tempDir = yield* fs.makeTempDirectoryScoped({
        directory: dir,
        prefix: ".t3-agent-link-",
      });
      const tempLink = pathService.join(tempDir, "link");
      yield* fs.symlink(targetPath, tempLink);
      yield* fs.rename(tempLink, linkPath);
      return true;
    }),
  ).pipe(
    Effect.catch((error) =>
      Effect.logDebug("Skipped symlinking synced agent config file", {
        linkPath,
        targetPath,
        error,
      }).pipe(Effect.as(false)),
    ),
  );
});

export const applyIncomingAgentConfigFiles = Effect.fn(
  "PeerAgentConfigSyncApply.applyIncomingAgentConfigFiles",
)(function* (input: {
  readonly files: ReadonlyArray<HostStateAgentConfigFile>;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly nowMs?: number;
}): Effect.fn.Return<
  { readonly applied: Array<string>; readonly skipped: Array<string> },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const { homeDir, platform } = input;
  const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);

  const deduped: Array<HostStateAgentConfigFile> = [];
  const seen = new Set<string>();
  for (const entry of input.files.slice(0, MAX_SYNC_AGENT_CONFIG_FILES)) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    deduped.push(entry);
  }

  const realHome = yield* fs.realPath(homeDir).pipe(Effect.orElseSucceed(() => null));
  if (realHome === null) {
    return { applied: [], skipped: deduped.map((entry) => entry.path) };
  }

  const ordered = [...deduped].toSorted(
    (left, right) =>
      entryPriority(left) - entryPriority(right) || left.path.localeCompare(right.path),
  );

  let totalIncomingBytes = 0;
  const skillBytesByKey = new Map<string, number>();
  const accepted = new Set<string>();
  let acceptedCompanionCount = 0;

  for (const entry of ordered) {
    const classified = classifyAgentConfigPath(entry.path);
    if (classified === null) continue;
    if (!isSafeAgentConfigContent(entry.content)) continue;
    const bytes = Buffer.byteLength(entry.content, "utf8");
    if (totalIncomingBytes + bytes > MAX_SYNC_TOTAL_BYTES) continue;
    if (classified.kind === "skill-file") {
      const key = skillKeyOf(classified);
      const nextSkillBytes = (skillBytesByKey.get(key) ?? 0) + bytes;
      if (nextSkillBytes > MAX_SYNC_SKILL_BYTES) continue;
      skillBytesByKey.set(key, nextSkillBytes);
    }
    totalIncomingBytes += bytes;
    accepted.add(entry.path);
  }

  const allowedCompanionDocs = yield* readLocalAllowedCompanionDocs(
    homeDir,
    realHome,
    platform,
    fs,
    pathService,
  );
  const activeSkillManifests = new Set<string>();
  const localSkillManifestCache = new Map<string, boolean>();
  const appliedSet = new Set<string>();

  for (const entry of ordered) {
    if (!accepted.has(entry.path)) continue;
    const classified = classifyAgentConfigPath(entry.path);
    if (classified === null) continue;

    if (classified.kind === "companion-doc") {
      if (!allowedCompanionDocs.has(entry.path) || acceptedCompanionCount >= MAX_COMPANION_DOCS) {
        continue;
      }
      acceptedCompanionCount += 1;
    }

    if (classified.kind === "skill-file" && !classified.isSkillManifest) {
      const key = skillKeyOf(classified);
      if (!activeSkillManifests.has(key)) {
        let hasManifest = localSkillManifestCache.get(key);
        if (hasManifest === undefined) {
          const localSkillDir = pathService.join(
            homeDir,
            ...classified.root.split("/"),
            classified.skillName,
          );
          hasManifest = yield* hasLocalSkillManifest(
            localSkillDir,
            realHome,
            platform,
            fs,
            pathService,
          );
          localSkillManifestCache.set(key, hasManifest);
        }
        if (!hasManifest) continue;
      }
    }

    const parentSafe = yield* ensureConfinedParentDirs(
      homeDir,
      realHome,
      entry.path,
      platform,
      fs,
      pathService,
    );
    if (!parentSafe) continue;

    const targetPath = pathService.join(homeDir, ...entry.path.split("/"));
    const incomingMtimeMs = normalizeSyncMtimeMs(entry.mtimeMs, nowMs);
    const lstatInfo = yield* fs.lstat(targetPath).pipe(Effect.orElseSucceed(() => null));
    if (lstatInfo !== null && lstatInfo.type === "Directory") continue;

    let localContent: string | null = null;
    let localMtimeMs = -1;
    let existingResolved: string | null = null;
    let existingTargetReal: string | null = null;

    if (lstatInfo !== null) {
      if (lstatInfo.type === "SymbolicLink") {
        const rawLink = yield* fs.readLink(targetPath).pipe(Effect.orElseSucceed(() => null));
        if (rawLink === null) continue;
        const realParent = yield* fs
          .realPath(pathService.dirname(targetPath))
          .pipe(Effect.orElseSucceed(() => pathService.dirname(targetPath)));
        const lexicalTarget = pathService.resolve(pathService.dirname(targetPath), rawLink);
        const realLexicalTarget = pathService.resolve(realParent, rawLink);
        const resolvedTarget = yield* fs
          .realPath(targetPath)
          .pipe(Effect.orElseSucceed(() => null));
        const lexicalConfined =
          isPathWithinRoot(lexicalTarget, homeDir, platform, pathService.sep) ||
          isPathWithinRoot(realLexicalTarget, realHome, platform, pathService.sep);
        if (!lexicalConfined && resolvedTarget === null) continue;
        if (
          resolvedTarget !== null &&
          !isPathWithinRoot(resolvedTarget, realHome, platform, pathService.sep)
        ) {
          continue;
        }
        existingResolved = resolvedTarget;
        if (resolvedTarget !== null) {
          const targetStat = yield* fs.stat(resolvedTarget).pipe(Effect.orElseSucceed(() => null));
          // Fail closed on symlinks to directories, oversized files, or unreadable targets.
          if (
            targetStat === null ||
            targetStat.type !== "File" ||
            targetStat.size > BigInt(MAX_SYNC_FILE_BYTES)
          ) {
            continue;
          }
          const readLocal = yield* fs
            .readFileString(resolvedTarget)
            .pipe(Effect.orElseSucceed(() => null));
          if (readLocal === null) continue;
          localMtimeMs = normalizeSyncMtimeMs(
            Option.match(targetStat.mtime, {
              onNone: () => 0,
              onSome: (date) => date.getTime(),
            }),
            nowMs,
          );
          localContent = readLocal;
        }
      } else if (lstatInfo.type === "File") {
        // Fail closed on oversized or unreadable existing regular files so mtime guard is never bypassed.
        if (lstatInfo.size > BigInt(MAX_SYNC_FILE_BYTES)) continue;
        const readLocal = yield* fs
          .readFileString(targetPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (readLocal === null) continue;
        existingTargetReal = yield* fs.realPath(targetPath).pipe(Effect.orElseSucceed(() => null));
        localMtimeMs = normalizeSyncMtimeMs(
          Option.match(lstatInfo.mtime, {
            onNone: () => 0,
            onSome: (date) => date.getTime(),
          }),
          nowMs,
        );
        localContent = readLocal;
      } else {
        continue;
      }
    }

    const recordActiveMetadata = () => {
      if (classified.kind === "root-rule") {
        for (const doc of extractReferencedCompanionDocs(entry.content)) {
          allowedCompanionDocs.add(doc);
        }
      } else if (classified.kind === "skill-file" && classified.isSkillManifest) {
        activeSkillManifests.add(skillKeyOf(classified));
      }
    };

    if (platform !== "win32" && isValidRuleLinkTarget(entry.path, entry.linkTarget)) {
      const canonicalTarget = pathService.join(homeDir, ...entry.linkTarget.split("/"));
      const canonicalLstat = yield* fs
        .lstat(canonicalTarget)
        .pipe(Effect.orElseSucceed(() => null));
      const canonicalReal =
        canonicalLstat?.type === "File"
          ? yield* fs.realPath(canonicalTarget).pipe(Effect.orElseSucceed(() => null))
          : null;
      const canonicalContent =
        canonicalReal !== null &&
        canonicalLstat !== null &&
        canonicalLstat.size <= BigInt(MAX_SYNC_FILE_BYTES) &&
        (existingTargetReal === null || canonicalReal !== existingTargetReal) &&
        isPathWithinRoot(canonicalReal, realHome, platform, pathService.sep)
          ? yield* fs.readFileString(canonicalReal).pipe(Effect.orElseSucceed(() => null))
          : null;
      if (canonicalContent === entry.content && canonicalReal !== null) {
        if (lstatInfo?.type === "SymbolicLink" && existingResolved === canonicalReal) {
          recordActiveMetadata();
          continue;
        }
        if (
          lstatInfo === null ||
          (lstatInfo.type === "SymbolicLink" && existingResolved === null) ||
          localContent === entry.content ||
          (localMtimeMs >= 0 && incomingMtimeMs > localMtimeMs)
        ) {
          const linked = yield* atomicCreateSymlink(targetPath, canonicalTarget, fs, pathService);
          if (linked) {
            appliedSet.add(entry.path);
            recordActiveMetadata();
          }
        }
        continue;
      }
    }

    if (localContent === entry.content) {
      recordActiveMetadata();
      continue;
    }
    if (localMtimeMs >= 0 && incomingMtimeMs <= localMtimeMs) continue;

    const written = yield* atomicWriteFileWithMtime(
      targetPath,
      entry.content,
      incomingMtimeMs,
      platform,
      fs,
      pathService,
    );
    if (written) {
      appliedSet.add(entry.path);
      recordActiveMetadata();
    }
  }

  return {
    applied: deduped.filter((entry) => appliedSet.has(entry.path)).map((entry) => entry.path),
    skipped: deduped.filter((entry) => !appliedSet.has(entry.path)).map((entry) => entry.path),
  };
});
