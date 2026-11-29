// Target and check selection for scripts/check-changed.ts: maps changed files to tests,
// React Compiler coverage cases, knip passes, GraphQL packages, and unused-patch checks.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// CI's lint and knip also read Astro components' frontmatter.
export const CODE = /\.(?:[cm]?[jt]sx?|astro)$/;
const TEST = /\.test\.[cm]?[jt]sx?$/;
// CI runs the .github/scripts tests with `node --test`; vitest passes a failing node:test file.
const NODE_TEST = /^\.github[/\\]scripts[/\\]/;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const decodeRootPackageJson = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.Struct({
        "knip:check:files": Schema.String,
        "knip:check:exports": Schema.String,
      }),
    }),
  ),
);

export const splitTests = (tests: Iterable<string>) => {
  const all = [...tests];
  return {
    vitestTests: all.filter((file) => !NODE_TEST.test(file)),
    nodeTests: all.filter((file) => NODE_TEST.test(file)),
  };
};

// Tests that read a doc; a changed doc has no test beside it to select them.
export const docReaderTests = (files: ReadonlyArray<string>) =>
  files.includes("docs/user/t3-connect-troubleshooting.md")
    ? ["apps/server/src/cloud/ConnectReachability.test.ts"]
    : [];

// Changed test files, and the test files beside a changed source file
// (foo.ts -> foo.test.ts, foo.browser.test.tsx). Vitest's import-graph
// `related` reaches most of a package: one leaf server file pulled in 252 of
// 406 server test files and took 7 minutes. CI runs the rest.
export const collectAffectedTests = Effect.fn("checkChanged.collectAffectedTests")(
  function* (options: {
    readonly root: string;
    readonly files: ReadonlyArray<string>;
    readonly code: ReadonlyArray<string>;
    readonly affected: ReadonlyArray<string>;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tests = new Set(options.code.filter((file) => TEST.test(file)));
    for (const file of options.code) {
      const dir = path.dirname(file);
      const prefix = `${path.basename(file).replace(CODE, "")}.`;
      for (const entry of yield* fs.readDirectory(path.join(options.root, dir))) {
        if (entry.startsWith(prefix) && TEST.test(entry)) tests.add(path.join(dir, entry));
      }
    }
    for (const test of docReaderTests(options.files)) tests.add(test);
    // It reads files other than the ones beside it, so no changed file selects it.
    if (options.affected.includes("t3")) {
      tests.add("apps/server/src/provider/AgentContextBudget.test.ts");
    }
    return tests;
  },
);

// React Compiler coverage compiles every client source file, so run only the
// changed files' cases, in one extra step: a -t filter in the main test step
// would drop every other test. An app is skipped when the main step already
// runs its coverage file unfiltered. File filters mirror each coverage test.
export const selectCompilerApps = (
  files: ReadonlyArray<string>,
  present: ReadonlyArray<string>,
  tests: ReadonlySet<string>,
) => {
  const presentSet = new Set(present);
  return [
    {
      test: "apps/web/src/reactCompilerCoverage.test.ts",
      root: "apps/web/src/",
      // Test names keep the repo-relative path.
      name: (file: string) => file,
      compiled: (file: string) =>
        /\.tsx?$/.test(file) && !/\.(test|browser)\.tsx?$/.test(file) && !file.endsWith(".gen.ts"),
      // Web has only per-file cases.
      always: [],
    },
    {
      test: "apps/mobile/src/reactCompilerCoverage.test.ts",
      root: "apps/mobile/src/",
      name: (file: string) => file.slice("apps/mobile/".length),
      compiled: (file: string) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file),
      // The Metro, cache, and stale-allowlist cases check more than one file, deletions included.
      always: ["^(?!.*compiles )"],
    },
  ].flatMap(({ test, root: appRoot, name, compiled, always }) => {
    const changed = files.filter((file) => file.startsWith(appRoot) && compiled(file));
    if (changed.length === 0 || tests.has(test)) return [];
    const names = changed
      .filter((file) => presentSet.has(file))
      .map((file) => `compiles ${escapeRegExp(name(file))}$`);
    const pattern = [...names, ...always];
    return pattern.length > 0 ? [{ test, names, pattern }] : [];
  });
};

// knip:check cannot be scoped to a package. Any code change can leave a file,
// export, or dependency unused (removing the last import of a helper does), so
// it runs whenever code or a manifest changes.
export const shouldRunKnip = (files: ReadonlyArray<string>, basename: (file: string) => string) =>
  files.some(
    (file) => CODE.test(file) || basename(file) === "package.json" || file === "knip.jsonc",
  );

// CI runs knip:check as a task that depends on one script per pass. The passes
// do not depend on each other, so they run side by side here.
export const readKnipPasses = Effect.fn("checkChanged.readKnipPasses")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rootPackage = yield* fs
    .readFileString(path.join(root, "package.json"))
    .pipe(Effect.flatMap(decodeRootPackageJson), Effect.orDie);
  const knipPasses: Array<Array<string>> = [];
  for (const command of [
    rootPackage.scripts["knip:check:files"],
    rootPackage.scripts["knip:check:exports"],
  ]) {
    const [bin, ...args] = command.trim().split(/\s+/);
    if (bin !== "knip" || /["'$\\|;&<>]/.test(command)) {
      return yield* Effect.fail(`check:changed cannot split knip:check: ${command}`);
    }
    // --performance prints knip's per-function timing table (PLAYBOOK §14.3 breakdown, ~0 cost).
    knipPasses.push(["exec", "knip", ...args, "--performance"]);
  }
  return knipPasses;
});

// A version bump can leave a patch unused, causing pnpm to reject the install
// with ERR_PNPM_UNUSED_PATCH. Check it here as Release Smoke does in CI.
export const shouldRunPatchCheck = (
  files: ReadonlyArray<string>,
  basename: (file: string) => string,
) =>
  files.some(
    (file) =>
      file === "pnpm-workspace.yaml" ||
      file === "pnpm-lock.yaml" ||
      file === ".pnpmfile.cjs" ||
      file.startsWith("patches/") ||
      file.startsWith("apps/mobile/deps/") ||
      file.startsWith("apps/web/deps/") ||
      basename(file) === "package.json",
  );

// CI's Lint job checks that generated GraphQL operations match their sources.
export const selectGraphqlPackages = (files: ReadonlyArray<string>) =>
  ["apps/server", "packages/issue-tracker-linear", "packages/source-control-github"].filter((dir) =>
    files.some((file) => file.startsWith(`${dir}/`)),
  );
