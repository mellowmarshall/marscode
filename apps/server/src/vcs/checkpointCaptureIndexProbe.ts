import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { IN_PROCESS_INDEX_DIFF_MAX_BYTES, indexHasAdditionalEntries } from "./gitIndexStat.ts";
import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const LIST_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;

export interface CaptureIndexLocation {
  readonly scope: string;
  readonly cwd: string;
  readonly directory: string;
}

export interface CaptureIndexMeta {
  readonly scope: string;
  readonly cwd: string;
  readonly tree: string;
  readonly fingerprint: string;
}

const statSignature = (fileSystem: FileSystem.FileSystem, file: string) =>
  fileSystem.stat(file).pipe(
    Effect.map(
      (info) =>
        `${Option.match(info.mtime, { onNone: () => "", onSome: (at) => at.getTime() })}:${info.size}:${Option.getOrElse(info.ino, () => "")}`,
    ),
    Effect.orElseSucceed(() => "-"),
  );

/**
 * What decides the blob `git add` records for a file whose stat is unchanged, outside the files
 * a capture stages: conversion config and attribute files above the folder or outside the tree.
 */
export const makeCaptureIndexFingerprint = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  lastConfigValue: (stdout: string, key: string) => string | null | undefined,
) =>
  Effect.fn("GitVcsDriver.checkpoints.captureIndexFingerprint")(function* (input: {
    readonly cwd: string;
    readonly config: string;
    readonly gitCommonDir: string;
    readonly topLevel: string;
    readonly prefix: string;
    readonly hostEnv: NodeJS.ProcessEnv;
  }) {
    const { HOME: home, XDG_CONFIG_HOME: xdgConfigHome } = input.hostEnv;
    // Git expands ~, ~user and %(prefix) itself, so only a configured value costs a command.
    const globalAttributes =
      lastConfigValue(input.config, "core.attributesfile") === undefined
        ? xdgConfigHome
          ? path.join(xdgConfigHome, "git", "attributes")
          : home
            ? path.join(home, ".config", "git", "attributes")
            : ""
        : (yield* execute({
            operation,
            cwd: input.cwd,
            args: ["config", "--type=path", "--get", "core.attributesFile"],
            allowNonZeroExit: true,
          })).stdout.replace(/\n$/, "");
    // Files inside the folder are staged, so a change to a tracked or untracked .gitattributes
    // there shows in the tree; an ignored one above it, the root included, does not.
    const parents = [""];
    for (
      let end = input.prefix.indexOf("/");
      end !== -1;
      end = input.prefix.indexOf("/", end + 1)
    ) {
      if (end + 1 < input.prefix.length) parents.push(input.prefix.slice(0, end + 1));
    }
    const signatures = yield* Effect.forEach(
      [
        path.join(input.gitCommonDir, "info", "attributes"),
        // Git reads relative paths after moving to the working-tree root.
        globalAttributes === "" ? "" : path.resolve(input.topLevel, globalAttributes),
        ...parents.map((parent) => path.join(input.topLevel, parent, ".gitattributes")),
      ],
      (file) => (file === "" ? Effect.succeed("-") : statSignature(fileSystem, file)),
      { concurrency: 16 },
    );
    return `${input.config}\0${signatures.join("\0")}`;
  });

/** Whether a capture stages a path, given from the working-tree root. Undefined to rebuild. */
export const stagedPaths = (input: {
  readonly prefix: string;
  readonly excludePaths: ReadonlyArray<string>;
}) => {
  const excluded = input.excludePaths.map(
    (entry) => `${input.prefix}${entry.replace(/^\.\//, "").replace(/\/+$/, "")}`,
  );
  if (excluded.some((entry) => entry === input.prefix || /(?:^|\/)\.\.(?:\/|$)/.test(entry))) {
    return undefined;
  }
  return (entryPath: string) =>
    entryPath.startsWith(input.prefix) &&
    !excluded.some((entry) => entryPath === entry || entryPath.startsWith(`${entry}/`));
};

/**
 * Of captured paths HEAD lacks, the ones a rebuilt index would leave out: unstaged paths that
 * are now ignored, and paths inside a directory that became a repository. Undefined when Git
 * cannot say.
 */
export const makeNoLongerStaged = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) =>
  Effect.fnUntraced(function* (topLevel: string, paths: ReadonlyArray<string>) {
    // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
    const candidates = paths.map((entryPath) => `./${entryPath}\0`).join("");
    const checkIgnore = (stdin: string, options: ReadonlyArray<string>) =>
      execute({
        operation,
        cwd: topLevel,
        args: ["check-ignore", ...options, "-z", "--stdin"],
        stdin,
        allowNonZeroExit: true,
        maxOutputBytes: Buffer.byteLength(candidates),
        outputMode: "error",
      });
    // Git scans the whole index for each path without --no-index, so only matches are asked again.
    let ignored = yield* checkIgnore(candidates, ["--no-index"]);
    if (ignored.exitCode === 0) ignored = yield* checkIgnore(ignored.stdout, []);
    if (ignored.exitCode > 1) return undefined;
    const ignoredPaths = new Set(
      ignored.stdout.split("\0").map((entryPath) => entryPath.replace(/^\.\//, "")),
    );
    const directories = new Set<string>();
    for (const entryPath of paths) {
      for (
        let end = entryPath.lastIndexOf("/");
        end > 0 && !directories.has(entryPath.slice(0, end));
        end = entryPath.lastIndexOf("/", end - 1)
      ) {
        directories.add(entryPath.slice(0, end));
      }
    }
    const repositories = new Set<string>();
    yield* Effect.forEach(
      directories,
      (directory) =>
        fileSystem.exists(path.join(topLevel, directory, ".git")).pipe(
          Effect.map((exists) => {
            if (exists) repositories.add(directory);
          }),
        ),
      { concurrency: 64, discard: true },
    );
    const insideRepository = (entryPath: string) => {
      for (
        let end = entryPath.lastIndexOf("/");
        end > 0;
        end = entryPath.lastIndexOf("/", end - 1)
      ) {
        if (repositories.has(entryPath.slice(0, end))) return true;
      }
      return false;
    };
    return new Set(
      paths.filter((entryPath) => ignoredPaths.has(entryPath) || insideRepository(entryPath)),
    );
  });

/**
 * Whether a capture now would write `tree` again: the scope's index is the one that wrote it,
 * and the `git add -A` of a capture would change nothing a rebuilt index would not also hold.
 * It only reads, so the index stays as it is for the next capture. False when Git cannot say.
 */
export const makeCaptureIndexUnchanged = <MetaError>(
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  decodeMeta: (raw: string) => Effect.Effect<CaptureIndexMeta, MetaError>,
  noLongerStaged: ReturnType<typeof makeNoLongerStaged>,
  respelled: ReturnType<typeof makeRespelled>,
  lastConfigValue: (stdout: string, key: string) => string | null | undefined,
  gitBool: (value: string | null) => boolean,
) =>
  Effect.fn("GitVcsDriver.checkpoints.captureIndexUnchanged")(
    function* <E>(input: {
      readonly location: CaptureIndexLocation;
      /** Read only once the index is known to be the tree's. */
      readonly fingerprint: Effect.Effect<string, E>;
      readonly topLevel: string;
      readonly prefix: string;
      readonly excludePaths: ReadonlyArray<string>;
      /** The commit the index was captured on. */
      readonly head: string;
      readonly tree: string;
      readonly userIndexPath: string;
      readonly indexConfig: ReadonlyArray<string>;
    }) {
      const { directory } = input.location;
      const meta = yield* decodeMeta(
        yield* fileSystem.readFileString(path.join(directory, "meta.json")),
      );
      if (
        meta.tree !== input.tree ||
        meta.scope !== input.location.scope ||
        meta.cwd !== input.location.cwd ||
        meta.fingerprint !== (yield* input.fingerprint)
      ) {
        return false;
      }
      const staged = stagedPaths(input);
      if (staged === undefined) return false;
      // The first column compares the index with HEAD, the second the files with the index.
      const status = yield* execute({
        operation,
        cwd: input.location.cwd,
        args: [
          ...input.indexConfig,
          "status",
          "--porcelain=v2",
          "--branch",
          "--no-ahead-behind",
          "-z",
          "--no-renames",
          "--untracked-files=all",
          // A gitlink records the commit a nested checkout is on, not the files in it.
          "--ignore-submodules=dirty",
          "--",
          ".",
        ],
        // A status that refreshes the index would rewrite the timestamp its racy check reads.
        env: {
          GIT_INDEX_FILE: path.join(directory, `index.${meta.tree}`),
          GIT_OPTIONAL_LOCKS: "0",
        },
        maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      });
      if (status.stdoutTruncated) return false;
      let head: string | undefined;
      const added: string[] = [];
      const deleted: string[] = [];
      for (const record of status.stdout.split("\0")) {
        if (record === "") continue;
        if (record.startsWith("# ")) {
          if (record.startsWith("# branch.oid ")) head = record.slice(13);
          continue;
        }
        if (record.startsWith("? ")) {
          if (staged(record.slice(2))) return false;
          continue;
        }
        // "1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>"; an unmerged entry is a change.
        const fields = record.split(" ");
        if (fields[0] !== "1" || fields.length < 9) return false;
        const [, state = "", , , indexMode] = fields;
        const entryPath = fields.slice(8).join(" ");
        if (!staged(entryPath)) {
          // A capture holds HEAD's entry for a path it does not stage.
          if (state[0] !== ".") return false;
          continue;
        }
        if (state[1] !== ".") return false;
        if (state[0] !== "A" && state[0] !== "D") continue;
        // U+FFFD marks a name that is not UTF-8, which the checks below could not look up.
        if (entryPath.includes("\uFFFD")) return false;
        if (state[0] === "D") {
          deleted.push(entryPath);
          continue;
        }
        // A rebuilt index stages a nested checkout HEAD lacks afresh; claim drops it for that.
        if (indexMode === "160000") return false;
        added.push(entryPath);
      }
      if (head !== input.head) return false;
      // Status lists a file that came back as untracked, unless it is ignored; add -A stages it
      // either way, since HEAD tracks it.
      const restored = yield* Effect.forEach(
        deleted,
        (entryPath) => {
          const file = path.join(input.topLevel, entryPath);
          return fileSystem.exists(file).pipe(
            // A dangling symlink does not exist to a stat that follows it.
            Effect.flatMap((exists) =>
              exists ? Effect.succeed(true) : Effect.isSuccess(fileSystem.readLink(file)),
            ),
          );
        },
        { concurrency: 64 },
      );
      if (restored.includes(true)) return false;
      // Status against the kept index skips newly force-added ignored paths; check the real index.
      const keptIndexPath = path.join(directory, `index.${meta.tree}`);
      const userSize = yield* fileSystem.stat(input.userIndexPath).pipe(
        Effect.map((info): bigint | null => info.size),
        Effect.catchIf(
          (cause) => cause.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      if (userSize !== null) {
        const keptSize = (yield* fileSystem.stat(keptIndexPath)).size;
        let needsGitCheck = true;
        if (
          userSize <= IN_PROCESS_INDEX_DIFF_MAX_BYTES &&
          keptSize <= IN_PROCESS_INDEX_DIFF_MAX_BYTES
        ) {
          const [userBytes, keptBytes] = yield* Effect.all([
            fileSystem.readFile(input.userIndexPath),
            fileSystem.readFile(keptIndexPath),
          ]);
          const ignoreCase = lastConfigValue(meta.fingerprint, "core.ignorecase");
          const extra = indexHasAdditionalEntries(userBytes, keptBytes, {
            prefix: input.prefix,
            ignoreCase: ignoreCase !== undefined && gitBool(ignoreCase),
            ...(deleted.length > 0 ? { ignorePaths: new Set(deleted) } : {}),
          });
          if (extra === false) needsGitCheck = false;
        }
        if (needsGitCheck) {
          const additions = yield* execute({
            operation,
            cwd: input.location.cwd,
            args: [
              "-c",
              "diff.relative=false",
              "diff",
              "--cached",
              "--name-only",
              "-z",
              "--no-renames",
              "--ignore-submodules=none",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--ita-visible-in-index",
              "--diff-filter=A",
              "--",
              ".",
              ...input.excludePaths.map((relativePath) => `:(exclude,literal)${relativePath}`),
            ],
            env: { GIT_OPTIONAL_LOCKS: "0" },
            maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
            outputMode: "error",
          });
          if (additions.stdout.length > 0) {
            const capturedAdded = new Set(added);
            if (
              additions.stdout
                .split("\0")
                .some((entryPath) => entryPath !== "" && !capturedAdded.has(entryPath))
            ) {
              return false;
            }
          }
        }
      }
      if (added.length === 0) return true;
      if ((yield* respelled(input.topLevel, added, meta.fingerprint, input.head)).size > 0)
        return false;
      return (yield* noLongerStaged(input.topLevel, added))?.size === 0;
    },
    Effect.orElseSucceed(() => false),
  );

/**
 * Of captured paths HEAD lacks, the ones no longer spelled as on disk. Where the filesystem
 * ignores case or Unicode normalization, `git add -A` matches a renamed file to the kept entry
 * and keeps its old spelling; a rebuilt index records the new one.
 */
export const makeRespelled = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  lastConfigValue: (stdout: string, key: string) => string | null | undefined,
  gitBool: (value: string | null) => boolean,
) =>
  Effect.fn("GitVcsDriver.checkpoints.respelledCapturePaths")(function* (
    topLevel: string,
    paths: ReadonlyArray<string>,
    fingerprint: string,
    head: string,
  ) {
    // The fingerprint starts with the capture's Git config.
    const ignoreCase = lastConfigValue(fingerprint, "core.ignorecase");
    const precompose = lastConfigValue(fingerprint, "core.precomposeunicode");
    const ignoresCase = ignoreCase !== undefined && gitBool(ignoreCase);
    if (!ignoresCase && precompose === undefined) {
      return new Set<string>();
    }
    // Git reads names from disk as NFC then, so only a change beyond normalization respells.
    const normalize =
      precompose !== undefined && gitBool(precompose)
        ? (name: string) => name.normalize("NFC")
        : (name: string) => name;
    const directories = new Set([""]);
    for (const entryPath of paths) {
      for (let end = entryPath.indexOf("/"); end !== -1; end = entryPath.indexOf("/", end + 1)) {
        directories.add(entryPath.slice(0, end));
      }
    }
    const listings = new Map<string, Set<string>>();
    yield* Effect.forEach(
      directories,
      (directory) =>
        fileSystem.readDirectory(path.join(topLevel, directory)).pipe(
          Effect.map((names) => {
            listings.set(directory, new Set(names.map(normalize)));
          }),
          Effect.ignore,
        ),
      { concurrency: 64, discard: true },
    );
    const misspelled = (names: ReadonlyArray<string>, index: number) =>
      !listings.get(names.slice(0, index).join("/"))?.has(normalize(names[index] ?? ""));
    const suspects = paths.filter((entryPath) =>
      entryPath.split("/").some((_name, index, names) => misspelled(names, index)),
    );
    const folders = new Set<string>();
    for (const entryPath of suspects) {
      const names = entryPath.split("/");
      for (let index = 0; index < names.length - 1; index += 1) {
        if (misspelled(names, index)) folders.add(names.slice(0, index + 1).join("/"));
      }
    }
    if (folders.size === 0 || !ignoresCase) return new Set(suspects);
    // With core.ignorecase, Git spells a new file's folders as HEAD does, whatever the disk
    // says, so a folder HEAD tracks under this spelling is not a rename.
    const listed = yield* execute({
      operation,
      cwd: topLevel,
      args: ["ls-tree", "-d", "--name-only", "-z", head, "--", ...folders],
      env: { GIT_LITERAL_PATHSPECS: "1" },
      allowNonZeroExit: true,
      maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
      outputMode: "truncate",
    });
    const tracked = new Set<string>();
    if (listed.exitCode === 0 && !listed.stdoutTruncated) {
      // A folder listed with one beneath it is reported only through the deeper one.
      for (const folder of listed.stdout.split("\0")) {
        for (let end = folder.length; end > 0; end = folder.lastIndexOf("/", end - 1)) {
          tracked.add(folder.slice(0, end));
        }
      }
    }
    return new Set(
      suspects.filter((entryPath) =>
        entryPath
          .split("/")
          .some(
            (_name, index, names) =>
              misspelled(names, index) &&
              (index === names.length - 1 || !tracked.has(names.slice(0, index + 1).join("/"))),
          ),
      ),
    );
  });
