// @effect-diagnostics nodeBuiltinImport:off globalDate:off - A sandbox for init and sweep tests: real git repos whose github.com origins are rewritten to local bare repos, a fake gh, and captured CLI output.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { SubcommandIo } from "../cliSubcommands.ts";
import { nodeProcessRunner } from "../nodeProcess.ts";
import type { ProcessRunner } from "../types.ts";

export const sandboxCleanups: Array<() => void> = [];

/**
 * The fake gh: `pr list -R SLUG --head BRANCH` answers `prs/<SLUG>/<BRANCH>.json` (or `[]`);
 * `gh-fail` makes every call fail; `api user` prints the login unless `no-user` exists.
 */
const FAKE_GH = `#!/usr/bin/env bash
dir=$(dirname "$0")/..
[ ! -e "$dir/gh-fail" ] || { echo "gh: HTTP 502: Bad Gateway" >&2; exit 1; }
if [ "$1" = auth ]; then exit 0; fi
if [ "$1" = api ]; then [ ! -e "$dir/no-user" ] || exit 1; echo sample-owner; exit 0; fi
[ "$1 $2" = "pr list" ] || exit 0
shift 2; repo="" head=""
while [ $# -gt 0 ]; do case "$1" in -R) repo=$2; shift 2 ;; --head) head=$2; shift 2 ;; *) shift ;; esac; done
f="$dir/prs/$repo/$head.json"
if [ -f "$f" ]; then cat "$f"; else echo '[]'; fi
`;

export interface Sandbox {
  readonly tmp: string;
  readonly root: string;
  readonly run: ProcessRunner;
  readonly env: Record<string, string>;
  readonly git: (cwd: string, args: ReadonlyArray<string>, env?: Record<string, string>) => string;
  readonly io: (cwd?: string) => SubcommandIo & { out: () => string; err: () => string };
  /** A bare remote at github.com/SLUG and a clone of it with one commit on main. */
  readonly seed: (slug: string, files?: Readonly<Record<string, string>>) => string;
  readonly pr: (slug: string, n: number, state: string, branch: string, sha: string) => void;
}

export function makeSandbox(): Sandbox {
  const tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-sweep-")));
  sandboxCleanups.push(() => NodeFS.rmSync(tmp, { recursive: true, force: true }));
  const bin = NodePath.join(tmp, "bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  NodeFS.writeFileSync(NodePath.join(bin, "playbook"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const gitconfig = NodePath.join(tmp, "gitconfig");
  NodeFS.writeFileSync(
    gitconfig,
    [
      "[user]",
      "  name = Sandbox Lane",
      "  email = lane@example.invalid",
      "[init]",
      "  defaultBranch = main",
      "[commit]",
      "  gpgsign = false",
      "[advice]",
      "  detachedHead = false",
      `[url "${tmp}/remotes/"]`,
      "  insteadOf = https://github.com/",
      "",
    ].join("\n"),
  );
  const home = NodePath.join(tmp, "home");
  NodeFS.mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {
    PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
    HOME: home,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const run: ProcessRunner = (input) =>
    nodeProcessRunner({ ...input, env: { ...env, ...input.env } });
  const git = (cwd: string, args: ReadonlyArray<string>, extra: Record<string, string> = {}) => {
    const res = NodeChildProcess.spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...env, ...extra },
    });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  const io = (cwd = tmp) => {
    let out = "";
    let err = "";
    return {
      stdout: (t: string) => {
        out += t;
      },
      stderr: (t: string) => {
        err += t;
      },
      env: { ...env },
      cwd,
      out: () => out,
      err: () => err,
    };
  };
  const seed = (slug: string, files: Readonly<Record<string, string>> = {}) => {
    const bare = NodePath.join(tmp, "remotes", `${slug}.git`);
    NodeFS.mkdirSync(bare, { recursive: true });
    git(bare, ["init", "-q", "--bare", "-b", "main"]);
    const dir = NodePath.join(tmp, "dev", slug.split("/")[1] ?? slug);
    NodeFS.mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["remote", "add", "origin", `https://github.com/${slug}.git`]);
    NodeFS.writeFileSync(NodePath.join(dir, "README"), "base\n");
    NodeFS.writeFileSync(NodePath.join(dir, ".gitignore"), "node_modules/\n");
    for (const [rel, text] of Object.entries(files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, rel)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, rel), text);
    }
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "base"]);
    git(dir, ["push", "-q", "-u", "origin", "main"]);
    git(dir, ["remote", "set-head", "origin", "-a"]);
    return dir;
  };
  const pr = (slug: string, n: number, state: string, branch: string, sha: string) => {
    const f = NodePath.join(tmp, "prs", slug, `${branch}.json`);
    NodeFS.mkdirSync(NodePath.dirname(f), { recursive: true });
    const rows = NodeFS.existsSync(f)
      ? (JSON.parse(NodeFS.readFileSync(f, "utf8")) as unknown[])
      : [];
    rows.push({ number: n, state, headRefOid: sha });
    NodeFS.writeFileSync(f, JSON.stringify(rows));
  };
  return { tmp, root: NodePath.join(tmp, "queue"), run, env, git, io, seed, pr };
}
