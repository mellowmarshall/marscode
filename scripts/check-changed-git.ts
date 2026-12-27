// oxlint-disable effecttsgo/node-builtin-import -- hashes inputs with node:crypto.
// Git queries, merge-base selection, input-tree hashing, and pass cache persistence
// for scripts/check-changed.ts.
import * as NodeCrypto from "node:crypto";

import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const CacheEntry = Schema.fromJsonString(
  Schema.Struct({ key: Schema.String, summary: Schema.Array(Schema.String) }),
);
const decodeCacheEntry = Schema.decodeEffect(CacheEntry);
const encodeCacheEntry = Schema.encodeEffect(CacheEntry);

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
const git = Effect.fn("checkChanged.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});

export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

const gitPaths = (cwd: string, command: "diff" | "ls-files", args: ReadonlyArray<string>) =>
  git(cwd, [command, "-z", ...args]).pipe(
    Effect.map((stdout) => stdout.toString().split("\0").filter(Boolean)),
  );

// --no-renames lists a rename as its old and new path, as CI does.
export const listChangedFiles = (root: string, base: string) =>
  gitPaths(root, "diff", ["--name-only", "--no-renames", base, "--"]);

export const listUntrackedFiles = (root: string) =>
  gitPaths(root, "ls-files", ["--others", "--exclude-standard"]);

// Ignored files that checks read: generated sources, declarations, and env files.
const checkInput = /(^|\/)\.(generated|astro)\/|\.d\.ts$|(^|\/)\.env[^/]*$/;
const inNodeModules = /(^|\/)node_modules\//;
// Metro writes these when it bundles or serves (apps/mobile/metro.config.js), built only from
// tracked sources the key already covers, so a dev server can't change the key mid-run.
const metroOutputs =
  /^apps\/mobile\/\.generated\/(device-stream|preview-stream|third-party-licenses)\//;
// Astro regenerates these declarations before checking them. Counting its own
// outputs as inputs prevents a fresh worktree's first pass from being cached.
const astroOutputs = new Set([
  "apps/marketing/.astro/content.d.ts",
  "apps/marketing/.astro/types.d.ts",
]);

// Pathspecs don't stop git from walking an ignored directory, and on Windows it follows pnpm's
// junctions in node_modules until MAX_PATH. `--directory` lists one without entering it.
export const ignoredCheckInputs = Effect.fn("checkChanged.ignoredCheckInputs")(function* (
  root: string,
) {
  const list = (args: ReadonlyArray<string>) => gitPaths(root, "ls-files", args);
  const ignored = ["--others", "--ignored", "--exclude-standard"];
  // `--directory` hides a directory where the index has a file; `-k` lists those.
  const [listed, replaced] = yield* Effect.all(
    [list([...ignored, "--directory"]), list(["-k", "--directory"])],
    { concurrency: 2 },
  );
  const entries = [...new Set([...listed, ...replaced])].sort();
  // git lists an untracked directory whose contents are all ignored together with them;
  // listing it again would walk its node_modules.
  const directories = entries.filter(
    (entry, index) =>
      entry.endsWith("/") && !inNodeModules.test(entry) && !entries[index + 1]?.startsWith(entry),
  );
  const files = entries.filter((entry) => !entry.endsWith("/"));
  // Calls fit Windows' 32,767-character command line: 16 covers `:(literal)`, quotes, a space.
  // `.git/` matches nothing; it stops git starting its walk inside a nested repository.
  const longest = directories.reduce((max, dir) => Math.max(max, dir.length), 0);
  const size = Math.max(1, Math.floor(30_000 / (longest + 16)));
  for (let start = 0; start < directories.length; start += size) {
    const batch = directories.slice(start, start + size).map((dir) => `:(literal)${dir}`);
    files.push(...(yield* list([...ignored, "--", ":(literal).git/", ...batch])));
  }
  // A nested repository is listed by its directory, as the old pathspecs listed it.
  return files
    .filter(
      (file) =>
        !inNodeModules.test(file) &&
        !metroOutputs.test(file) &&
        !astroOutputs.has(file) &&
        (file.endsWith("/") || checkInput.test(file)),
    )
    .sort();
});

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: explicitRef.value }]
    : (yield* gitLines(root, ["remote"])).map((name) => ({
        ref: name + "/main",
        rev: "refs/remotes/" + name + "/main",
      }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* git(root, ["merge-base", "HEAD", rev]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number((yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString());
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
    // A zero distance is optimal; later ties never replace the first candidate.
    if (ahead === 0) break;
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// Ignored generated sources, declarations, env files, and install state affect check results.
// Include them in the key, but skip large ignored folders that no check reads.
// Recompute after a passing run so edits made during it are never cached as passing.
export const computeInputKey = Effect.fn("checkChanged.computeInputKey")(function* (options: {
  readonly root: string;
  readonly base: string;
  readonly ci: string;
  readonly inputDigests: Map<string, string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inRoot = (file: string) => path.join(options.root, file);
  const hash = NodeCrypto.createHash("sha256");
  options.inputDigests.clear();
  // CI changes test behavior (vite.config.ts rejects .only under CI).
  hash.update(`${process.version}\0${options.base}\0${options.ci}\0`);
  const flags = ["--no-renames", "--no-ext-diff", "--no-textconv", options.base, "--"];
  const raw = yield* git(options.root, ["diff", "--raw", "-z", "--no-abbrev", ...flags]);
  // `-z` output is "<meta>\0<path>\0" per file, so splitting leaves one trailing "".
  const records = raw.toString().split("\0");
  const trailing = records.pop();
  const rawPaths = records.filter((_, i) => i % 2);
  // Staging replaces Git's zero destination ID with a blob ID. Hash the modes
  // and worktree bytes so staging an unchanged edit keeps the passing result.
  const regular =
    /^:((?:100644|100755|000000) (?:100644|100755|000000)) [a-f0-9]+ [a-f0-9]+ [AMD]$/;
  const modes = records.filter((_, i) => i % 2 === 0).map((meta) => regular.exec(meta)?.[1]);
  // Links, submodules, unmerged records and non-UTF8 paths still need the full patch.
  const needsPatch =
    trailing !== "" ||
    records.length % 2 !== 0 ||
    modes.includes(undefined) ||
    rawPaths.some((file) => file.includes("\uFFFD"));
  const diff = needsPatch
    ? yield* git(options.root, ["diff", "--binary", ...flags])
    : Buffer.from(modes.join("\0"));
  const changed = needsPatch ? yield* listChangedFiles(options.root, options.base) : rawPaths;
  hash.update(diff);
  options.inputDigests.set(
    "(diff against base)",
    NodeCrypto.createHash("sha256").update(diff).digest("hex"),
  );
  const ignored = yield* ignoredCheckInputs(options.root);
  for (const file of [
    // Raw bytes of changed files too: .gitattributes normalizes line endings in
    // the diff, but the formatter reads the file as it is on disk.
    ...changed,
    ...(yield* listUntrackedFiles(options.root)),
    ...ignored,
    "node_modules/.modules.yaml",
    "node_modules/.pnpm/lock.yaml",
  ]) {
    hash.update(`\0${file}\0`);
    // Untracked nested repositories are listed as directories.
    const info = yield* Effect.option(fs.stat(inRoot(file)));
    if (Option.isSome(info) && info.value.type === "File") {
      const bytes = yield* fs.readFile(inRoot(file));
      hash.update(`${bytes.length}\0`).update(bytes);
      options.inputDigests.set(file, NodeCrypto.createHash("sha256").update(bytes).digest("hex"));
    } else {
      options.inputDigests.set(file, "absent");
    }
  }
  return hash.digest("hex");
});

// A missing or unreadable cache is a miss, never a failure.
export const readCacheEntry = Effect.fn("checkChanged.readCacheEntry")(function* (
  cachePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(cachePath).pipe(Effect.flatMap(decodeCacheEntry), Effect.option);
});

// Write then rename, so a concurrent run never reads half a file.
export const writeCacheEntry = Effect.fn("checkChanged.writeCacheEntry")(function* (
  cachePath: string,
  entry: { readonly key: string; readonly summary: ReadonlyArray<string> },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = `${cachePath}.${process.pid}`;
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(cachePath), { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeCacheEntry(entry));
    yield* fs.rename(temp, cachePath);
  }).pipe(Effect.catch((error) => Console.warn(`  pass not cached: ${error.message}`)));
});
