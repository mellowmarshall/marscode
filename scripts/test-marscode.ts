#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- standalone runner that spawns vp and git one step at a time
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { MARSCODE_PACKAGES, PACKAGE_DIR_CONFIG, SEAM_GROUPS } from "./test-marscode-manifest.ts";

const ROOT = NodePath.dirname(import.meta.dirname);

interface Step {
  readonly group: "static" | "packages" | "seams";
  readonly label: string;
  readonly cwd: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const steps = (): ReadonlyArray<Step> => [
  {
    group: "static",
    label: "primitives",
    cwd: ".",
    command: "vp",
    args: ["run", "primitives:check"],
  },
  {
    group: "static",
    label: "schema snapshot",
    cwd: ".",
    command: "node",
    args: ["apps/server/scripts/schema-snapshot.ts", "--check"],
  },
  { group: "static", label: "i18n", cwd: ".", command: "vp", args: ["run", "i18n:check"] },
  {
    group: "static",
    label: "hygiene",
    cwd: ".",
    command: "node",
    args: ["packages/hygiene/src/bin.ts", "tree", "--public-only"],
  },
  ...MARSCODE_PACKAGES.map((name): Step => ({
    group: "packages",
    label: `@t3tools/${name}`,
    cwd: `packages/${name}`,
    command: "vp",
    args: ["test", "run", ...PACKAGE_DIR_CONFIG],
  })),
  {
    group: "packages",
    label: "scripts",
    cwd: "scripts",
    command: "vp",
    args: ["test", "run", "--config", "../vite.config.ts", "--dir", ".", "ship/", "check-changed"],
  },
  {
    group: "packages",
    label: "scripts/test-marscode",
    cwd: "scripts",
    command: "vp",
    args: ["test", "run", "--config", "../vite.config.ts", "--dir", ".", "test-marscode.test.ts"],
  },
  ...SEAM_GROUPS.map((seam): Step => ({
    group: "seams",
    label: seam.label,
    cwd: seam.cwd,
    command: "vp",
    args: ["test", "run", ...seam.args, ...seam.files],
  })),
];

export const marscodeOnlyDeletions = (
  ours: ReadonlyArray<string>,
  upstream: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const upstreamDeleted = new Set(upstream);
  return ours.filter((file) => !upstreamDeleted.has(file)).toSorted();
};

const git = (...args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

const out = (line: string) => process.stdout.write(`${line}\n`);
const err = (line: string) => process.stderr.write(`${line}\n`);

const deletedBetween = (from: string, to: string): ReadonlyArray<string> =>
  git("diff", "--no-renames", "--name-only", "--diff-filter=D", from, to)
    .split("\n")
    .filter(Boolean);

const deltaCheck = (commit: string): number => {
  const parents = git("rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
  if (parents.length !== 2) {
    err(`${commit} is not a two-parent merge commit.`);
    return 2;
  }
  const [ours, upstream] = parents as [string, string];
  const base = git("merge-base", ours, upstream);
  const dropped = marscodeOnlyDeletions(
    deletedBetween(ours, commit),
    deletedBetween(base, upstream),
  );
  if (dropped.length === 0) {
    out(`delta-check: ${commit} deletes no MarsCode-only files.`);
    return 0;
  }
  err(`delta-check: ${commit} deletes ${dropped.length} file(s) upstream kept:`);
  for (const file of dropped) err(`  ${file}`);
  return 1;
};

const main = (argv: ReadonlyArray<string>): number => {
  const deltaIndex = argv.indexOf("--delta-check");
  if (deltaIndex !== -1) {
    const target = argv[deltaIndex + 1];
    return deltaCheck(target === undefined || target.startsWith("--") ? "HEAD" : target);
  }
  const groupIndex = argv.indexOf("--group");
  const only = groupIndex === -1 ? undefined : argv[groupIndex + 1];
  if (groupIndex !== -1 && only !== "static" && only !== "packages" && only !== "seams") {
    err(`test:marscode: unknown --group "${only ?? ""}" (expected static, packages, or seams).`);
    return 2;
  }
  const selected = steps().filter(
    (step) =>
      (only === undefined || step.group === only) &&
      !(argv.includes("--skip-static") && step.group === "static"),
  );
  const results: Array<{ readonly label: string; readonly status: number; readonly ms: number }> =
    [];
  for (const step of selected) {
    out(`\n▶ [${step.group}] ${step.label}`);
    const started = performance.now();
    const run = NodeChildProcess.spawnSync(step.command, step.args, {
      cwd: NodePath.join(ROOT, step.cwd),
      stdio: "inherit",
    });
    results.push({ label: step.label, status: run.status ?? 1, ms: performance.now() - started });
  }
  out("\ntest:marscode summary");
  for (const result of results) {
    const mark = result.status === 0 ? "pass" : "FAIL";
    out(`  ${mark}  ${(result.ms / 1000).toFixed(1).padStart(7)}s  ${result.label}`);
  }
  const failed = results.filter((result) => result.status !== 0).length;
  const total = results.reduce((sum, result) => sum + result.ms, 0) / 1000;
  out(`${results.length - failed}/${results.length} steps passed in ${total.toFixed(1)}s`);
  return failed === 0 ? 0 : 1;
};

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
