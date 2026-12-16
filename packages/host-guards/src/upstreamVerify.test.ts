// oxlint-disable effecttsgo/node-builtin-import -- Real git + fakeGh tests for upstream merge verification in pushContentScan.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";
import { decidePush } from "./pushGuard.ts";

const UPSTREAM_HOME = ["", "Users", "upstreamdev", "src"].join("/");

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  opts: {
    readonly email?: string;
    readonly name?: string;
    readonly date?: string;
  } = {},
): string {
  const email = opts.email ?? "12345+tester@users.noreply.github.com";
  const name = opts.name ?? "Test Bot";
  const res = NodeChildProcess.spawnSync("/usr/bin/git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
      ...(opts.date ? { GIT_AUTHOR_DATE: opts.date, GIT_COMMITTER_DATE: opts.date } : {}),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

interface UpstreamFixture {
  readonly root: string;
  readonly config: HostGuardsConfig;
  readonly primaryDir: string;
  readonly worktreeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly probeLog: string;
  readonly stateFile: string;
  readonly setGhBehavior: (behavior: {
    readonly upstreamVisibility?: string;
    readonly compareMode?: "ahead" | "identical" | "diverged" | "mismatch" | "404";
    readonly allowedSha?: string;
  }) => void;
  readonly readCompareProbes: () => string[];
}

function makeFixture(declareUpstreamInBase = true): UpstreamFixture {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-upstream-verify-"));
  const sourceRoot = NodePath.join(root, "source");
  const dataRoot = NodePath.join(root, "data");
  const stateDir = NodePath.join(root, "state");
  const homeDir = NodePath.join(root, "home");
  const bareOrigin = NodePath.join(root, "origin.git");
  const primaryDir = NodePath.join(sourceRoot, "demo-app");
  const worktreeDir = NodePath.join(dataRoot, "demo-app", "sync-1");
  const fakeGh = NodePath.join(root, "fake-gh");
  const probeLog = NodePath.join(root, "gh-probes.log");
  const stateFile = NodePath.join(root, "gh-behavior.json");

  NodeFS.mkdirSync(sourceRoot, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(dataRoot, "demo-app"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(homeDir, ".config", "marscode"), { recursive: true });
  NodeFS.mkdirSync(bareOrigin, { recursive: true });
  NodeFS.mkdirSync(primaryDir, { recursive: true });

  NodeFS.writeFileSync(
    NodePath.join(homeDir, ".config", "marscode", "public-hygiene.denylist"),
    `@class host-names\nwidget-secret\\.internal\n`,
    { encoding: "utf8", mode: 0o600 },
  );

  const setGhBehavior: UpstreamFixture["setGhBehavior"] = (behavior) => {
    NodeFS.writeFileSync(stateFile, JSON.stringify(behavior), "utf8");
  };
  setGhBehavior({ upstreamVisibility: "public", compareMode: "ahead" });

  // Node-based fake gh script supporting both visibility queries and compare ancestor probes.
  NodeFS.writeFileSync(
    fakeGh,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const endpoint = args.find((a) => a.startsWith("repos/")) || "";
const behavior = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (endpoint.includes("/compare/")) {
  if (
    process.env.GH_HOST !== "github.com" ||
    process.env.GH_PROMPT_DISABLED !== "1" ||
    process.env.GITHUB_API_URL ||
    process.env.GH_ENTERPRISE_TOKEN ||
    process.env.GITHUB_ENTERPRISE_TOKEN ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.SSL_CERT_FILE ||
    process.env.SSL_CERT_DIR ||
    process.env.NODE_EXTRA_CA_CERTS
  ) {
    process.exit(9);
  }
  fs.appendFileSync(${JSON.stringify(probeLog)}, endpoint + "\\n");
  const m = endpoint.match(/^repos\\/([^/]+\\/[^/]+)\\/compare\\/([0-9a-f]+)\\.\\.\\.HEAD/);
  const sha = m ? m[2] : "";
  if (behavior.allowedSha && behavior.allowedSha.toLowerCase() !== sha.toLowerCase()) {
    process.exit(1);
  }
  const mode = behavior.compareMode || "ahead";
  if (mode === "404") process.exit(1);
  if (mode === "diverged") {
    process.stdout.write("diverged\\t1\\t" + sha + "\\n");
    process.exit(0);
  }
  if (mode === "mismatch") {
    process.stdout.write("ahead\\t0\\t" + "0".repeat(40) + "\\n");
    process.exit(0);
  }
  process.stdout.write(mode + "\\t0\\t" + sha + "\\n");
  process.exit(0);
}
if (endpoint === "repos/upstream-org/t3code") {
  process.stdout.write((behavior.upstreamVisibility || "public") + "\\n");
  process.exit(0);
}
process.stdout.write("public\\n");
`,
    { mode: 0o755 },
  );

  runGit(bareOrigin, ["init", "--bare", "-b", "main"]);
  runGit(primaryDir, ["init", "-b", "main"]);
  runGit(primaryDir, ["remote", "add", "origin", bareOrigin]);
  NodeFS.writeFileSync(NodePath.join(primaryDir, "README.md"), "# Demo\n", "utf8");
  if (declareUpstreamInBase) {
    NodeFS.writeFileSync(
      NodePath.join(primaryDir, "hygiene.exceptions.json"),
      JSON.stringify(
        {
          upstreamRepositories: [
            {
              repository: "upstream-org/t3code",
              reason: "Public upstream repository synced via true 2-parent merge commits",
              issue: "#928",
            },
          ],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }
  runGit(primaryDir, ["add", "."]);
  runGit(primaryDir, ["commit", "-m", "initial commit"]);
  runGit(primaryDir, ["push", "-u", "origin", "main"]);
  runGit(primaryDir, ["remote", "set-head", "origin", "main"]);
  runGit(primaryDir, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/example-org/demo-app.git",
  ]);
  runGit(primaryDir, [
    "config",
    `url.${bareOrigin}.insteadOf`,
    "https://github.com/example-org/demo-app.git",
  ]);
  runGit(primaryDir, ["worktree", "add", worktreeDir, "-b", "merge/upstream-test"]);

  const cfgPath = NodePath.join(root, "host-guards.json");
  NodeFS.writeFileSync(
    cfgPath,
    JSON.stringify({
      orgs: ["example-org"],
      sourceRoot,
      dataRoot,
      stateDir,
      queueRoot: NodePath.join(dataRoot, ".ship-queue"),
      realGit: "/usr/bin/git",
      realGh: fakeGh,
    }),
    "utf8",
  );
  const config = loadHostConfig({ configPath: cfgPath, homeDir });
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GH_HOST: "evil.example.test",
    GITHUB_API_URL: "https://evil.example.test/api",
    GH_ENTERPRISE_TOKEN: "forged",
    HTTPS_PROXY: "http://127.0.0.1:9999",
    https_proxy: "http://127.0.0.1:9999",
    SSL_CERT_FILE: "/tmp/fake-ca.pem",
    SSL_CERT_DIR: "/tmp/fake-ca-dir",
    NODE_EXTRA_CA_CERTS: "/tmp/fake-ca.pem",
  };

  return {
    root,
    config,
    primaryDir,
    worktreeDir,
    env,
    probeLog,
    stateFile,
    setGhBehavior,
    readCompareProbes: () =>
      NodeFS.existsSync(probeLog)
        ? NodeFS.readFileSync(probeLog, "utf8").trim().split("\n").filter(Boolean)
        : [],
  };
}

/** Creates an upstream DAG with an internal future-clock-skewed merge commit and real contributor emails. */
function buildUpstreamHistory(cwd: string): string {
  const base = runGit(cwd, ["rev-parse", "HEAD"]);
  runGit(cwd, ["checkout", "-b", "tmp-upstream-side", base]);
  NodeFS.writeFileSync(NodePath.join(cwd, "upstream-side.ts"), "export const side = 1;\n", "utf8");
  runGit(cwd, ["add", "upstream-side.ts"]);
  runGit(cwd, ["commit", "-m", "feat: side\n\nCo-authored-by: Side <side@example.com>"], {
    name: "Side Dev",
    email: "side@example.com",
    date: "2030-01-02T00:00:00Z",
  });
  const sideSha = runGit(cwd, ["rev-parse", "HEAD"]);

  runGit(cwd, ["checkout", "-b", "tmp-upstream-main", base]);
  NodeFS.writeFileSync(NodePath.join(cwd, "upstream-ok.ts"), "export const ok = 2;\n", "utf8");
  NodeFS.writeFileSync(
    NodePath.join(cwd, "omitted-nitro.ts"),
    `export const p = "${UPSTREAM_HOME}";\n`,
    "utf8",
  );
  runGit(cwd, ["add", "upstream-ok.ts", "omitted-nitro.ts"]);
  runGit(
    cwd,
    [
      "commit",
      "-m",
      `feat: main\n\nFrom ${UPSTREAM_HOME}\n\nCo-authored-by: Main <main@example.com>`,
    ],
    {
      name: "Upstream Author",
      email: "upstream-author@example.com",
      date: "2030-01-01T00:00:00Z",
    },
  );
  // Internal upstream merge commit with future clock skew so --topo-order is exercised.
  runGit(cwd, ["merge", "--no-ff", "-m", "Merge upstream PR #42", sideSha], {
    name: "Upstream Maintainer",
    email: "maintainer@example.com",
    date: "2030-01-03T00:00:00Z",
  });
  const upstreamTip = runGit(cwd, ["rev-parse", "HEAD"]);
  runGit(cwd, ["checkout", "merge/upstream-test"]);
  runGit(cwd, ["branch", "-D", "tmp-upstream-side", "tmp-upstream-main"]);
  return upstreamTip;
}

describe("upstreamVerify push integration", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows verified 2-parent upstream merges with a single live probe, writes no writable cache, and skips probes on non-merge pushes", () => {
    const fx = makeFixture(true);
    dirs.push(fx.root);

    // Non-merge commit makes 0 compare probes.
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "normal.txt"), "hello\n", "utf8");
    runGit(fx.worktreeDir, ["add", "normal.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "feat: normal"]);
    const normalRes = decidePush(
      ["origin", "HEAD:feat/normal"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(normalRes.verdict, normalRes.reason).toBe("allow");
    expect(fx.readCompareProbes()).toEqual([]);

    // Reset back to main and build a 2-parent upstream merge stripping omitted-nitro.ts.
    runGit(fx.worktreeDir, ["reset", "--hard", "origin/main"]);
    const upstreamTip = buildUpstreamHistory(fx.worktreeDir);
    runGit(fx.worktreeDir, ["merge", "--no-commit", "--no-ff", upstreamTip]);
    runGit(fx.worktreeDir, ["rm", "-f", "omitted-nitro.ts"]);
    runGit(fx.worktreeDir, ["commit", "-m", "merge: sync upstream"], {
      date: "2026-12-16T15:00:00Z",
    });

    // Fail-closed first: 404 must deny AND must NOT poison the cache.
    fx.setGhBehavior({ upstreamVisibility: "public", compareMode: "404" });
    const denied404 = decidePush(
      ["origin", "HEAD:merge/upstream-test"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(denied404.verdict).toBe("deny");
    expect(denied404.reason).toContain("public:noreply-identity");

    // Once API recovers (ahead, behind_by=0, merge_base=upstreamTip), push passes with 1 new probe!
    NodeFS.rmSync(fx.probeLog, { force: true });
    fx.setGhBehavior({
      upstreamVisibility: "public",
      compareMode: "ahead",
      allowedSha: upstreamTip,
    });
    const allowed = decidePush(
      ["origin", "HEAD:merge/upstream-test"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(allowed.verdict, allowed.reason).toBe("allow");
    expect(fx.readCompareProbes()).toEqual([
      `repos/upstream-org/t3code/compare/${upstreamTip}...HEAD?per_page=1`,
    ]);

    // No same-user-writable positive cache is persisted, so a forged state file cannot spoof verification.
    expect(
      NodeFS.existsSync(NodePath.join(fx.config.stateDir, "verified-upstream-commits.json")),
    ).toBe(false);
    NodeFS.rmSync(fx.probeLog, { force: true });
    const liveAgain = decidePush(
      ["origin", "HEAD:merge/upstream-test"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(liveAgain.verdict, liveAgain.reason).toBe("allow");
    expect(fx.readCompareProbes()).toEqual([
      `repos/upstream-org/t3code/compare/${upstreamTip}...HEAD?per_page=1`,
    ]);
  });

  it("fails closed on diverged/mismatched compare, private upstream, unverified commits, kept forbidden paths, and private denylist hits", () => {
    const fx = makeFixture(true);
    dirs.push(fx.root);
    const upstreamTip = buildUpstreamHistory(fx.worktreeDir);
    runGit(fx.worktreeDir, ["merge", "--no-commit", "--no-ff", upstreamTip]);
    runGit(fx.worktreeDir, ["rm", "-f", "omitted-nitro.ts"]);
    runGit(fx.worktreeDir, ["commit", "-m", "merge: sync upstream"]);

    // 1. Diverged compare (behind_by=1) -> deny.
    fx.setGhBehavior({ upstreamVisibility: "public", compareMode: "diverged" });
    expect(
      decidePush(["origin", "HEAD:merge/upstream-test"], fx.worktreeDir, fx.env, [], fx.config, {
        testMode: true,
      }).verdict,
    ).toBe("deny");

    // 2. Mismatched merge_base_commit.sha -> deny.
    fx.setGhBehavior({ upstreamVisibility: "public", compareMode: "mismatch" });
    expect(
      decidePush(["origin", "HEAD:merge/upstream-test"], fx.worktreeDir, fx.env, [], fx.config, {
        testMode: true,
      }).verdict,
    ).toBe("deny");

    // 3. Declared upstream repo is private (not public) -> deny.
    NodeFS.rmSync(NodePath.join(fx.config.stateDir, "repo-visibility.json"), { force: true });
    fx.setGhBehavior({ upstreamVisibility: "private", compareMode: "ahead" });
    expect(
      decidePush(["origin", "HEAD:merge/upstream-test"], fx.worktreeDir, fx.env, [], fx.config, {
        testMode: true,
      }).verdict,
    ).toBe("deny");

    // Clear cached private visibility and switch upstream back to public+ahead.
    NodeFS.rmSync(NodePath.join(fx.config.stateDir, "repo-visibility.json"), { force: true });
    fx.setGhBehavior({
      upstreamVisibility: "public",
      compareMode: "ahead",
      allowedSha: upstreamTip,
    });

    // 4. Adding a MarsCode commit with a non-noreply email after the merge commit -> deny.
    NodeFS.writeFileSync(NodePath.join(fx.worktreeDir, "after.txt"), "after\n", "utf8");
    runGit(fx.worktreeDir, ["add", "after.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "fix: after"], { email: "personal@example.com" });
    const afterRes = decidePush(
      ["origin", "HEAD:merge/upstream-test"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(afterRes.verdict).toBe("deny");
    expect(afterRes.reason).toContain("public:noreply-identity");

    // 5. Merge commit that KEEPS forbidden public path in tree -> deny on merge commit diff.
    runGit(fx.worktreeDir, ["reset", "--hard", "origin/main"]);
    runGit(fx.worktreeDir, ["merge", "--no-ff", "-m", "merge: keep forbidden", upstreamTip]);
    const keptRes = decidePush(
      ["origin", "HEAD:merge/upstream-test"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(keptRes.verdict).toBe("deny");
    expect(keptRes.reason).toContain("public:home-paths");

    // 6. Verified upstream commit containing a private denylist hit -> deny.
    runGit(fx.worktreeDir, ["reset", "--hard", "origin/main"]);
    runGit(fx.worktreeDir, ["checkout", "-b", "tmp-private-hit"]);
    NodeFS.writeFileSync(
      NodePath.join(fx.worktreeDir, "priv.txt"),
      "widget-secret.internal\n",
      "utf8",
    );
    runGit(fx.worktreeDir, ["add", "priv.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "upstream commit with private denylist string"], {
      email: "upstream@example.com",
    });
    const privUpstream = runGit(fx.worktreeDir, ["rev-parse", "HEAD"]);
    runGit(fx.worktreeDir, ["checkout", "merge/upstream-test"]);
    runGit(fx.worktreeDir, ["branch", "-D", "tmp-private-hit"]);
    runGit(fx.worktreeDir, ["merge", "--no-commit", "--no-ff", privUpstream]);
    runGit(fx.worktreeDir, ["rm", "-f", "priv.txt"]);
    runGit(fx.worktreeDir, ["commit", "-m", "merge: strip priv.txt"]);
    fx.setGhBehavior({
      upstreamVisibility: "public",
      compareMode: "ahead",
      allowedSha: privUpstream,
    });
    const privRes = decidePush(
      ["origin", "HEAD:merge/upstream-test"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(privRes.verdict).toBe("deny");
    expect(privRes.reason).toContain("private:host-names");
  });

  it("refuses untrusted branch edits adding upstreamRepositories when BASE has none", () => {
    const fx = makeFixture(false);
    dirs.push(fx.root);
    const upstreamTip = buildUpstreamHistory(fx.worktreeDir);
    runGit(fx.worktreeDir, ["merge", "--no-commit", "--no-ff", upstreamTip]);
    runGit(fx.worktreeDir, ["rm", "-f", "omitted-nitro.ts"]);
    NodeFS.writeFileSync(
      NodePath.join(fx.worktreeDir, "hygiene.exceptions.json"),
      JSON.stringify({
        upstreamRepositories: [
          {
            repository: "upstream-org/t3code",
            reason: "Attempted self-approval from untrusted branch",
            issue: "#928",
          },
        ],
      }),
      "utf8",
    );
    runGit(fx.worktreeDir, ["add", "hygiene.exceptions.json"]);
    runGit(fx.worktreeDir, ["commit", "-m", "merge: attempt policy injection"]);
    const res = decidePush(
      ["origin", "HEAD:merge/upstream-test"],
      fx.worktreeDir,
      fx.env,
      [],
      fx.config,
      { testMode: true },
    );
    expect(res.verdict).toBe("deny");
    expect(res.reason).toContain("protected scanner allowlist");
  });
});
