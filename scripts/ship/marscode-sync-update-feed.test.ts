// oxlint-disable effecttsgo/node-builtin-import -- Tests for marscode-sync generic HTTPS update-feed publisher and planning.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { parseCliArgs } from "./marscode-sync-cli.ts";
import {
  parseFleetDeployConfig,
  type FleetHostConfig,
  type UpdateFeedConfig,
} from "./marscode-sync-fleet-config.ts";
import {
  formatFleetDryRunLines,
  loadFleetDeployForSync,
  type CommandRunner,
} from "./marscode-sync-fleet.ts";
import { SYNC_BINARY_TARGETS } from "./marscode-sync-catalog.ts";
import { emptySyncState, parseSyncState, planSync } from "./marscode-sync-plan.ts";
import {
  compareNightlyVersions,
  computeFileSha256,
  copyFileAtomic,
  formatUpdateFeedDryRunLine,
  NIGHTLY_LINUX_MANIFEST_NAME,
  pruneUpdateFeed,
  publishUpdateFeedRelease,
  resolveFeedAppBootstrapSrc,
  rewriteGenericManifestForVersionDir,
  withDatabaseMigration,
} from "./marscode-sync-update-feed.ts";
import { runUpdateFeedSync } from "./marscode-sync-update-feed-run.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const ELF_APPIMAGE_STUB = Buffer.concat([
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  Buffer.from("appimage-payload-bytes"),
]);

const SAMPLE_FEED: UpdateFeedConfig = {
  dir: "/var/tmp/marscode-test/update-feed",
  url: "https://updates.example.test:8444",
  keepReleases: 3,
};

const SAMPLE_HOSTS: ReadonlyArray<FleetHostConfig> = [
  { name: "server-a", ssh: "server-a", kind: "linux-x64-server", delivery: "feed" },
  { name: "server-b", ssh: "server-b", kind: "linux-x64-server", delivery: "feed" },
  { name: "mac-laptop", ssh: "mac-laptop", kind: "macos-arm64-app", delivery: "ssh" },
];

const ALL_BINS = new Set(SYNC_BINARY_TARGETS.map((t) => t.binName));

describe("fleet-deploy.json updateFeed and delivery config", () => {
  it("parses valid updateFeed with feed-delivered hosts (with or without ssh) and normalizes trailing slashes", () => {
    const parsed = parseFleetDeployConfig(
      JSON.stringify({
        schema: 1,
        updateFeed: {
          dir: "/var/tmp/marscode-test/update-feed",
          url: "https://updates.example.test:8444///",
        },
        hosts: [
          { name: "srv-a", kind: "linux-x64-server", delivery: "feed" },
          { name: "srv-b", ssh: "srv-b", kind: "linux-x64-server", delivery: "ssh" },
          { name: "mac-a", ssh: "mac-a", kind: "macos-arm64-app" },
        ],
      }),
    );
    expect(parsed.updateFeed).toEqual({
      dir: "/var/tmp/marscode-test/update-feed",
      url: "https://updates.example.test:8444",
      keepReleases: 3,
    });
    expect(parsed.hosts[0]).toMatchObject({ name: "srv-a", ssh: "srv-a", delivery: "feed" });
    expect(parsed.hosts[1]).toMatchObject({ name: "srv-b", ssh: "srv-b", delivery: "ssh" });
  });

  it("rejects insecure feed URLs, relative feed dirs, bad keepReleases, and invalid delivery combos", () => {
    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          updateFeed: { dir: "/var/tmp/feed", url: "http://updates.example.test:8444" },
          hosts: [],
        }),
      ),
    ).toThrow(/https:\/\//);

    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          updateFeed: { dir: "/var/tmp/feed", url: "https://u:p@updates.example.test:8444" },
          hosts: [],
        }),
      ),
    ).toThrow(/https:\/\//);

    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          updateFeed: { dir: "relative/feed", url: "https://updates.example.test:8444" },
          hosts: [],
        }),
      ),
    ).toThrow(/updateFeed\.dir/);

    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          updateFeed: {
            dir: "/var/tmp/feed",
            url: "https://updates.example.test:8444",
            keepReleases: 0,
          },
          hosts: [],
        }),
      ),
    ).toThrow(/keepReleases/);

    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          hosts: [{ name: "srv-a", kind: "linux-x64-server", delivery: "feed" }],
        }),
      ),
    ).toThrow(/without an updateFeed section/);

    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          updateFeed: { dir: "/var/tmp/feed", url: "https://updates.example.test:8444" },
          hosts: [{ name: "mac", kind: "macos-arm64-app", delivery: "feed" }],
        }),
      ),
    ).toThrow(/invalid ssh target/);

    const macFeedConfig = parseFleetDeployConfig(
      JSON.stringify({
        schema: 1,
        updateFeed: { dir: "/var/tmp/feed", url: "https://updates.example.test:8444" },
        hosts: [{ name: "mac", ssh: "mac-host", kind: "macos-arm64-app", delivery: "feed" }],
      }),
    );
    expect(macFeedConfig.hosts[0]).toMatchObject({
      name: "mac",
      ssh: "mac-host",
      kind: "macos-arm64-app",
      delivery: "feed",
    });
  });

  it("round-trips updateFeed state through parseSyncState", () => {
    const parsed = parseSyncState(
      JSON.stringify({
        version: 1,
        targets: {},
        updateFeed: {
          sha: "abcdef1234567890",
          version: "0.1.12-nightly.20261209.75000",
          appImageFile: "T3-Code-Nightly-x86_64.AppImage",
        },
      }),
    );
    expect(parsed.updateFeed).toEqual({
      sha: "abcdef1234567890",
      version: "0.1.12-nightly.20261209.75000",
      appImageFile: "T3-Code-Nightly-x86_64.AppImage",
    });
  });

  it("parses --install-app in marscode-sync CLI options", () => {
    const root = makeTempDir("marscode-cli-install-app-");
    const opts = parseCliArgs(["--data-root", root, "--install-app"]);
    expect(opts.installApp).toBe(true);
    const defaultOpts = parseCliArgs(["--data-root", root]);
    expect(defaultOpts.installApp).toBe(false);
  });
});

describe("nightly-linux.yml manifest rewriting and atomic feed publishing", () => {
  const version = "0.1.12-nightly.20261209.75000";
  const sampleManifest = [
    `version: ${version}`,
    "files:",
    "  - url: T3-Code-Nightly-x86_64.AppImage",
    "    sha512: abc123==",
    "    size: 254343195",
    "    blockMapSize: 264123",
    "path: T3-Code-Nightly-x86_64.AppImage",
    "sha512: abc123==",
    "releaseDate: '2026-12-09T20:30:00.000Z'",
    "",
  ].join("\n");

  it("rewrites files[].url and top-level path into immutable v<version>/ directory without touching other sections", () => {
    const withNotes = `${sampleManifest}releaseNotes:\n  - url: keep-me-untouched\n`;
    const result = rewriteGenericManifestForVersionDir(withNotes, version);
    expect(result.appImageFile).toBe("T3-Code-Nightly-x86_64.AppImage");
    expect(result.referencedFiles).toEqual(["T3-Code-Nightly-x86_64.AppImage"]);
    expect(result.manifestYaml).toContain(`- url: v${version}/T3-Code-Nightly-x86_64.AppImage`);
    expect(result.manifestYaml).toContain(`\npath: v${version}/T3-Code-Nightly-x86_64.AppImage\n`);
    expect(result.manifestYaml).toContain("  - url: keep-me-untouched");

    // Idempotent if already prefixed
    const second = rewriteGenericManifestForVersionDir(result.manifestYaml, version);
    expect(second.manifestYaml).toBe(result.manifestYaml);
  });

  it("rejects mismatched version, missing AppImage, and unsafe path traversal references", () => {
    expect(() =>
      rewriteGenericManifestForVersionDir(sampleManifest, "0.1.12-nightly.20261209.99999"),
    ).toThrow(/version mismatch/);

    expect(() =>
      rewriteGenericManifestForVersionDir(
        `version: ${version}\nfiles:\n  - url: ../escape.AppImage\npath: ../escape.AppImage\n`,
        version,
      ),
    ).toThrow(/unsafe file reference/);

    expect(() =>
      rewriteGenericManifestForVersionDir(
        `version: ${version}\nfiles:\n  - url: https://evil.example/a.AppImage\n`,
        version,
      ),
    ).toThrow(/unsafe file reference/);

    expect(() =>
      rewriteGenericManifestForVersionDir(
        `version: ${version}\nfiles:\n  - url: only-a-deb.deb\npath: only-a-deb.deb\n`,
        version,
      ),
    ).toThrow(/does not reference an \.AppImage/);
  });

  it("publishes CLI archive + SHA256SUMS + AppImage + blockmap + nightly-linux.yml and prunes older releases", () => {
    const root = makeTempDir("marscode-feed-publish-");
    const feedDir = NodePath.join(root, "feed");
    const desktopOut = NodePath.join(root, "desktop-out");
    NodeFS.mkdirSync(desktopOut, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(desktopOut, NIGHTLY_LINUX_MANIFEST_NAME), sampleManifest);
    NodeFS.writeFileSync(
      NodePath.join(desktopOut, "T3-Code-Nightly-x86_64.AppImage"),
      ELF_APPIMAGE_STUB,
    );
    NodeFS.writeFileSync(
      NodePath.join(desktopOut, "T3-Code-Nightly-x86_64.AppImage.blockmap"),
      "blockmap-data",
    );
    const cliArchivePath = NodePath.join(root, `t3-${version}-linux-x64.tar.gz`);
    NodeFS.writeFileSync(cliArchivePath, "fake-tar-gz-payload");

    // Seed 3 older releases + an unrelated directory that must not be pruned.
    for (const oldVer of [
      "0.1.12-nightly.20261207.10",
      "0.1.12-nightly.20261208.20",
      "0.1.12-nightly.20261209.30",
    ]) {
      NodeFS.mkdirSync(NodePath.join(feedDir, `v${oldVer}`), { recursive: true });
    }
    NodeFS.mkdirSync(NodePath.join(feedDir, "keep-unrelated"), { recursive: true });

    const published = publishUpdateFeedRelease({
      feedDir,
      version,
      sha: "1e88131d8f823d35661a2849abc9b1946f8624af",
      desktopOutputDir: desktopOut,
      cliArchivePath,
      databaseMigration: 81,
      keepReleases: 2,
      skipVersionProbe: true,
    });

    expect(published).toEqual({
      sha: "1e88131d8f823d35661a2849abc9b1946f8624af",
      version,
      appImageFile: "T3-Code-Nightly-x86_64.AppImage",
    });

    const verDir = NodePath.join(feedDir, `v${version}`);
    const expectedSha256 = computeFileSha256(cliArchivePath);
    expect(NodeFS.readFileSync(NodePath.join(verDir, "SHA256SUMS"), "utf8")).toBe(
      `${expectedSha256}  t3-${version}-linux-x64.tar.gz\n`,
    );
    expect(NodeFS.existsSync(NodePath.join(verDir, "T3-Code-Nightly-x86_64.AppImage"))).toBe(true);
    expect(
      NodeFS.existsSync(NodePath.join(verDir, "T3-Code-Nightly-x86_64.AppImage.blockmap")),
    ).toBe(true);
    expect(
      NodeFS.readFileSync(NodePath.join(feedDir, NIGHTLY_LINUX_MANIFEST_NAME), "utf8"),
    ).toContain(`url: v${version}/T3-Code-Nightly-x86_64.AppImage`);
    expect(
      NodeFS.readFileSync(NodePath.join(feedDir, NIGHTLY_LINUX_MANIFEST_NAME), "utf8"),
    ).toMatch(/\ndatabaseMigration: 81\n$/);

    // Pruned down to 2 newest releases (current + 20261209.30), keeping unrelated dir untouched
    expect(NodeFS.existsSync(NodePath.join(feedDir, `v${version}`))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(feedDir, "v0.1.12-nightly.20261209.30"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(feedDir, "v0.1.12-nightly.20261208.20"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(feedDir, "v0.1.12-nightly.20261207.10"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(feedDir, "keep-unrelated"))).toBe(true);
  });

  it("keeps a single databaseMigration key at the end of the manifest", () => {
    expect(withDatabaseMigration("version: 1.0.0\nfiles: []\ndatabaseMigration: 7\n", 81)).toBe(
      "version: 1.0.0\nfiles: []\ndatabaseMigration: 81\n",
    );
    expect(() => withDatabaseMigration("version: 1.0.0\n", Number.NaN)).toThrow(
      /invalid database migration/,
    );
  });

  it("compares nightly versions numerically and never prunes currentVersion", () => {
    expect(
      compareNightlyVersions("0.1.12-nightly.20261209.100", "0.1.12-nightly.20261209.20"),
    ).toBeGreaterThan(0);
    const dir = makeTempDir("marscode-feed-prune-");
    NodeFS.mkdirSync(NodePath.join(dir, "v0.1.12-nightly.20261209.10"));
    NodeFS.mkdirSync(NodePath.join(dir, "v0.1.12-nightly.20261209.20"));
    const removed = pruneUpdateFeed(dir, {
      keepReleases: 1,
      currentVersion: "0.1.12-nightly.20261209.10",
    });
    expect(removed).toEqual(["0.1.12-nightly.20261209.20"]);
    expect(NodeFS.existsSync(NodePath.join(dir, "v0.1.12-nightly.20261209.10"))).toBe(true);
  });

  it("fails cleanly without clobbering an existing nightly-linux.yml when AppImage is not valid ELF", () => {
    const root = makeTempDir("marscode-feed-bad-elf-");
    const feedDir = NodePath.join(root, "feed");
    const desktopOut = NodePath.join(root, "desktop-out");
    NodeFS.mkdirSync(feedDir, { recursive: true });
    NodeFS.mkdirSync(desktopOut, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(feedDir, NIGHTLY_LINUX_MANIFEST_NAME),
      "previous-manifest\n",
    );
    NodeFS.writeFileSync(NodePath.join(desktopOut, NIGHTLY_LINUX_MANIFEST_NAME), sampleManifest);
    NodeFS.writeFileSync(
      NodePath.join(desktopOut, "T3-Code-Nightly-x86_64.AppImage"),
      "not-an-elf-binary",
    );
    const cliArchivePath = NodePath.join(root, `t3-${version}-linux-x64.tar.gz`);
    NodeFS.writeFileSync(cliArchivePath, "tarball");

    expect(() =>
      publishUpdateFeedRelease({
        feedDir,
        version,
        sha: "1e88131d8f823d35661a2849abc9b1946f8624af",
        desktopOutputDir: desktopOut,
        cliArchivePath,
        databaseMigration: 81,
        keepReleases: 3,
        skipVersionProbe: true,
      }),
    ).toThrow(/not a valid ELF AppImage/);
    expect(NodeFS.readFileSync(NodePath.join(feedDir, NIGHTLY_LINUX_MANIFEST_NAME), "utf8")).toBe(
      "previous-manifest\n",
    );
  });

  it("copyFileAtomic fsyncs temp file before rename, fsyncs parent dir after rename, and cleans up temp on failure", () => {
    const dir = makeTempDir("marscode-feed-copy-fsync-");
    const srcPath = NodePath.join(dir, "artifact.AppImage");
    const destDir = NodePath.join(dir, "v1");
    const destPath = NodePath.join(destDir, "artifact.AppImage");
    NodeFS.writeFileSync(srcPath, ELF_APPIMAGE_STUB);

    const events: Array<string> = [];
    const fdLabels = new Map<number, string>();
    const trackedFs = {
      openSync: ((path: NodeFS.PathLike, flags: NodeFS.OpenMode, mode?: NodeFS.Mode) => {
        const fd = NodeFS.openSync(path, flags, mode);
        const pathStr = String(path);
        fdLabels.set(fd, pathStr === destDir ? "dir" : NodePath.basename(pathStr));
        return fd;
      }) as typeof NodeFS.openSync,
      fsyncSync: (fd: number) => {
        events.push(`fsync:${fdLabels.get(fd) ?? "unknown"}`);
        NodeFS.fsyncSync(fd);
      },
      renameSync: (oldPath: NodeFS.PathLike, newPath: NodeFS.PathLike) => {
        events.push(
          `rename:${NodePath.basename(String(oldPath))}->${NodePath.basename(String(newPath))}`,
        );
        NodeFS.renameSync(oldPath, newPath);
      },
      closeSync: (fd: number) => {
        fdLabels.delete(fd);
        NodeFS.closeSync(fd);
      },
    };

    copyFileAtomic(srcPath, destPath, 0o644, trackedFs);
    expect(events).toEqual([
      `fsync:.artifact.AppImage.tmp.${process.pid}`,
      `rename:.artifact.AppImage.tmp.${process.pid}->artifact.AppImage`,
      "fsync:dir",
    ]);
    expect(NodeFS.readFileSync(destPath)).toEqual(ELF_APPIMAGE_STUB);

    const updatedSrc = NodePath.join(dir, "updated.AppImage");
    NodeFS.writeFileSync(updatedSrc, Buffer.from("updated-bytes"));
    expect(() =>
      copyFileAtomic(updatedSrc, destPath, 0o644, {
        fsyncSync: () => {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        },
      }),
    ).toThrow("ENOSPC");
    expect(NodeFS.readFileSync(destPath)).toEqual(ELF_APPIMAGE_STUB);
    expect(NodeFS.existsSync(NodePath.join(destDir, `.artifact.AppImage.tmp.${process.pid}`))).toBe(
      false,
    );
  });
});

describe("updateFeed planning and unified execution", () => {
  it("delegates AppImage and feed-delivered servers to updateFeed while keeping macOS SSH deploys", () => {
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const plan = planSync({
      headSha,
      state: {
        ...emptySyncState(),
        targets: Object.fromEntries(SYNC_BINARY_TARGETS.map((t) => [t.id, headSha])),
        updateFeed: {
          sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          version: "0.1.12-nightly.20261209.10",
          appImageFile: "T3-Code-Nightly-x86_64.AppImage",
        },
        fleetHosts: {
          "mac-laptop": {
            sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            version: "0.1.12-nightly.20261209.10",
          },
        },
      },
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: false,
      skipApp: false,
      skipFleet: false,
      fleetHosts: SAMPLE_HOSTS,
      updateFeed: SAMPLE_FEED,
      updateFeedManifestExists: true,
      desktopHost: { eligible: true },
      listChangedFiles: () => ["apps/server/src/ws.ts"],
    });

    expect(plan.appImage).toEqual({
      action: "skip",
      reason: "feed-delivered",
      detail: "managed by update-feed",
    });
    expect(plan.updateFeed).toEqual({
      action: "build",
      reason: "changed",
      sinceSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(plan.fleet.needsLinuxBuild).toBe(false);
    expect(plan.fleet.hosts.find((h) => h.host.name === "server-a")?.decision.reason).toBe(
      "feed-delivered",
    );
    expect(plan.fleet.hosts.find((h) => h.host.name === "mac-laptop")?.decision.action).toBe(
      "build",
    );
    expect(formatUpdateFeedDryRunLine(SAMPLE_FEED, plan.updateFeed!)).toContain(
      "[dry-run] update-feed: publish (changed)",
    );
    expect(formatFleetDryRunLines(plan.fleet.hosts)[0]).toContain(
      "server-a (linux-x64-server, feed): skip (feed-delivered: pull via internal updater)",
    );
  });

  it("keeps updateFeed visible under --skip-fleet so legacy static AppImage is never accidentally built", () => {
    const dir = makeTempDir("marscode-skip-fleet-feed-");
    const cfgPath = NodePath.join(dir, "fleet-deploy.json");
    NodeFS.writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: 1,
        updateFeed: SAMPLE_FEED,
        hosts: SAMPLE_HOSTS,
      }),
    );
    const loaded = loadFleetDeployForSync({
      configPath: cfgPath,
      skipFleet: true,
      warn: () => {},
    });
    expect(loaded.updateFeed).toEqual(SAMPLE_FEED);
    expect(loaded.hosts).toEqual([]);

    const plan = planSync({
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      state: emptySyncState(),
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: false,
      skipApp: false,
      skipFleet: true,
      fleetHosts: loaded.hosts,
      updateFeed: loaded.updateFeed,
      updateFeedManifestExists: true,
      desktopHost: { eligible: true },
      listChangedFiles: () => ["apps/web/src/App.tsx"],
    });
    expect(plan.appImage.reason).toBe("feed-delivered");
    expect(plan.updateFeed).toEqual({ action: "skip", reason: "flag-skipped" });
  });

  it("resolveFeedAppBootstrapSrc ignores --skip-app, --skip-fleet, and --only filtered skips", () => {
    const previousFeed = {
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      version: "0.1.12-nightly.20261209.10",
      appImageFile: "T3-Code-Nightly-x86_64.AppImage",
    };
    for (const reason of [
      "flag-skipped",
      "filtered",
      "burst-coalesced",
      "non-desktop-host",
    ] as const) {
      expect(
        resolveFeedAppBootstrapSrc({
          updateFeed: SAMPLE_FEED,
          updateFeedDecision: { action: "skip", reason },
          previousFeed,
          installApp: true,
          appImageExists: false,
        }),
      ).toBeUndefined();
    }
    expect(
      resolveFeedAppBootstrapSrc({
        updateFeed: SAMPLE_FEED,
        updateFeedDecision: { action: "skip", reason: "unchanged" },
        previousFeed,
        installApp: false,
        appImageExists: false,
      }),
    ).toBe(`${SAMPLE_FEED.dir}/v${previousFeed.version}/${previousFeed.appImageFile}`);
    expect(
      resolveFeedAppBootstrapSrc({
        updateFeed: SAMPLE_FEED,
        updateFeedDecision: { action: "skip", reason: "unchanged" },
        previousFeed,
        installApp: false,
        appImageExists: true,
      }),
    ).toBeUndefined();
    expect(
      resolveFeedAppBootstrapSrc({
        updateFeed: SAMPLE_FEED,
        updateFeedDecision: { action: "skip", reason: "unchanged" },
        previousFeed,
        installApp: true,
        appImageExists: true,
      }),
    ).toBe(`${SAMPLE_FEED.dir}/v${previousFeed.version}/${previousFeed.appImageFile}`);
  });

  it("runUpdateFeedSync passes matching version + feed URL and preserves running AppImage unless --install-app or missing", () => {
    const root = makeTempDir("marscode-run-feed-");
    const primary = NodePath.join(root, "primary");
    const worktree = NodePath.join(root, "worktree");
    const dataRoot = NodePath.join(root, "data");
    const feedDir = NodePath.join(root, "feed");
    const appDir = NodePath.join(root, "app");
    const appImagePath = NodePath.join(appDir, "MarsCode-main.AppImage");
    const appShaPath = NodePath.join(appDir, ".MarsCode-main.AppImage.sha");
    NodeFS.mkdirSync(NodePath.join(worktree, "apps/desktop"), { recursive: true });
    NodeFS.mkdirSync(
      NodePath.join(worktree, "native/resource-monitor/target/x86_64-unknown-linux-gnu/release"),
      {
        recursive: true,
      },
    );
    NodeFS.mkdirSync(primary, { recursive: true });
    NodeFS.mkdirSync(dataRoot, { recursive: true });
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worktree, "apps/desktop/package.json"),
      JSON.stringify({ version: "0.1.11" }),
    );
    NodeFS.writeFileSync(
      NodePath.join(
        worktree,
        "native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor",
      ),
      "stub-monitor",
    );
    NodeFS.writeFileSync(appImagePath, "existing-running-appimage");

    const logs: string[] = [];
    const sha = "1234567890abcdef1234567890abcdef12345678";
    const seenCommands: Array<{
      cmd: string;
      args: ReadonlyArray<string>;
      feedUrl?: string | undefined;
    }> = [];
    const runner: CommandRunner = {
      runCmd: (command, args) => {
        if (command === "git" && args.includes("show")) {
          return { status: 0, stdout: JSON.stringify({ version: "0.1.11" }), stderr: "" };
        }
        if (command === "git" && args.includes("ls-tree") && args.includes(sha)) {
          return {
            status: 0,
            stdout:
              "apps/server/src/persistence/Migrations/079_Example.ts\napps/server/src/persistence/Migrations/081_Later.ts\napps/server/src/persistence/Migrations/README.md\n",
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      runChecked: (command, args, opts) => {
        seenCommands.push({
          cmd: command,
          args,
          feedUrl: opts.env?.T3CODE_DESKTOP_UPDATE_FEED_URL,
        });
        if (command === "node" && args[0] === "scripts/build-desktop-artifact.ts") {
          const ver = args[args.indexOf("--build-version") + 1]!;
          const outDir = args[args.indexOf("--output-dir") + 1]!;
          NodeFS.mkdirSync(outDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(outDir, NIGHTLY_LINUX_MANIFEST_NAME),
            `version: ${ver}\nfiles:\n  - url: T3-Code-Nightly-x86_64.AppImage\n    sha512: xyz==\npath: T3-Code-Nightly-x86_64.AppImage\nsha512: xyz==\n`,
          );
          NodeFS.writeFileSync(
            NodePath.join(outDir, "T3-Code-Nightly-x86_64.AppImage"),
            ELF_APPIMAGE_STUB,
          );
        }
        if (command === "node" && args[0] === "scripts/build-cli-archive.ts") {
          const ver = args[args.indexOf("--version") + 1]!;
          const outDir = args[args.indexOf("--output-dir") + 1]!;
          NodeFS.writeFileSync(NodePath.join(outDir, `t3-${ver}-linux-x64.tar.gz`), "cli-archive");
        }
        return "";
      },
    };

    const result = runUpdateFeedSync({
      updateFeed: { dir: feedDir, url: "https://updates.example.test:8444", keepReleases: 3 },
      primary,
      worktree,
      dataRoot,
      headSha: sha,
      appImagePath,
      appShaPath,
      installApp: false,
      env: {},
      log: (m) => logs.push(m),
      date: "20261209",
      runner,
      skipVersionProbe: true,
    });

    const desktopCall = seenCommands.find((c) => c.args[0] === "scripts/build-desktop-artifact.ts");
    const cliCall = seenCommands.find((c) => c.args[0] === "scripts/build-cli-archive.ts");
    expect(desktopCall?.feedUrl).toBe("https://updates.example.test:8444");
    expect(desktopCall?.args).toContain(result.feed.version);
    expect(cliCall?.args).toContain(result.feed.version);
    expect(result.artifact.version).toBe(result.feed.version);
    expect(
      NodeFS.readFileSync(NodePath.join(feedDir, NIGHTLY_LINUX_MANIFEST_NAME), "utf8"),
    ).toContain("\ndatabaseMigration: 81\n");
    // Existing running AppImage was NOT overwritten on disk
    expect(NodeFS.readFileSync(appImagePath, "utf8")).toBe("existing-running-appimage");

    // Re-running with installApp: true bumps version (strictly monotonic) and swaps MarsCode-main.AppImage
    const forced = runUpdateFeedSync({
      updateFeed: { dir: feedDir, url: "https://updates.example.test:8444", keepReleases: 3 },
      primary,
      worktree,
      dataRoot,
      headSha: sha,
      previousArtifact: result.artifact,
      previousFeed: result.feed,
      appImagePath,
      appShaPath,
      installApp: true,
      env: {},
      log: (m) => logs.push(m),
      date: "20261209",
      runner,
      skipVersionProbe: true,
    });
    expect(compareNightlyVersions(forced.feed.version, result.feed.version)).toBeGreaterThan(0);
    expect(NodeFS.readFileSync(appImagePath).equals(ELF_APPIMAGE_STUB)).toBe(true);
    expect(NodeFS.readFileSync(appShaPath, "utf8").trim()).toBe(sha);
  });
});
