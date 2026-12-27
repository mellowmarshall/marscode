// oxlint-disable effecttsgo/node-builtin-import -- Real git repository + real C compiler build + atomic install tests for source-built Cerno plugin.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { resolvePluginCliPaths } from "./PluginCliCatalog.ts";
import { inspectCernoPluginStatus } from "./PluginCernoInspect.ts";
import { reconcileCernoPlugin } from "./PluginCernoOps.ts";

const cleanupDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function runSync(cmd: string, args: ReadonlyArray<string>, cwd: string): string {
  return NodeChildProcess.execFileSync(cmd, [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createFakeCernoUpstreamRepo(
  rootDir: string,
  versionLabel: string,
): {
  readonly repoDir: string;
  readonly headSha: string;
} {
  const repoDir = NodePath.join(rootDir, "upstream-cernibundus");
  NodeFS.mkdirSync(NodePath.join(repoDir, "native", "c"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(repoDir, "code"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(repoDir, "models"), { recursive: true });

  runSync("git", ["init", "-b", "main"], repoDir);
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "native", "c", "cernibundus_o1_s4.c"),
    [
      "#include <stdio.h>",
      "#include <string.h>",
      "int main(int argc, char **argv) {",
      "  const char *base = argc > 0 && argv[0] ? strrchr(argv[0], '/') : NULL;",
      '  base = base ? base + 1 : (argc > 0 && argv[0] ? argv[0] : "");',
      '  if (strcmp(base, "cerno") != 0) {',
      '    fprintf(stderr, "Usage: %s <model.cerno>\\n", argc > 0 ? argv[0] : "cernibundus_o1_s4");',
      "    return 2;",
      "  }",
      `  printf("cerno ${versionLabel}\\n");`,
      "  return 0;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "Makefile"),
    [
      "CC ?= cc",
      "all: native/c/cernibundus_o1_s4",
      "native/c/cernibundus_o1_s4: native/c/cernibundus_o1_s4.c",
      "\t$(CC) -O2 -std=c11 -o $@ $<",
      "",
    ].join("\n"),
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "code", "cerno_telemetry.py"),
    "#!/usr/bin/env python3\nprint('ok')\n",
    "utf8",
  );
  NodeFS.writeFileSync(NodePath.join(repoDir, "code", "cerno_mcp.py"), "# helper\n", "utf8");
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "models", "cernibundus_ssm.int8.cerno"),
    "FAKE_MODEL_BYTES",
    "utf8",
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "models", "cernibundus_ssm.int8.cerno.cutoffs"),
    "eof_threshold=0.71\n",
    "utf8",
  );
  runSync("git", ["add", "."], repoDir);
  runSync("git", ["commit", "-m", `release ${versionLabel}`], repoDir);
  const headSha = runSync("git", ["rev-parse", "HEAD"], repoDir);
  return { repoDir, headSha };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    NodeFS.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

const isLinuxX64 =
  HostProcess.Platform.defaultValue() === "linux" &&
  HostProcess.Architecture.defaultValue() === "x64";

describe("PluginCernoOps", () => {
  it("reports unsupported cleanly on ARM64 / macOS without attempting build", async () => {
    const dir = mkTempDir("t3-cerno-arm-");
    const paths = resolvePluginCliPaths(NodePath.join(dir, ".local"));

    const inspected = inspectCernoPluginStatus({
      enabled: true,
      paths,
      platform: "darwin",
      arch: "arm64",
    });
    expect(inspected.installed.status).toBe("unsupported");
    expect(inspected.installed.detail).toContain("linux-x64");
    expect(inspected.blocker?.item).toBe("cerno");

    const res = await reconcileCernoPlugin({
      enabled: true,
      paths,
      homeDir: dir,
      platform: "linux",
      arch: "arm64",
    });
    expect(res.action).toBe("unsupported");
    expect(NodeFS.existsSync(NodePath.join(paths.binDir, "cerno"))).toBe(false);
  });

  it.runIf(isLinuxX64)(
    "clones, builds, smoke-tests, atomically installs, skips unchanged, upgrades on new commit, and uninstalls cerno",
    async () => {
      const root = mkTempDir("t3-cerno-e2e-");
      const homeDir = NodePath.join(root, "home");
      const prefix = NodePath.join(homeDir, ".local");
      NodeFS.mkdirSync(homeDir, { recursive: true });
      const paths = resolvePluginCliPaths(prefix);

      const { repoDir: upstreamRepo, headSha: v1Sha } = createFakeCernoUpstreamRepo(root, "2.2.0");

      // 1. Missing before reconcile
      const before = inspectCernoPluginStatus({
        enabled: true,
        paths,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(before.installed.status).toBe("missing");

      // 2. First reconcile clones, builds, smoke-tests, and installs atomically
      const first = await reconcileCernoPlugin({
        enabled: true,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(first.action).toBe("installed");
      expect(first.commitSha).toBe(v1Sha);

      const installedBin = NodePath.join(paths.binDir, "cerno");
      expect(runSync(installedBin, ["--version"], root)).toBe("cerno 2.2.0");
      expect(
        NodeFS.lstatSync(NodePath.join(paths.binDir, "cerno-monitor-guard")).isSymbolicLink(),
      ).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(paths.cernoShareDir, "cerno_mcp.py"))).toBe(true);
      expect(
        NodeFS.existsSync(
          NodePath.join(paths.cernoShareDir, "models", "cernibundus_ssm.int8.cerno"),
        ),
      ).toBe(true);

      const afterInstall = inspectCernoPluginStatus({
        enabled: true,
        paths,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(afterInstall.installed.status).toBe("installed");
      expect(afterInstall.installed.version).toBe(v1Sha.slice(0, 12));
      expect(afterInstall.sourcePlugin.commitSha).toBe(v1Sha);
      expect(afterInstall.blocker).toBeUndefined();

      // 3. Reconciling again with no upstream commit skips rebuild
      const second = await reconcileCernoPlugin({
        enabled: true,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(second.action).toBe("skipped");
      expect(second.commitSha).toBe(v1Sha);

      // 4. Push a new commit upstream -> pulls, rebuilds, upgrades atomically
      NodeFS.writeFileSync(
        NodePath.join(upstreamRepo, "native", "c", "cernibundus_o1_s4.c"),
        [
          "#include <stdio.h>",
          "#include <string.h>",
          "int main(int argc, char **argv) {",
          "  const char *base = argc > 0 && argv[0] ? strrchr(argv[0], '/') : NULL;",
          '  base = base ? base + 1 : (argc > 0 && argv[0] ? argv[0] : "");',
          '  if (strcmp(base, "cerno") != 0) return 2;',
          '  printf("cerno 2.3.0\\n");',
          "  return 0;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      runSync("git", ["add", "."], upstreamRepo);
      runSync("git", ["commit", "-m", "release 2.3.0"], upstreamRepo);
      const v2Sha = runSync("git", ["rev-parse", "HEAD"], upstreamRepo);

      const upgraded = await reconcileCernoPlugin({
        enabled: true,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(upgraded.action).toBe("installed");
      expect(upgraded.commitSha).toBe(v2Sha);
      expect(runSync(installedBin, ["--version"], root)).toBe("cerno 2.3.0");

      // 5. Disabling the plugin removes MarsCode-managed binaries cleanly
      const removed = await reconcileCernoPlugin({
        enabled: false,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(removed.action).toBe("removed");
      expect(NodeFS.existsSync(installedBin)).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(paths.binDir, "cerno-monitor-guard"))).toBe(false);
    },
  );

  it("refuses to delete a non-empty custom repoDir without .git and detects broken cerno symlinks", async () => {
    const root = mkTempDir("t3-cerno-guards-");
    const homeDir = NodePath.join(root, "home");
    const prefix = NodePath.join(homeDir, ".local");
    const customDir = NodePath.join(root, "custom-nonempty");
    NodeFS.mkdirSync(customDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(customDir, "keep.txt"), "important\n", "utf8");
    const paths = resolvePluginCliPaths(prefix);

    const refused = await reconcileCernoPlugin({
      enabled: true,
      paths,
      homeDir,
      platform: "linux",
      arch: "x64",
      repoDir: customDir,
      repoUrl: NodePath.join(root, "missing-repo"),
    });
    expect(refused.action).toBe("failed");
    expect(refused.detail).toContain("refusing to overwrite non-empty custom cerno repoDir");
    expect(NodeFS.readFileSync(NodePath.join(customDir, "keep.txt"), "utf8")).toBe("important\n");

    // Broken helper symlink must report stale, not installed
    NodeFS.mkdirSync(paths.binDir, { recursive: true });
    const binPath = NodePath.join(paths.binDir, "cerno");
    NodeFS.writeFileSync(binPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    NodeFS.symlinkSync("nonexistent-target", NodePath.join(paths.binDir, "cerno-monitor-guard"));
    const inspected = inspectCernoPluginStatus({
      enabled: true,
      paths,
      platform: "linux",
      arch: "x64",
    });
    expect(inspected.installed.status).toBe("stale");
  });

  it.runIf(isLinuxX64)(
    "preserves and restores displaced independent binaries, protects custom and symlinked checkouts, and does not overwrite user-replaced binaries on upgrade",
    async () => {
      const root = mkTempDir("t3-cerno-displaced-");
      const homeDir = NodePath.join(root, "home");
      const prefix = NodePath.join(homeDir, ".local");
      NodeFS.mkdirSync(homeDir, { recursive: true });
      const paths = resolvePluginCliPaths(prefix);
      const { repoDir: upstreamRepo } = createFakeCernoUpstreamRepo(root, "2.4.0");

      // 1. Pre-existing independent cerno binary, custom cerno-monitor-guard script, and matching-target cerno-exec symlink
      NodeFS.mkdirSync(paths.binDir, { recursive: true });
      const cernoBin = NodePath.join(paths.binDir, "cerno");
      const guardBin = NodePath.join(paths.binDir, "cerno-monitor-guard");
      const execLink = NodePath.join(paths.binDir, "cerno-exec");
      const origCernoContent = "#!/bin/sh\necho independent-cerno\n";
      const origGuardContent = "#!/bin/sh\necho independent-guard\n";
      NodeFS.writeFileSync(cernoBin, origCernoContent, { mode: 0o755 });
      NodeFS.writeFileSync(guardBin, origGuardContent, { mode: 0o755 });
      NodeFS.symlinkSync("cerno", execLink);

      // Install MarsCode cerno -> preserves original files and matching-target helper symlinks aside
      const installed = await reconcileCernoPlugin({
        enabled: true,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(installed.action).toBe("installed");
      expect(runSync(cernoBin, ["--version"], root)).toBe("cerno 2.4.0");
      expect(NodeFS.readFileSync(NodePath.join(paths.legacyAsideDir, "cerno"), "utf8")).toBe(
        origCernoContent,
      );
      expect(
        NodeFS.readFileSync(NodePath.join(paths.legacyAsideDir, "cerno-monitor-guard"), "utf8"),
      ).toBe(origGuardContent);
      expect(NodeFS.readlinkSync(NodePath.join(paths.legacyAsideDir, "cerno-exec"))).toBe("cerno");

      // Disable MarsCode cerno -> removes MarsCode binary and restores original user executables and helper symlinks
      const disabled = await reconcileCernoPlugin({
        enabled: false,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(disabled.action).toBe("removed");
      expect(NodeFS.readFileSync(cernoBin, "utf8")).toBe(origCernoContent);
      expect(NodeFS.readFileSync(guardBin, "utf8")).toBe(origGuardContent);
      expect(NodeFS.readlinkSync(execLink)).toBe("cerno");

      // 2. Custom unmanaged git checkout with dirty tracked file on custom branch must NEVER be reset
      const customCheckout = NodePath.join(root, "user-cernibundus");
      runSync("git", ["clone", upstreamRepo, customCheckout], root);
      runSync("git", ["checkout", "-b", "user-feature"], customCheckout);
      const trackedFile = NodePath.join(customCheckout, "code", "cerno_mcp.py");
      NodeFS.writeFileSync(trackedFile, "# uncommitted user edit\n", "utf8");

      const customRes = await reconcileCernoPlugin({
        enabled: true,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
        repoDir: customCheckout,
      });
      expect(customRes.action).toBe("installed");
      expect(runSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], customCheckout)).toBe(
        "user-feature",
      );
      expect(NodeFS.readFileSync(trackedFile, "utf8")).toBe("# uncommitted user edit\n");

      // 3. If user manually replaces MarsCode's cerno binary after an earlier displacement,
      // neither an upstream upgrade nor disabling overwrites or deletes the user's replacement.
      const userOverride = "#!/bin/sh\necho user-override\n";
      NodeFS.writeFileSync(cernoBin, userOverride, { mode: 0o755 });
      NodeFS.writeFileSync(
        NodePath.join(upstreamRepo, "native", "c", "cernibundus_o1_s4.c"),
        [
          "#include <stdio.h>",
          "int main(void) {",
          '  printf("cerno 2.5.0\\n");',
          "  return 0;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      runSync("git", ["add", "."], upstreamRepo);
      runSync("git", ["commit", "-m", "release 2.5.0"], upstreamRepo);
      const upgradeOverUser = await reconcileCernoPlugin({
        enabled: true,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(upgradeOverUser.action).toBe("skipped");
      expect(NodeFS.readFileSync(cernoBin, "utf8")).toBe(userOverride);

      await reconcileCernoPlugin({
        enabled: false,
        paths,
        homeDir,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(NodeFS.readFileSync(cernoBin, "utf8")).toBe(userOverride);

      // 4. Symlink placed at managed plugin-repos/cernibundus pointing to a user repo is refused cleanly.
      const symlinkRoot = mkTempDir("t3-cerno-symlink-");
      const symlinkPaths = resolvePluginCliPaths(NodePath.join(symlinkRoot, ".local"));
      const managedRepoPath = NodePath.join(symlinkPaths.pluginReposDir, "cernibundus");
      NodeFS.mkdirSync(symlinkPaths.pluginReposDir, { recursive: true });
      NodeFS.symlinkSync(customCheckout, managedRepoPath);
      const symlinkRes = await reconcileCernoPlugin({
        enabled: true,
        paths: symlinkPaths,
        homeDir: symlinkRoot,
        platform: "linux",
        arch: "x64",
        repoUrl: upstreamRepo,
      });
      expect(symlinkRes.action).toBe("failed");
      expect(symlinkRes.detail).toContain("symlinked cerno repoDir");
      expect(NodeFS.readFileSync(trackedFile, "utf8")).toBe("# uncommitted user edit\n");
    },
  );
});
