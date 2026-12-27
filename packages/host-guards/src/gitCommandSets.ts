// Canonical Git subcommand classification sets for host git guard.

export const SKIP_CI_SUBS: ReadonlySet<string> = new Set(["commit", "push", "merge"]);
export const STASH_READS: ReadonlySet<string> = new Set(["list", "show", "create"]);
export const BUNDLE_READ_SUBS: ReadonlySet<string> = new Set(["create", "verify", "list-heads"]);

export const COMMIT_CREATING_SUBS: ReadonlySet<string> = new Set([
  "commit",
  "merge",
  "pull",
  "rebase",
  "cherry-pick",
  "revert",
  "am",
]);

export const READ_ONLY_NO_HOOK_SUBS: ReadonlySet<string> = new Set([
  "annotate",
  "archive",
  "blame",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-ref-format",
  "cherry",
  "count-objects",
  "describe",
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "format-patch",
  "fsck",
  "grep",
  "hash-object",
  "help",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "merge-tree",
  "name-rev",
  "patch-id",
  "range-diff",
  "read-tree",
  "reflog",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-branch",
  "show-ref",
  "status",
  "symbolic-ref",
  "var",
  "verify-commit",
  "verify-tag",
  "version",
  "whatchanged",
]);

export const REMOTE_READ_SUBS: ReadonlySet<string> = new Set([
  "get-url",
  "show",
  "-v",
  "--verbose",
]);

export const BRANCH_READ_FLAGS: ReadonlySet<string> = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-l",
  "--list",
  "--show-current",
  "-v",
  "-vv",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
]);

export const CONFIG_OVERRIDE_ENV: ReadonlySet<string> = new Set([
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
]);

const BASE_BUILTINS: ReadonlyArray<string> = [
  "add",
  "apply",
  "branch",
  "bundle",
  "checkout",
  "clean",
  "clone",
  "config",
  "fetch",
  "init",
  "mv",
  "push",
  "remote",
  "reset",
  "restore",
  "rm",
  "send-pack",
  "stash",
  "submodule",
  "switch",
  "tag",
  "update-index",
  "update-ref",
  "worktree",
  "write-tree",
  "commit-tree",
  "sparse-checkout",
];

/**
 * Git built-ins cannot be overridden by `alias.<name>`. Constructing `BUILTINS` as the union of
 * `BASE_BUILTINS`, `READ_ONLY_NO_HOOK_SUBS`, and `COMMIT_CREATING_SUBS` guarantees no guarded or
 * allowlisted built-in can be spoofed with `-c alias.<builtin>=...`.
 */
export const BUILTINS: ReadonlySet<string> = new Set([
  ...BASE_BUILTINS,
  ...READ_ONLY_NO_HOOK_SUBS,
  ...COMMIT_CREATING_SUBS,
]);
