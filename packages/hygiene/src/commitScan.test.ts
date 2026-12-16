// oxlint-disable effecttsgo/node-builtin-import -- Real git repo tests for commitScan and upstreamRepositories policy.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { scanCommits } from "./commitScan.ts";
import { parseDenylist } from "./denylist.ts";
import { parsePolicy, policyReceiptEntries, PolicyError } from "./hygienePolicy.ts";
import { EMPTY_POLICY } from "./hygieneTypes.ts";

const PARSED_DENYLIST = parseDenylist("@class host-names\nwidget-secret\\.internal\n");
if (PARSED_DENYLIST.kind !== "loaded") {
  throw new Error(`expected loaded denylist, got ${PARSED_DENYLIST.kind}`);
}
const DENYLIST = PARSED_DENYLIST.rules;
const HOME_SAMPLE = ["", "Users", "upstreamdev", "work"].join("/");
const LOCAL_ONLY_NAME = ["app", "log"].join(".");

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  envExtra: Record<string, string> = {},
): string {
  const res = NodeChildProcess.spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_AUTHOR_NAME: "Bot",
      GIT_AUTHOR_EMAIL: "12345+bot@users.noreply.github.com",
      GIT_COMMITTER_NAME: "Bot",
      GIT_COMMITTER_EMAIL: "12345+bot@users.noreply.github.com",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      ...envExtra,
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

describe("upstreamRepositories policy parsing", () => {
  it("validates owner/repo slugs and emits receipt entries", () => {
    const policy = parsePolicy(
      JSON.stringify({
        upstreamRepositories: [
          {
            repository: "pingdotgg/t3code",
            reason: "Public upstream repository synced via true 2-parent merge commits",
            issue: "#928",
          },
        ],
      }),
    );
    expect(policy.upstreamRepositories).toEqual([
      {
        repository: "pingdotgg/t3code",
        reason: "Public upstream repository synced via true 2-parent merge commits",
        issue: "#928",
      },
    ]);
    expect(policyReceiptEntries(policy)).toEqual([
      {
        subject: "hygiene.exceptions.json#/upstreamRepositories/0",
        reason: "Public upstream repository synced via true 2-parent merge commits",
        issue: "#928",
      },
    ]);
  });

  it("rejects malformed or traversal repository slugs", () => {
    for (const bad of [
      "https://github.com/pingdotgg/t3code",
      "../evil",
      "pingdotgg/..",
      "only-owner",
      "a/b/c",
      "owner/repo?x=1",
    ]) {
      expect(
        () =>
          parsePolicy(
            JSON.stringify({
              upstreamRepositories: [
                {
                  repository: bad,
                  reason: "Public upstream repository synced via true 2-parent merge commits",
                  issue: "#928",
                },
              ],
            }),
          ),
        bad,
      ).toThrow(PolicyError);
    }
  });
});

describe("scanCommits with verifiedUpstreamCommits", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRepo(): string {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hygiene-upstream-"));
    dirs.push(root);
    runGit(root, ["init", "-b", "main"]);
    NodeFS.writeFileSync(NodePath.join(root, "README.md"), "# base\n");
    runGit(root, ["add", "README.md"]);
    runGit(root, ["commit", "-m", "initial"]);
    return root;
  }

  it("skips public rules on verified upstream commits while enforcing merge-commit diff and private denylist", () => {
    const root = makeRepo();
    const baseSha = runGit(root, ["rev-parse", "HEAD"]);

    // Upstream branch with real contributor email, trailer email, forbidden home path in a file
    // we later strip, and a local-only log filename + annotated upstream tag.
    runGit(root, ["checkout", "-b", "upstream-branch"]);
    NodeFS.writeFileSync(NodePath.join(root, "upstream-kept.ts"), "export const ok = 1;\n");
    NodeFS.writeFileSync(NodePath.join(root, "stripped-only.ts"), `const p = "${HOME_SAMPLE}";\n`);
    NodeFS.writeFileSync(NodePath.join(root, LOCAL_ONLY_NAME), "upstream log\n");
    runGit(root, ["add", "."]);
    runGit(
      root,
      [
        "commit",
        "-m",
        `feat: upstream change\n\nTested at ${HOME_SAMPLE}\n\nCo-authored-by: Contrib <contrib@example.com>`,
      ],
      {
        GIT_AUTHOR_NAME: "Upstream Dev",
        GIT_AUTHOR_EMAIL: "upstream@example.com",
        GIT_COMMITTER_NAME: "Upstream Dev",
        GIT_COMMITTER_EMAIL: "upstream@example.com",
      },
    );
    const upstreamSha = runGit(root, ["rev-parse", "HEAD"]);
    runGit(root, ["tag", "-a", "v9.9.9-upstream", "-m", "upstream release"], {
      GIT_COMMITTER_NAME: "Upstream Dev",
      GIT_COMMITTER_EMAIL: "upstream@example.com",
    });

    // Merge into main as a clean 2-parent merge commit stripping the upstream-only files.
    runGit(root, ["checkout", "main"]);
    runGit(root, ["merge", "--no-commit", "--no-ff", upstreamSha]);
    runGit(root, ["rm", "-f", "stripped-only.ts", LOCAL_ONLY_NAME]);
    runGit(root, ["commit", "-m", "merge: sync upstream"]);
    const mergeSha = runGit(root, ["rev-parse", "HEAD"]);

    // Without verification, upstream commit fails on identities, trailer, home path, and tag.
    const unverified = scanCommits(root, [`${baseSha}..${mergeSha}`], {
      denylist: DENYLIST,
      policy: EMPTY_POLICY,
    });
    expect(unverified.some((f) => f.rule === "public:noreply-identity")).toBe(true);
    expect(unverified.some((f) => f.rule === "public:trailer-email")).toBe(true);
    expect(unverified.some((f) => f.rule === "public:home-paths")).toBe(true);

    // With verifiedUpstreamCommits containing only upstreamSha (not mergeSha), scan passes.
    const verified = scanCommits(root, [`${baseSha}..${mergeSha}`], {
      denylist: DENYLIST,
      policy: EMPTY_POLICY,
      verifiedUpstreamCommits: new Set([upstreamSha]),
    });
    expect(verified).toEqual([]);

    // Adding a local tag pointing to our merge commit with a non-noreply email still fails.
    runGit(root, ["tag", "-a", "v1.0.0-local", "-m", "local tag"], {
      GIT_COMMITTER_EMAIL: "local@example.com",
    });
    const withLocalTag = scanCommits(root, [`${baseSha}..${mergeSha}`], {
      denylist: DENYLIST,
      policy: EMPTY_POLICY,
      verifiedUpstreamCommits: new Set([upstreamSha]),
    });
    expect(withLocalTag.some((f) => f.rule === "public:noreply-identity")).toBe(true);
  });

  it("still catches private denylist leaks inside verified upstream commits and public leaks kept by the merge commit", () => {
    const root = makeRepo();
    const baseSha = runGit(root, ["rev-parse", "HEAD"]);

    // Case 1: verified upstream commit contains a private denylist hit in its message & patch.
    runGit(root, ["checkout", "-b", "upstream-private-leak"]);
    NodeFS.writeFileSync(
      NodePath.join(root, "kept.ts"),
      'export const h = "widget-secret.internal";\n',
    );
    runGit(root, ["add", "kept.ts"]);
    runGit(root, ["commit", "-m", "chore: mention widget-secret.internal"], {
      GIT_AUTHOR_EMAIL: "upstream@example.com",
      GIT_COMMITTER_EMAIL: "upstream@example.com",
    });
    const leakUpstreamSha = runGit(root, ["rev-parse", "HEAD"]);

    runGit(root, ["checkout", "main"]);
    runGit(root, ["merge", "--no-commit", "--no-ff", leakUpstreamSha]);
    runGit(root, ["rm", "-f", "kept.ts"]);
    runGit(root, ["commit", "-m", "merge: sync stripping kept.ts"]);
    const mergeAfterLeak = runGit(root, ["rev-parse", "HEAD"]);

    const privateFindings = scanCommits(root, [`${baseSha}..${mergeAfterLeak}`], {
      denylist: DENYLIST,
      policy: EMPTY_POLICY,
      verifiedUpstreamCommits: new Set([leakUpstreamSha]),
    });
    expect(privateFindings.some((f) => f.rule === "private:host-names")).toBe(true);

    // Case 2: verified upstream commit adds a forbidden public home path that the merge KEEPS.
    const base2 = mergeAfterLeak;
    runGit(root, ["checkout", "-b", "upstream-kept-home", baseSha]);
    NodeFS.writeFileSync(
      NodePath.join(root, "kept-home.ts"),
      `export const p = "${HOME_SAMPLE}";\n`,
    );
    runGit(root, ["add", "kept-home.ts"]);
    runGit(root, ["commit", "-m", "feat: add path"], {
      GIT_AUTHOR_EMAIL: "upstream@example.com",
      GIT_COMMITTER_EMAIL: "upstream@example.com",
    });
    const keptHomeUpstreamSha = runGit(root, ["rev-parse", "HEAD"]);

    runGit(root, ["checkout", "main"]);
    runGit(root, ["merge", "--no-ff", "-m", "merge: keep upstream file", keptHomeUpstreamSha]);
    const mergeKeepingHome = runGit(root, ["rev-parse", "HEAD"]);

    const keptFindings = scanCommits(root, [`${base2}..${mergeKeepingHome}`], {
      denylist: DENYLIST,
      policy: EMPTY_POLICY,
      verifiedUpstreamCommits: new Set([keptHomeUpstreamSha]),
    });
    // Caught on the merge commit itself via --diff-merges=first-parent.
    expect(keptFindings.some((f) => f.rule === "public:home-paths")).toBe(true);
    expect(
      keptFindings.every((f) => f.source.startsWith(`${mergeKeepingHome.slice(0, 12)}:`)),
    ).toBe(true);
  });
});
