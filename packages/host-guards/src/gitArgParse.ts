// oxlint-disable effecttsgo/node-builtin-import -- Git CLI argument parsers (globals, no-verify, checkout/branch classification, aliases).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { HostGuardsConfig } from "./hostConfig.ts";
import { runHardenedGit, type RepoInfo } from "./repoScope.ts";

const GLOBAL_VALUE_OPTS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
  "--attr-source",
  "--list-cmds",
  "--exec-path",
]);

const NO_VERIFY_SUBS = new Set(["commit", "push", "merge", "rebase", "am", "pull"]);
const COMMIT_VALUE_SHORTS = new Set(["m", "F", "c", "C", "t", "S"]);
const CHECKOUT_BRANCH_FLAGS = new Set(["-b", "-B", "--orphan", "--detach", "-d", "-t", "--track"]);
const CHECKOUT_VAL_FLAGS = new Set(["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"]);

const BRANCH_LIST_MODE = new Set([
  "-l",
  "--list",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--points-at",
]);
const BRANCH_VALUE_REQUIRED = new Set(["--sort", "--format", "--points-at"]);
const BRANCH_VALUE_OPTIONAL = new Set(["--merged", "--no-merged", "--contains", "--no-contains"]);
const BRANCH_LIST_FLAGS = new Set([
  ...BRANCH_LIST_MODE,
  ...BRANCH_VALUE_REQUIRED,
  "-a",
  "--all",
  "-r",
  "--remotes",
  "--show-current",
  "-v",
  "-vv",
  "--verbose",
  "-i",
  "--ignore-case",
  "--omit-empty",
  "--column",
  "--no-column",
  "--color",
  "--no-color",
  "--abbrev",
  "--no-abbrev",
  "-q",
  "--quiet",
]);

export function splitGitGlobals(
  args: ReadonlyArray<string>,
  initialCwd: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  readonly configs: ReadonlyArray<string>;
  readonly cwd: string;
  readonly sub: ReadonlyArray<string>;
  readonly extraEnv: Record<string, string>;
} {
  const configs: string[] = [];
  const extraEnv: Record<string, string> = {};
  let cwd = initialCwd;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (!a.startsWith("-")) {
      return { configs, cwd, sub: args.slice(i), extraEnv };
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a : a.slice(0, eq);
    let value = eq === -1 ? "" : a.slice(eq + 1);
    if (GLOBAL_VALUE_OPTS.has(name)) {
      if (eq === -1) {
        value = i + 1 < args.length ? args[i + 1]! : "";
        i += 1;
      }
      if (name === "-C") {
        cwd = NodePath.resolve(cwd, value);
      } else if (name === "-c") {
        configs.push(value);
      } else if (name === "--config-env") {
        const veq = value.indexOf("=");
        const key = veq === -1 ? value : value.slice(0, veq);
        const varName = veq === -1 ? "" : value.slice(veq + 1);
        configs.push(`${key}=${env[varName] ?? ""}`);
      } else if (name === "--git-dir" || name === "--work-tree") {
        extraEnv[name === "--git-dir" ? "GIT_DIR" : "GIT_WORK_TREE"] = NodePath.resolve(cwd, value);
      }
    }
  }
  return { configs, cwd, sub: [], extraEnv };
}

export function hasNoVerifyFlag(sub: ReadonlyArray<string>): boolean {
  const name = sub[0] ?? "";
  if (!NO_VERIFY_SUBS.has(name)) return false;
  for (const a of sub.slice(1)) {
    if (a === "--") return false;
    const base = a.split("=", 1)[0] ?? "";
    if (base.length >= 6 && base.startsWith("--no-v") && "--no-verify".startsWith(base)) {
      return true;
    }
    if (name === "commit" && a.startsWith("-") && !a.startsWith("--") && a.length > 1) {
      for (const ch of a.slice(1)) {
        if (ch === "n") return true;
        if (COMMIT_VALUE_SHORTS.has(ch) || !/[A-Za-z]/.test(ch)) break;
      }
    }
  }
  return false;
}

export function isCheckoutBranchOp(
  sub: ReadonlyArray<string>,
  cwd: string,
  runEnv: NodeJS.ProcessEnv,
  config: HostGuardsConfig,
): boolean {
  const args = sub.slice(1);
  if (
    args.some(
      (a) =>
        CHECKOUT_BRANCH_FLAGS.has(a) ||
        a.startsWith("-b") ||
        a.startsWith("-B") ||
        a.startsWith("--orphan="),
    )
  ) {
    return true;
  }
  if (args.includes("--")) return false;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a.startsWith("-")) {
      if (CHECKOUT_VAL_FLAGS.has(a)) i += 1;
    } else {
      targets.push(a);
    }
  }
  if (targets.length !== 1) return false;
  const target = targets[0]!;
  if (
    runHardenedGit(cwd, ["rev-parse", "--verify", `refs/heads/${target}`], config, runEnv) !== null
  ) {
    return true;
  }
  if (
    target !== "HEAD" &&
    runHardenedGit(
      cwd,
      ["rev-parse", "--verify", `refs/remotes/origin/${target}`],
      config,
      runEnv,
    ) !== null
  ) {
    return true;
  }
  if (NodeFS.existsSync(NodePath.join(cwd, target))) return false;
  if (runHardenedGit(cwd, ["ls-files", "--error-unmatch", "--", target], config, runEnv) !== null) {
    return false;
  }
  return true;
}

export function isBranchCreation(sub: ReadonlyArray<string>): boolean {
  const args = sub.slice(1);
  const options: string[] = [];
  const words: string[] = [];
  let ended = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (ended || !a.startsWith("-") || a === "-") {
      words.push(a);
    } else if (a === "--") {
      ended = true;
    } else {
      options.push(a);
      if (
        !a.includes("=") &&
        i + 1 < args.length &&
        (BRANCH_VALUE_REQUIRED.has(a) ||
          (BRANCH_VALUE_OPTIONAL.has(a) && !(args[i + 1] ?? "").startsWith("-")))
      ) {
        i += 1;
      }
    }
  }
  if (
    options.some(
      (o) =>
        o === "-d" || o === "-D" || o === "--delete" || o.startsWith("-d") || o.startsWith("-D"),
    )
  ) {
    return false;
  }
  if (options.some((o) => !BRANCH_LIST_FLAGS.has(o.split("=", 1)[0] ?? ""))) {
    return true;
  }
  return words.length > 0 && !options.some((o) => BRANCH_LIST_MODE.has(o.split("=", 1)[0] ?? ""));
}

export function splitSimpleAliasArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        cur += raw[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < raw.length) {
      cur += raw[i + 1]!;
      i += 1;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

const SAFE_FF_MERGE_FLAGS = new Set([
  "--ff-only",
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "--stat",
  "-n",
  "--no-stat",
  "--progress",
  "--no-progress",
]);

/**
 * True only for a pure `git merge --ff-only <remote>/<base>` on a configured base branch with a
 * clean tracked working tree. Rejects `--no-ff`, `--ff`, `--squash`, `-m`, extra refs, and dirty
 * tracked trees so zero commits can be created on trunk.
 */
export function isSafeRemoteTrunkFastForwardMerge(
  sub: ReadonlyArray<string>,
  cwd: string,
  repo: RepoInfo,
  runEnv: NodeJS.ProcessEnv,
  config: HostGuardsConfig,
): boolean {
  if (sub[0] !== "merge") return false;
  const headBranch = repo.headBranch;
  if (!headBranch || !repo.bases().includes(headBranch)) return false;

  let sawFfOnly = false;
  let afterEndOfOptions = false;
  const refs: string[] = [];
  for (const arg of sub.slice(1)) {
    if (afterEndOfOptions) {
      refs.push(arg);
      continue;
    }
    if (arg === "--") {
      afterEndOfOptions = true;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!SAFE_FF_MERGE_FLAGS.has(arg)) return false;
      if (arg === "--ff-only") sawFfOnly = true;
      continue;
    }
    refs.push(arg);
  }
  if (!sawFfOnly || refs.length !== 1) return false;

  const targetRef = refs[0]!;
  const configuredRemote =
    runHardenedGit(
      cwd,
      ["config", "--get", `branch.${headBranch}.remote`],
      config,
      runEnv,
    )?.trim() || "origin";
  const expectedFullRef = `refs/remotes/${configuredRemote}/${headBranch}`;
  const isConfiguredRemoteTrunk =
    targetRef === `${configuredRemote}/${headBranch}` ||
    targetRef === expectedFullRef ||
    ((targetRef === "@{u}" || targetRef === "@{upstream}") &&
      runHardenedGit(
        cwd,
        ["rev-parse", "--symbolic-full-name", "-q", "@{u}"],
        config,
        runEnv,
      )?.trim() === expectedFullRef);
  if (!isConfiguredRemoteTrunk) return false;

  const resolvedExpected = runHardenedGit(
    cwd,
    ["rev-parse", "--verify", "-q", `${expectedFullRef}^{commit}`],
    config,
    runEnv,
  )?.trim();
  if (!resolvedExpected) return false;

  const resolvedTarget = runHardenedGit(
    cwd,
    ["rev-parse", "--verify", "-q", `${targetRef}^{commit}`],
    config,
    runEnv,
  )?.trim();
  if (!resolvedTarget || resolvedTarget !== resolvedExpected) return false;

  const trackedStatus = runHardenedGit(
    cwd,
    ["status", "--porcelain", "--untracked-files=no"],
    config,
    runEnv,
  );
  return trackedStatus !== null && trackedStatus.trim().length === 0;
}

const SAFE_FF_PULL_FLAGS = new Set([
  "--ff-only",
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "-n",
  "--no-stat",
  "--progress",
  "--no-progress",
  "--no-tags",
  "--tags",
  "-p",
  "--prune",
  "--no-rebase",
  "--rebase=false",
  "--no-autostash",
  "--no-edit",
]);

const RECOVERY_ABORT_SUBS = new Set(["merge", "rebase", "cherry-pick", "revert", "am"]);

/** True for pure recovery `--abort` commands that discard an in-progress conflict without creating commits. */
export function isSafeRecoveryAbort(sub: ReadonlyArray<string>): boolean {
  const name = sub[0];
  if (!name || !RECOVERY_ABORT_SUBS.has(name)) return false;
  let sawAbort = false;
  for (const arg of sub.slice(1)) {
    if (arg === "--abort") {
      sawAbort = true;
      continue;
    }
    if (arg === "-q" || arg === "--quiet") continue;
    return false;
  }
  return sawAbort;
}

/**
 * True only for a pure `git pull --ff-only` (implicit upstream or explicit `<remote> [refs/heads/]<base>`)
 * on a configured base branch with a clean tracked working tree. Rejects `--rebase`, `--no-ff`,
 * `--squash`, `--autostash`, non-base targets, and dirty tracked trees.
 */
function hasGitConfigOverride(configs: ReadonlyArray<string>, runEnv: NodeJS.ProcessEnv): boolean {
  if (configs.length > 0) return true;
  for (const [key, value] of Object.entries(runEnv)) {
    if ((key === "GIT_CONFIG" || key.startsWith("GIT_CONFIG_")) && value && value.length > 0) {
      return true;
    }
  }
  return false;
}

export function isSafeRemoteTrunkFastForwardPull(
  sub: ReadonlyArray<string>,
  configs: ReadonlyArray<string>,
  cwd: string,
  repo: RepoInfo,
  runEnv: NodeJS.ProcessEnv,
  config: HostGuardsConfig,
): boolean {
  if (sub[0] !== "pull") return false;
  if (hasGitConfigOverride(configs, runEnv)) return false;
  const headBranch = repo.headBranch;
  if (!headBranch || !repo.bases().includes(headBranch)) return false;

  let sawFfOnly = false;
  let afterEndOfOptions = false;
  const positionals: string[] = [];
  for (const arg of sub.slice(1)) {
    if (afterEndOfOptions) {
      positionals.push(arg);
      continue;
    }
    if (arg === "--") {
      afterEndOfOptions = true;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!SAFE_FF_PULL_FLAGS.has(arg)) return false;
      if (arg === "--ff-only") sawFfOnly = true;
      continue;
    }
    positionals.push(arg);
  }
  if (!sawFfOnly || positionals.length > 2) return false;

  const configuredRemote =
    runHardenedGit(
      cwd,
      ["config", "--get", `branch.${headBranch}.remote`],
      config,
      runEnv,
    )?.trim() || "origin";
  const expectedMergeRef = `refs/heads/${headBranch}`;
  if (positionals.length <= 1) {
    if (positionals.length === 1 && positionals[0] !== configuredRemote) return false;
    const mergeRefsRaw =
      runHardenedGit(cwd, ["config", "--get-all", `branch.${headBranch}.merge`], config, runEnv) ??
      "";
    const mergeRefs = mergeRefsRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (mergeRefs.length !== 1 || mergeRefs[0] !== expectedMergeRef) return false;
  } else {
    const [remoteArg, refArg] = positionals;
    if (remoteArg !== configuredRemote) return false;
    if (refArg !== expectedMergeRef) return false;
  }

  const trackedStatus = runHardenedGit(
    cwd,
    ["status", "--porcelain", "--untracked-files=no"],
    config,
    runEnv,
  );
  return trackedStatus !== null && trackedStatus.trim().length === 0;
}
