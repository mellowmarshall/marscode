import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { VcsCheckpointStorageError } from "@t3tools/contracts/vcs";

import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import {
  makeCaptureIndexFingerprint,
  makeCaptureIndexUnchanged,
  makeNoLongerStaged,
  makeRespelled,
  stagedPaths,
  type CaptureIndexLocation,
} from "./checkpointCaptureIndexProbe.ts";

/**
 * Each checkpoint scope keeps the scratch index of its last capture, so the next capture's
 * `git add` trusts the stat data of files it already hashed instead of rehashing every untracked
 * or modified file. The index lives in the common Git directory, never in the worktree.
 */
const DIRECTORY = "t3-checkpoint-indexes";
// Archived threads stop capturing; their indexes age out instead of waiting for a delete.
const IDLE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_INDEXES = 32;
const MAX_REMEMBERED_FOLDERS = 128;
// A listing grows with the workspace, not the change, so Git is asked about parts of this size.
const LISTING_PART_BYTES = 4 * 1024 * 1024;
// About 300,000 files. A longer listing rebuilds the index instead of filling the server's memory.
const LISTING_MAX_BYTES = 64 * 1024 * 1024;

const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;

const Meta = Schema.Struct({
  scope: Schema.String,
  cwd: Schema.String,
  tree: Schema.String,
  checksum: Schema.optionalKey(Schema.NullOr(Schema.String)),
  fingerprint: Schema.String,
});
const MetaJson = Schema.fromJsonString(Meta);
const decodeMeta = Schema.decodeEffect(MetaJson);
const encodeMeta = Schema.encodeEffect(MetaJson);

/** The capture index no longer matches what a rebuilt index would stage; capture again without it. */
export class StaleCaptureIndex extends Schema.TaggedError<StaleCaptureIndex>()(
  "StaleCaptureIndex",
  {},
) {}

/** Refs of one scope differ only in their last segment; pre-rewind shares the scope's ordinal index. */
const scopeOf = (checkpointRef: string) => {
  const nameStart = checkpointRef.lastIndexOf("/") + 1;
  const scope = checkpointRef.slice(0, nameStart);
  return checkpointRef.startsWith("pre-rewind", nameStart) ? `${scope}ordinal/` : scope;
};

const hex = (value: string) => (Hash.string(value) >>> 0).toString(16).padStart(8, "0");

/** Names every capture index of a scope, whatever folder it captured. */
export const scopeDirectoryPrefix = (scopeRefPrefix: string) => `${hex(scopeRefPrefix)}-`;

export const storeRoot = (path: Path.Path, gitCommonDir: string) =>
  path.join(gitCommonDir, DIRECTORY);

/** Removes the capture indexes of scopes whose refs were deleted. */
export const removeForScopes = Effect.fn("GitVcsDriver.checkpoints.removeCaptureIndexes")(
  function* (
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    gitCommonDir: string,
    scopeRefPrefixes: Iterable<string>,
  ) {
    const root = storeRoot(path, gitCommonDir);
    const prefixes = [...scopeRefPrefixes].map(scopeDirectoryPrefix);
    const entries = yield* fileSystem.readDirectory(root);
    yield* Effect.forEach(
      entries.filter((entry) => prefixes.some((prefix) => entry.startsWith(prefix))),
      (entry) => fileSystem.remove(path.join(root, entry), { recursive: true, force: true }),
      { discard: true },
    );
  },
  (effect) => Effect.ignore(effect),
);

/**
 * The value Git uses for `key` in `git config --null --get-regexp` output: the last one, as local
 * config follows global and system. Null marks a key written without a value.
 */
export const lastConfigValue = (stdout: string, key: string) => {
  let value: string | null | undefined;
  for (const record of stdout.split("\0")) {
    const newline = record.indexOf("\n");
    if ((newline === -1 ? record : record.slice(0, newline)) === key)
      value = newline === -1 ? null : record.slice(newline + 1);
  }
  return value;
};

/**
 * Git's boolean rules: a valueless key is true, an empty value false, and an integer true unless
 * zero. Integers parse as strtoimax base 0 does (leading space, 0x hex, 0 octal), then a k/m/g unit.
 */
export const gitBool = (value: string | null) => {
  if (value === null) return true;
  if (/^(?:true|yes|on)$/i.test(value)) return true;
  const integer = /^\s*[+-]?(?:0x([\da-f]+)|([1-9]\d*|0[0-7]*))[kmg]?$/i.exec(value);
  return integer !== null && /[1-9a-f]/i.test(integer[1] ?? integer[2]!);
};

export const make = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) => {
  const checksum = Effect.fn("GitVcsDriver.checkpoints.indexChecksum")(
    function* (indexPath: string) {
      const file = yield* fileSystem.open(indexPath, { flag: "r" });
      const { size } = yield* file.stat;
      // Header is 12 bytes; the trailer is a SHA-1 or SHA-256 digest, read as the last 32 bytes.
      if (size < 44n) return null;
      const tail = yield* file.readAlloc(32, { position: size - 32n });
      if (Option.isNone(tail) || tail.value.length !== 32) return null;
      // `index.skipHash` writes a zero trailer, which identifies nothing.
      if (tail.value.subarray(12).every((byte) => byte === 0)) return null;
      return Buffer.from(tail.value).toString("hex");
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        Effect.orElseSucceed(() => null),
      ),
  );

  const locate = (input: {
    readonly gitCommonDir: string;
    readonly checkpointRef: string;
    readonly cwd: string;
  }) => {
    const scope = scopeOf(input.checkpointRef);
    const directory = path.join(
      storeRoot(path, input.gitCommonDir),
      `${scopeDirectoryPrefix(scope)}${hex(input.cwd)}`,
    );
    return { scope, cwd: input.cwd, directory };
  };
  const noLongerStaged = makeNoLongerStaged(execute, fileSystem, path);
  const respelled = makeRespelled(execute, fileSystem, path, lastConfigValue, gitBool);
  const unchanged = makeCaptureIndexUnchanged(
    execute,
    fileSystem,
    path,
    decodeMeta,
    noLongerStaged,
    respelled,
    lastConfigValue,
    gitBool,
  );
  const fingerprint = makeCaptureIndexFingerprint(execute, fileSystem, path, lastConfigValue);
  /** Each folder's last saved index, by its cwd. */
  const lastSaved = new Map<
    string,
    CaptureIndexLocation & { readonly excludePaths: ReadonlyArray<string> }
  >();

  /**
   * Links this folder's last saved index (or the scope's own) to `indexFile` and makes it
   * hold what a rebuilt index would before `git add`: HEAD outside the staged pathspec and for
   * changed gitlinks, and otherwise every captured path `git add -A` would still stage.
   * Returns the saved tree and index checksum, or undefined to rebuild.
   */
  const claim = Effect.fn("GitVcsDriver.checkpoints.claimCaptureIndex")(
    function* (input: {
      readonly location: CaptureIndexLocation;
      readonly fingerprint: string;
      readonly topLevel: string;
      readonly prefix: string;
      readonly excludePaths: ReadonlyArray<string>;
      readonly head: string;
      readonly indexFile: string;
      readonly env: NodeJS.ProcessEnv;
      readonly indexConfig: ReadonlyArray<string>;
    }) {
      const { location } = input;
      const recent = lastSaved.get(location.cwd);
      const readSource = (source: CaptureIndexLocation) =>
        fileSystem.readFileString(path.join(source.directory, "meta.json")).pipe(
          Effect.flatMap(decodeMeta),
          Effect.map((meta) => ({ source, meta })),
        );
      const readOwn = readSource(location);
      const { source, meta } = yield* recent === undefined ||
      recent.directory === location.directory ||
      path.dirname(recent.directory) !== path.dirname(location.directory)
        ? readOwn
        : // Saved after the scope's own, so for the same files its stat data is at least as fresh.
          recent.excludePaths.join("\0") === input.excludePaths.join("\0")
          ? readSource(recent).pipe(Effect.catch(() => readOwn))
          : readOwn.pipe(Effect.catch(() => readSource(recent)));
      if (
        meta.scope !== source.scope ||
        meta.cwd !== location.cwd ||
        meta.fingerprint !== input.fingerprint
      ) {
        return undefined;
      }
      // The saved index stays until `save` replaces it, so a failed or killed capture costs the
      // next one nothing. Git replaces an index instead of writing into it, and a link keeps the
      // timestamp its racy-entry check depends on.
      yield* fileSystem.link(path.join(source.directory, `index.${meta.tree}`), input.indexFile);
      const staged = stagedPaths(input);
      if (staged === undefined) return undefined;

      // Read from stdout: Git exits 0 when `--output` runs out of disk and leaves a cut file.
      const chunks: Uint8Array[] = [];
      let listingBytes = 0;
      yield* execute({
        operation,
        cwd: input.topLevel,
        args: [
          "diff-tree",
          "-r",
          "-z",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          meta.tree,
          input.head,
        ],
        maxOutputBytes: 4_096,
        outputMode: "truncate",
        onStdoutChunk: (chunk) => {
          listingBytes += chunk.length;
          if (listingBytes <= LISTING_MAX_BYTES) chunks.push(chunk);
          else chunks.length = 0;
        },
      });
      if (listingBytes > LISTING_MAX_BYTES) return undefined;
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      let pending = "";
      while (chunks.length > 0) {
        let part = pending;
        while (chunks.length > 0 && part.length < LISTING_PART_BYTES) {
          part += decoder.decode(chunks.shift(), { stream: true });
        }
        const fields = part.split("\0");
        const complete = fields.length - 1 - ((fields.length - 1) % 2);
        pending = fields.slice(complete).join("\0");
        // Records are ":<old mode> <new mode> <old oid> <new oid> <status> NUL <path> NUL".
        const updates: string[] = [];
        const candidates: Array<{ path: string; oid: string }> = [];
        const kept = new Set<string>();
        for (let field = 0; field < complete; field += 2) {
          const [oldMode = "", newMode = "", oldOid = "", newOid = ""] =
            fields[field]!.slice(1).split(" ");
          const entryPath = fields[field + 1]!;
          // U+FFFD marks a name that is not UTF-8 and so cannot be fed back to Git from here.
          if (entryPath.includes("�")) return undefined;
          if (
            !staged(entryPath) ||
            oldMode === "000000" ||
            // add -A leaves an unpopulated submodule's entry as it finds it, and runs git status
            // inside a nested checkout whose gitlink HEAD lacks.
            oldMode === "160000" ||
            newMode === "160000"
          ) {
            // HEAD's entry, as a rebuilt index holds it; add -A then decides as it would there.
            updates.push(
              newMode === "000000"
                ? `0 ${oldOid}\t${entryPath}`
                : `${newMode} ${newOid}\t${entryPath}`,
            );
          } else if (newMode === "000000") {
            candidates.push({ path: entryPath, oid: oldOid });
          } else {
            kept.add(oldOid);
          }
        }

        const candidatePaths = candidates.map((entry) => entry.path);
        const none: ReadonlySet<string> = new Set();
        const { dropped, renamed } = yield* Effect.all(
          {
            dropped:
              candidates.length === 0
                ? Effect.succeed(none)
                : noLongerStaged(input.topLevel, candidatePaths),
            renamed:
              candidates.length === 0
                ? Effect.succeed(none)
                : respelled(input.topLevel, candidatePaths, input.fingerprint, input.head),
          },
          { concurrency: "unbounded" },
        );
        if (dropped === undefined) return undefined;
        for (const entry of candidates) {
          if (dropped.has(entry.path) || renamed.has(entry.path)) {
            updates.push(`0 ${entry.oid}\t${entry.path}`);
          } else {
            kept.add(entry.oid);
          }
        }
        if (kept.size > 0) {
          // Only refs keep objects from gc; a blob whose checkpoint was deleted may be gone. Checked
          // last, so a prune during the reads above cannot leave a checkpoint without it.
          const objects = yield* execute({
            operation,
            cwd: input.topLevel,
            args: ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
            stdin: `${[...kept].join("\n")}\n`,
            maxOutputBytes: kept.size * 128,
            outputMode: "error",
          });
          const present = new Set(objects.stdout.split("\n"));
          for (const oid of kept) if (!present.has(`${oid} blob`)) return undefined;
        }

        if (updates.length > 0) {
          // Restore the timestamp Git's racy check reads; update-index advances it.
          const { mtime } = yield* fileSystem.stat(input.indexFile);
          const indexTime = Option.isSome(mtime)
            ? Math.floor((mtime.value.getTime() - 1) / 1000)
            : 0;
          if (indexTime <= 0) return undefined;
          yield* execute({
            operation,
            cwd: input.topLevel,
            args: [...input.indexConfig, "update-index", "-z", "--index-info"],
            stdin: `${updates.join("\0")}\0`,
            env: input.env,
          });
          yield* fileSystem.utimes(input.indexFile, indexTime, indexTime);
        }
      }
      // A record without its end is a cut listing; the paths after it were never checked.
      if (pending + decoder.decode() !== "") return undefined;
      return { tree: meta.tree, checksum: meta.checksum };
    },
    (effect, input) =>
      effect.pipe(
        Effect.orElseSucceed(() => undefined),
        // Left behind, the link would let the rebuild write through to the saved index.
        Effect.tap((claimed) =>
          claimed === undefined
            ? fileSystem.remove(input.indexFile, { force: true }).pipe(
                Effect.mapError(
                  (cause) =>
                    new VcsCheckpointStorageError({
                      operation,
                      cwd: input.location.cwd,
                      stage: "isolate",
                      cause,
                    }),
                ),
              )
            : Effect.void,
        ),
      ),
  );

  /** Throws a capture's index away when `git add` may have trusted stale conversion rules. */
  const attributesChanged = (input: {
    readonly cwd: string;
    readonly previousTree: string;
    readonly tree: string;
    /** The capture's environment, whose private object store holds the new tree. */
    readonly env: NodeJS.ProcessEnv;
  }) =>
    execute({
      operation,
      cwd: input.cwd,
      env: input.env,
      args: [
        "diff-tree",
        "-r",
        "-z",
        "--name-only",
        "--no-renames",
        input.previousTree,
        input.tree,
        "--",
        ":(top,glob)**/.gitattributes",
      ],
      maxOutputBytes: 1,
      outputMode: "truncate",
    }).pipe(Effect.map((result) => result.stdoutTruncated));

  /** Keeps a published capture's index, hard-linked before anything else rewrote it, for the next. */
  const save = Effect.fn("GitVcsDriver.checkpoints.saveCaptureIndex")(
    function* (input: {
      readonly location: CaptureIndexLocation;
      readonly indexFile: string;
      readonly tree: string;
      readonly fingerprint: string;
      readonly excludePaths: ReadonlyArray<string>;
    }) {
      const { directory } = input.location;
      const root = path.dirname(directory);
      const metaFile = path.join(directory, "meta.json");
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      const readPreviousMeta = fileSystem
        .readFileString(metaFile)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
      const [indexChecksum, previousMeta] = yield* Effect.all(
        [checksum(input.indexFile), readPreviousMeta],
        { concurrency: "unbounded" },
      );
      yield* fileSystem.writeFileString(
        `${metaFile}.tmp`,
        yield* encodeMeta({
          scope: input.location.scope,
          cwd: input.location.cwd,
          tree: input.tree,
          checksum: indexChecksum,
          fingerprint: input.fingerprint,
        }),
      );
      // The same tree reuses the index's name. Its old meta must not vouch for entries hashed
      // under other conversion rules if the server stops between the two renames.
      const rulesChanged = yield* decodeMeta(previousMeta).pipe(
        Effect.map((meta) => meta.fingerprint !== input.fingerprint),
        Effect.orElseSucceed(() => false),
      );
      if (rulesChanged) yield* fileSystem.remove(metaFile);
      // Named by its tree, so a racing save can never pair one capture's index with another's meta.
      const indexName = `index.${input.tree}`;
      yield* fileSystem.rename(input.indexFile, path.join(directory, indexName));
      yield* fileSystem.rename(`${metaFile}.tmp`, metaFile);
      lastSaved.delete(input.location.cwd);
      lastSaved.set(input.location.cwd, { ...input.location, excludePaths: input.excludePaths });
      if (lastSaved.size > MAX_REMEMBERED_FOLDERS) {
        lastSaved.delete(lastSaved.keys().next().value!);
      }
      yield* Effect.forEach(
        (yield* fileSystem.readDirectory(directory)).filter(
          (entry) => entry.startsWith("index.") && entry !== indexName,
        ),
        (entry) => fileSystem.remove(path.join(directory, entry), { force: true }),
        { discard: true },
      );

      const now = yield* Clock.currentTimeMillis;
      const others = yield* Effect.forEach(
        (yield* fileSystem.readDirectory(root)).filter(
          (entry) => path.join(root, entry) !== directory,
        ),
        (entry) =>
          fileSystem.stat(path.join(root, entry)).pipe(
            Effect.map((info) => ({
              entry,
              at: Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() }),
            })),
            Effect.orElseSucceed(() => ({ entry, at: 0 })),
          ),
        { concurrency: 16 },
      );
      const stale = others
        .toSorted((left, right) => right.at - left.at)
        .filter((other, index) => index >= MAX_INDEXES - 1 || now - other.at > IDLE_MS);
      yield* Effect.forEach(
        stale,
        ({ entry }) =>
          fileSystem
            .remove(path.join(root, entry), { recursive: true, force: true })
            .pipe(Effect.ignore),
        { discard: true },
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.ignore,
        Effect.ensuring(fileSystem.remove(input.indexFile, { force: true }).pipe(Effect.ignore)),
      ),
  );

  return { locate, checksum, fingerprint, claim, unchanged, attributesChanged, save };
};
