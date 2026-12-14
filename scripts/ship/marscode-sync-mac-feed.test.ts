// oxlint-disable effecttsgo/node-builtin-import -- Tests macOS ARM64 generic HTTPS update-feed publishing, planning, SCP fetch, and POSIX shell execution.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { SYNC_BINARY_TARGETS } from "./marscode-sync-catalog.ts";
import {
  parseFleetDeployConfig,
  type FleetHostConfig,
  type UpdateFeedConfig,
} from "./marscode-sync-fleet-config.ts";
import { formatFleetDryRunLines, runFleetSync, type CommandRunner } from "./marscode-sync-fleet.ts";
import {
  parseMacFeedAnnouncement,
  publishMacUpdateFeedRelease,
  rewriteMacManifestForVersionDir,
} from "./marscode-sync-mac-feed.ts";
import { buildMacDeployScript } from "./marscode-sync-mac-script.ts";
import { emptySyncState, planSync } from "./marscode-sync-plan.ts";
import {
  NIGHTLY_LINUX_MANIFEST_NAME,
  NIGHTLY_MAC_MANIFEST_NAME,
  pruneUpdateFeed,
} from "./marscode-sync-update-feed.ts";
import { runDesktopAndFeedPhase } from "./marscode-sync-update-feed-run.ts";

const ZIP_STUB = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("zip-bytes")]);
const ZIP_STUB_SHA512 = NodeCrypto.createHash("sha512").update(ZIP_STUB).digest("base64");
const ELF_STUB = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from("elf-bytes")]);
const ALL_BINS = new Set(SYNC_BINARY_TARGETS.map((t) => t.binName));

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, content, { mode: 0o755 });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const MIGRATION_LISTING =
  "apps/server/src/persistence/Migrations/080_Example.ts\napps/server/src/persistence/Migrations/081_Later.ts\n";

describe("macOS feed manifest rewriting, announcement parsing, and atomic publishing", () => {
  const version = "0.1.16-nightly.20261212.56289";
  const zipFile = `T3-Code-${version}-arm64.zip`;
  const sampleMacManifest = [
    `version: ${version}`,
    "files:",
    `  - url: ${zipFile}`,
    `    sha512: ${ZIP_STUB_SHA512}`,
    "    size: 184550123",
    "    blockMapSize: 190123",
    `path: ${zipFile}`,
    `sha512: ${ZIP_STUB_SHA512}`,
    "releaseDate: '2026-12-12T20:00:00.000Z'",
    "",
  ].join("\n");

  it("parses valid MAC_FEED announcements and rejects traversal, bad versions, or mismatched blockmaps", () => {
    const withBlockmap = parseMacFeedAnnouncement(
      `some log\nMAC_FEED\t${version}\t/Users/dev/.local/share/marscode-sync/staged-feed/${version}\t${zipFile}\t${zipFile}.blockmap\n`,
    );
    expect(withBlockmap).toEqual({
      version,
      remoteFeedDir: `/Users/dev/.local/share/marscode-sync/staged-feed/${version}`,
      zipFile,
      blockmapFile: `${zipFile}.blockmap`,
    });

    const withoutBlockmap = parseMacFeedAnnouncement(
      `MAC_FEED\t${version}\t/Users/dev/staged-feed/${version}\t${zipFile}\t\n`,
    );
    expect(withoutBlockmap).toEqual({
      version,
      remoteFeedDir: `/Users/dev/staged-feed/${version}`,
      zipFile,
    });

    expect(parseMacFeedAnnouncement("ACTIVATED 0.1.16-nightly.20261212.56289\n")).toBeUndefined();

    expect(() =>
      parseMacFeedAnnouncement(`MAC_FEED\t${version}\t/Users/dev/../etc\t${zipFile}\t`),
    ).toThrow(/invalid remote macOS feed directory/);
    expect(() =>
      parseMacFeedAnnouncement(`MAC_FEED\t${version}\t/Users/dev/feed\t../escape.zip\t`),
    ).toThrow(/invalid macOS feed zip filename/);
    expect(() =>
      parseMacFeedAnnouncement(
        `MAC_FEED\t${version}\t/Users/dev/feed\t${zipFile}\tother.zip.blockmap`,
      ),
    ).toThrow(/unexpected macOS blockmap filename/);
  });

  it("rewrites nightly-mac.yml into v<version>/, validates ZIP magic, and protects both Linux and macOS active manifests during prune", () => {
    const rewritten = rewriteMacManifestForVersionDir(sampleMacManifest, version);
    expect(rewritten.zipFile).toBe(zipFile);
    expect(rewritten.manifestYaml).toContain(`- url: v${version}/${zipFile}`);
    expect(rewritten.manifestYaml).toContain(`\npath: v${version}/${zipFile}\n`);
    expect(rewriteMacManifestForVersionDir(rewritten.manifestYaml, version).manifestYaml).toBe(
      rewritten.manifestYaml,
    );

    const root = makeTempDir("marscode-mac-feed-pub-");
    const feedDir = NodePath.join(root, "feed");
    const macOut = NodePath.join(root, "mac-out");
    NodeFS.mkdirSync(macOut, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(macOut, NIGHTLY_MAC_MANIFEST_NAME), sampleMacManifest);
    NodeFS.writeFileSync(NodePath.join(macOut, zipFile), ZIP_STUB);
    NodeFS.writeFileSync(NodePath.join(macOut, `${zipFile}.blockmap`), "blockmap");

    const published = publishMacUpdateFeedRelease({
      feedDir,
      version,
      sha: "53d9b452498621487521ed9415792dbbfd020b92",
      macOutputDir: macOut,
      databaseMigration: 81,
      keepReleases: 2,
    });
    expect(published).toEqual({
      sha: "53d9b452498621487521ed9415792dbbfd020b92",
      version,
      zipFile,
    });
    expect(NodeFS.existsSync(NodePath.join(feedDir, `v${version}`, zipFile))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(feedDir, `v${version}`, `${zipFile}.blockmap`))).toBe(
      true,
    );
    expect(
      NodeFS.readFileSync(NodePath.join(feedDir, NIGHTLY_MAC_MANIFEST_NAME), "utf8"),
    ).toContain(`url: v${version}/${zipFile}`);
    expect(NodeFS.readFileSync(NodePath.join(feedDir, NIGHTLY_MAC_MANIFEST_NAME), "utf8")).toMatch(
      /\ndatabaseMigration: 81\n$/,
    );

    // Now simulate Linux publishing 3 newer releases while macOS still points at `version`.
    // Prune with keepReleases=2 must NEVER delete `v${version}` referenced by nightly-mac.yml!
    const newerLinuxVersions = [
      "0.1.16-nightly.20261213.100",
      "0.1.16-nightly.20261213.200",
      "0.1.16-nightly.20261213.300",
    ];
    for (const v of newerLinuxVersions) {
      NodeFS.mkdirSync(NodePath.join(feedDir, `v${v}`), { recursive: true });
    }
    NodeFS.writeFileSync(
      NodePath.join(feedDir, NIGHTLY_LINUX_MANIFEST_NAME),
      `version: ${newerLinuxVersions[2]}\nfiles:\n  - url: v${newerLinuxVersions[2]}/app.AppImage\n`,
    );
    const removed = pruneUpdateFeed(feedDir, {
      keepReleases: 2,
      currentVersion: newerLinuxVersions[2]!,
    });
    expect(NodeFS.existsSync(NodePath.join(feedDir, `v${version}`))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(feedDir, `v${newerLinuxVersions[2]}`))).toBe(true);
    expect(removed).toContain(newerLinuxVersions[0]);

    // Corrupt ZIP magic or SHA-512 mismatch must fail without clobbering existing nightly-mac.yml.
    const badOut = NodePath.join(root, "bad-out");
    NodeFS.mkdirSync(badOut, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(badOut, NIGHTLY_MAC_MANIFEST_NAME), sampleMacManifest);
    NodeFS.writeFileSync(NodePath.join(badOut, zipFile), "not-a-zip");
    const previousMacManifest = NodeFS.readFileSync(
      NodePath.join(feedDir, NIGHTLY_MAC_MANIFEST_NAME),
      "utf8",
    );
    expect(() =>
      publishMacUpdateFeedRelease({
        feedDir,
        version,
        sha: "53d9b452498621487521ed9415792dbbfd020b92",
        macOutputDir: badOut,
        databaseMigration: 81,
        keepReleases: 2,
      }),
    ).toThrow(/not a valid ZIP archive/);
    NodeFS.writeFileSync(
      NodePath.join(badOut, zipFile),
      Buffer.concat([ZIP_STUB, Buffer.from("corrupted")]),
    );
    expect(() =>
      publishMacUpdateFeedRelease({
        feedDir,
        version,
        sha: "53d9b452498621487521ed9415792dbbfd020b92",
        macOutputDir: badOut,
        databaseMigration: 81,
        keepReleases: 2,
      }),
    ).toThrow(/sha512 mismatch/);
    expect(NodeFS.readFileSync(NodePath.join(feedDir, NIGHTLY_MAC_MANIFEST_NAME), "utf8")).toBe(
      previousMacManifest,
    );
  });
});

describe("macOS feed planning and fleet execution", () => {
  const feed: UpdateFeedConfig = {
    dir: "/var/tmp/marscode-test/update-feed",
    url: "https://updates.example.test:8444",
    keepReleases: 3,
  };
  const hosts: ReadonlyArray<FleetHostConfig> = [
    { name: "server-a", ssh: "server-a", kind: "linux-x64-server", delivery: "feed" },
    { name: "mac-laptop", ssh: "mac-laptop", kind: "macos-arm64-app", delivery: "feed" },
  ];

  it("plans macOS feed hosts independently of Linux feed hosts and supports --only filters", () => {
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const syncedState = {
      ...emptySyncState(),
      targets: Object.fromEntries(SYNC_BINARY_TARGETS.map((t) => [t.id, headSha])),
      updateFeed: {
        sha: headSha,
        version: "0.1.16-nightly.20261212.1",
        appImageFile: "T3-Code-Nightly-x86_64.AppImage",
      },
      fleetHosts: {
        "server-a": { sha: headSha, version: "0.1.16-nightly.20261212.1" },
        "mac-laptop": { sha: headSha, version: "0.1.16-nightly.20261212.1" },
      },
    };

    // Missing nightly-mac.yml forces macOS feed rebuild even when SHA is unchanged.
    const missingMacManifest = planSync({
      headSha,
      state: syncedState,
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: false,
      skipApp: false,
      skipFleet: false,
      fleetHosts: hosts,
      updateFeed: feed,
      updateFeedManifestExists: true,
      macFeedManifestExists: false,
      desktopHost: { eligible: true },
      listChangedFiles: () => [],
    });
    expect(missingMacManifest.updateFeed).toEqual({ action: "skip", reason: "unchanged" });
    expect(
      missingMacManifest.fleet.hosts.find((h) => h.host.name === "mac-laptop")?.decision,
    ).toEqual({
      action: "build",
      reason: "missing",
      sinceSha: null,
    });
    expect(formatFleetDryRunLines(missingMacManifest.fleet.hosts)[1]).toContain(
      "mac-laptop (macos-arm64-app, feed): publish feed (missing)",
    );

    // --only mac-laptop builds ONLY macOS feed, NOT Linux update-feed.
    const macOnly = planSync({
      headSha,
      state: syncedState,
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: true,
      skipApp: false,
      skipFleet: false,
      only: new Set(["mac-laptop"]),
      fleetHosts: hosts,
      updateFeed: feed,
      updateFeedManifestExists: true,
      macFeedManifestExists: true,
      desktopHost: { eligible: true },
      listChangedFiles: () => [],
    });
    expect(macOnly.updateFeed).toEqual({ action: "skip", reason: "filtered" });
    expect(macOnly.fleet.hosts.find((h) => h.host.name === "mac-laptop")?.decision.action).toBe(
      "build",
    );

    // --only update-feed triggers BOTH Linux update-feed AND macOS feed host.
    const feedOnly = planSync({
      headSha,
      state: syncedState,
      existingBinaries: ALL_BINS,
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: true,
      skipApp: false,
      skipFleet: false,
      only: new Set(["update-feed"]),
      fleetHosts: hosts,
      updateFeed: feed,
      updateFeedManifestExists: true,
      macFeedManifestExists: true,
      desktopHost: { eligible: true },
      listChangedFiles: () => [],
    });
    expect(feedOnly.updateFeed?.action).toBe("build");
    expect(feedOnly.fleet.hosts.find((h) => h.host.name === "mac-laptop")?.decision.action).toBe(
      "build",
    );
  });

  it("does not prematurely advance macOS feed host watermarks when Linux update-feed publishes", () => {
    const root = makeTempDir("marscode-linux-phase-mac-watermark-");
    const feedDir = NodePath.join(root, "feed");
    const worktree = NodePath.join(root, "worktree");
    const dataRoot = NodePath.join(root, "data");
    const appImagePath = NodePath.join(root, "app/MarsCode-main.AppImage");
    const appShaPath = NodePath.join(root, "app/.MarsCode-main.AppImage.sha");
    NodeFS.mkdirSync(NodePath.join(worktree, "apps/desktop"), { recursive: true });
    NodeFS.mkdirSync(
      NodePath.join(worktree, "native/resource-monitor/target/x86_64-unknown-linux-gnu/release"),
      { recursive: true },
    );
    NodeFS.mkdirSync(NodePath.dirname(appImagePath), { recursive: true });
    NodeFS.mkdirSync(dataRoot, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worktree, "apps/desktop/package.json"),
      JSON.stringify({ version: "0.1.15" }),
    );
    NodeFS.writeFileSync(
      NodePath.join(
        worktree,
        "native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor",
      ),
      "mon",
    );
    NodeFS.writeFileSync(appImagePath, ELF_STUB);

    const recordedHosts: Array<string> = [];
    const runner: CommandRunner = {
      runCmd: (cmd, args) =>
        cmd === "git" && args.includes("show")
          ? { status: 0, stdout: JSON.stringify({ version: "0.1.15" }), stderr: "" }
          : cmd === "git" && args.includes("ls-tree")
            ? { status: 0, stdout: MIGRATION_LISTING, stderr: "" }
            : { status: 0, stdout: "", stderr: "" },
      runChecked: (cmd, args) => {
        if (cmd === "node" && args[0] === "scripts/build-desktop-artifact.ts") {
          const ver = args[args.indexOf("--build-version") + 1]!;
          const outDir = args[args.indexOf("--output-dir") + 1]!;
          NodeFS.mkdirSync(outDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(outDir, NIGHTLY_LINUX_MANIFEST_NAME),
            `version: ${ver}\nfiles:\n  - url: T3-Code-Nightly-x86_64.AppImage\n    sha512: a==\npath: T3-Code-Nightly-x86_64.AppImage\nsha512: a==\n`,
          );
          NodeFS.writeFileSync(NodePath.join(outDir, "T3-Code-Nightly-x86_64.AppImage"), ELF_STUB);
        }
        if (cmd === "node" && args[0] === "scripts/build-cli-archive.ts") {
          const ver = args[args.indexOf("--version") + 1]!;
          const outDir = args[args.indexOf("--output-dir") + 1]!;
          NodeFS.writeFileSync(NodePath.join(outDir, `t3-${ver}-linux-x64.tar.gz`), "tar");
        }
        return "";
      },
    };

    // Stub ELF probe via `skipVersionProbe`? No, runDesktopAndFeedPhase calls runUpdateFeedSync
    // which runs `--appimage-version` unless we use a real tiny executable ELF or mock? Wait:
    // we can verify by putting a real `/bin/true` ELF binary as the built AppImage!
    const trueElf = NodeFS.readFileSync("/bin/true");
    const elfRunner: CommandRunner = {
      ...runner,
      runChecked: (cmd, args, opts) => {
        runner.runChecked(cmd, args, opts);
        if (cmd === "node" && args[0] === "scripts/build-desktop-artifact.ts") {
          const outDir = args[args.indexOf("--output-dir") + 1]!;
          NodeFS.writeFileSync(NodePath.join(outDir, "T3-Code-Nightly-x86_64.AppImage"), trueElf);
        }
        return "";
      },
    };

    runDesktopAndFeedPhase({
      updateFeed: { dir: feedDir, url: "https://updates.example.test:8444", keepReleases: 3 },
      updateFeedDecision: { action: "build", reason: "initial", sinceSha: null },
      appImageDecision: { action: "skip", reason: "feed-delivered" },
      fleetHosts: hosts,
      primary: worktree,
      worktree,
      dataRoot,
      headSha: "abcdef0123456789abcdef0123456789abcdef01",
      appImagePath,
      appShaPath,
      installApp: false,
      buildEnv: () => ({}),
      log: () => {},
      runner: elfRunner,
      onFeedPublished: (_artifact, _feed, feedHostRecords) => {
        for (const [name] of feedHostRecords) recordedHosts.push(name);
      },
      onLegacyAppInstalled: () => {},
    });

    expect(recordedHosts).toEqual(["server-a"]);
  });

  it("executes real POSIX macOS scripts for feed-only publish and SSH SIGTERM fallback without killing child bin.mjs", async () => {
    const dir = makeTempDir("marscode-mac-feed-sh-");
    const repo = NodePath.join(dir, "repo");
    const dataRoot = NodePath.join(dir, "data");
    const t3Home = NodePath.join(dir, "t3home");
    const appsDir = NodePath.join(dir, "Applications");
    const appPath = NodePath.join(appsDir, "T3 Code (Nightly).app");
    const stubBin = NodePath.join(dir, "bin");
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const version = "0.1.16-nightly.20261212.56289";
    const zipName = `T3-Code-${version}-arm64.zip`;

    NodeFS.mkdirSync(NodePath.join(repo, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(appPath, "Contents/MacOS"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(appPath, "version.txt"), "old-app");

    // Pre-stage feed directory to test feed-only announcement without touching running app.
    const stagedFeedDir = NodePath.join(dataRoot, "staged-feed", version);
    NodeFS.mkdirSync(stagedFeedDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(stagedFeedDir, "nightly-mac.yml"), `version: ${version}\n`);
    NodeFS.writeFileSync(NodePath.join(stagedFeedDir, zipName), ZIP_STUB);
    NodeFS.writeFileSync(NodePath.join(stagedFeedDir, `${zipName}.blockmap`), "bm");
    NodeFS.writeFileSync(NodePath.join(stagedFeedDir, ".marscode-sha"), `${sha}\n`);

    const feedOnlyScript = buildMacDeployScript({
      headSha: sha,
      version,
      repo,
      dataRoot,
      appPath,
      t3Home,
      updateFeedUrl: "https://updates.example.test:8444",
      delivery: "feed",
    });
    const feedOnlyRes = NodeChildProcess.spawnSync("sh", ["-s"], {
      input: feedOnlyScript,
      encoding: "utf8",
      env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ""}` },
    });
    expect(feedOnlyRes.status).toBe(0);
    expect(parseMacFeedAnnouncement(feedOnlyRes.stdout)).toEqual({
      version,
      remoteFeedDir: stagedFeedDir,
      zipFile: zipName,
      blockmapFile: `${zipName}.blockmap`,
    });
    // Running app was untouched in feed-only mode.
    expect(NodeFS.readFileSync(NodePath.join(appPath, "version.txt"), "utf8")).toBe("old-app");

    // Now test SSH push mode with updateFeedUrl when osascript fails over non-GUI SSH:
    // it must fall back to graceful kill -TERM on the main Electron PID only, then swap + reopen.
    const stagedBundle = NodePath.join(dataRoot, "staged-app", sha, "app.bundle");
    NodeFS.mkdirSync(NodePath.join(stagedBundle, "Contents/MacOS"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(stagedBundle, "version.txt"), "new-feed-app");
    NodeFS.writeFileSync(
      NodePath.join(dataRoot, "staged-app", sha, ".marscode-version"),
      `${version}\n`,
    );

    // Spawn a real dummy process standing in for the main Electron process.
    const fakeMain = NodeChildProcess.spawn("sleep", ["30"], { stdio: "ignore" });
    const fakeChild = NodeChildProcess.spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const openLog = NodePath.join(dir, "open.log");
      writeExecutable(NodePath.join(stubBin, "ditto"), '#!/bin/sh\ncp -R "$1" "$2"\n');
      writeExecutable(NodePath.join(stubBin, "osascript"), "#!/bin/sh\nexit 1\n");
      writeExecutable(
        NodePath.join(stubBin, "open"),
        `#!/bin/sh\necho "$*" >> ${JSON.stringify(openLog)}\n`,
      );
      writeExecutable(
        NodePath.join(stubBin, "ps"),
        [
          "#!/bin/sh",
          `if kill -0 ${fakeMain.pid} 2>/dev/null; then`,
          `  if [ "$2" = "pid=,command=" ]; then`,
          `    echo "${fakeMain.pid} ${appPath}/Contents/MacOS/T3 Code (Nightly)"`,
          `    echo "${fakeChild.pid} ${appPath}/Contents/MacOS/T3 Code (Nightly) /app/apps/server/dist/bin.mjs"`,
          "  else",
          `    echo "${appPath}/Contents/MacOS/T3 Code (Nightly)"`,
          "  fi",
          "fi",
        ].join("\n"),
      );

      const sshPushScript = buildMacDeployScript({
        headSha: sha,
        version,
        repo,
        dataRoot,
        appPath,
        t3Home,
        updateFeedUrl: "https://updates.example.test:8444",
        delivery: "ssh",
      });
      const sshRes = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", ["-s"], {
            env: { ...process.env, HOME: dir, PATH: `${stubBin}:${process.env.PATH ?? ""}` },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout?.on("data", (chunk) => {
            stdout += String(chunk);
          });
          child.stderr?.on("data", (chunk) => {
            stderr += String(chunk);
          });
          child.once("error", reject);
          child.once("close", (status) => resolve({ status, stdout, stderr }));
          child.stdin?.end(`${sshPushScript}\n`);
        },
      );
      expect(sshRes.status).toBe(0);
      expect(sshRes.stdout).toContain(`ACTIVATED ${version}`);
      expect(parseMacFeedAnnouncement(sshRes.stdout)?.zipFile).toBe(zipName);
      expect(NodeFS.readFileSync(NodePath.join(appPath, "version.txt"), "utf8")).toBe(
        "new-feed-app",
      );
      expect(NodeFS.readFileSync(openLog, "utf8")).toContain(appPath);
      // Child bin.mjs process was NOT directly killed by our SIGTERM fallback.
      expect(() => process.kill(fakeChild.pid!, 0)).not.toThrow();
    } finally {
      try {
        fakeMain.kill("SIGKILL");
      } catch {}
      try {
        fakeChild.kill("SIGKILL");
      } catch {}
    }
  });

  it("runFleetSync fetches staged macOS feed via SCP and publishes nightly-mac.yml atomically", () => {
    const root = makeTempDir("marscode-fleet-mac-scp-");
    const worktree = NodePath.join(root, "worktree");
    const dataRoot = NodePath.join(root, "data");
    const feedDir = NodePath.join(root, "feed");
    const sha = "abcdef0123456789abcdef0123456789abcdef01";
    const version = "0.1.16-nightly.20261212.900";
    const zipFile = `T3-Code-${version}-arm64.zip`;
    NodeFS.mkdirSync(NodePath.join(worktree, "apps/desktop"), { recursive: true });
    NodeFS.mkdirSync(dataRoot, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(worktree, "apps/desktop/package.json"),
      JSON.stringify({ version: "0.1.15" }),
    );

    const scpCalls: Array<ReadonlyArray<string>> = [];
    const runner: CommandRunner = {
      runChecked: () => "",
      runCmd: (cmd, args) => {
        if (cmd === "ssh") {
          return {
            status: 0,
            stdout: `MAC_FEED\t${version}\t/Users/dev/.local/share/marscode-sync/staged-feed/${version}\t${zipFile}\t${zipFile}.blockmap\n`,
            stderr: "",
          };
        }
        if (cmd === "git" && args.includes("ls-tree")) {
          return { status: 0, stdout: MIGRATION_LISTING, stderr: "" };
        }
        if (cmd === "scp") {
          scpCalls.push(args);
          const src = args[args.length - 2]!;
          const dest = args[args.length - 1]!;
          if (src.endsWith(NIGHTLY_MAC_MANIFEST_NAME)) {
            NodeFS.writeFileSync(
              dest,
              `version: ${version}\nfiles:\n  - url: ${zipFile}\n    sha512: ${ZIP_STUB_SHA512}\npath: ${zipFile}\nsha512: ${ZIP_STUB_SHA512}\n`,
            );
          } else if (src.endsWith(".blockmap")) {
            NodeFS.writeFileSync(dest, "bm-bytes");
          } else {
            NodeFS.writeFileSync(dest, ZIP_STUB);
          }
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 1, stdout: "", stderr: `unexpected ${cmd}` };
      },
    };

    const logs: string[] = [];
    const warns: string[] = [];
    const synced: Record<string, string> = {};
    runFleetSync({
      planned: [
        {
          host: {
            name: "mac-laptop",
            ssh: "mac-laptop",
            kind: "macos-arm64-app",
            delivery: "feed",
          },
          decision: { action: "build", reason: "changed", sinceSha: null },
        },
      ],
      needsLinuxBuild: false,
      primary: worktree,
      worktree,
      dataRoot,
      headSha: sha,
      updateFeed: { dir: feedDir, url: "https://updates.example.test:8444", keepReleases: 3 },
      preferredVersion: version,
      env: {},
      log: (m) => logs.push(m),
      warn: (m) => warns.push(m),
      onArtifactBuilt: () => {},
      onHostSynced: (name, rec) => {
        synced[name] = rec.version;
      },
      runner,
    });

    expect(warns).toEqual([]);
    expect(synced).toEqual({ "mac-laptop": version });
    expect(scpCalls).toHaveLength(3);
    expect(NodeFS.readFileSync(NodePath.join(feedDir, NIGHTLY_MAC_MANIFEST_NAME), "utf8")).toMatch(
      /\ndatabaseMigration: 81\n$/,
    );
    expect(NodeFS.existsSync(NodePath.join(feedDir, `v${version}`, zipFile))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(feedDir, `v${version}`, `${zipFile}.blockmap`))).toBe(
      true,
    );
    expect(logs.some((m) => m.includes("published macOS update feed"))).toBe(true);
  });

  it("validates macOS local signing fields in fleet config and wires keychain unlock into buildMacDeployScript", () => {
    const parsed = parseFleetDeployConfig(
      JSON.stringify({
        schema: 1,
        updateFeed: { dir: "/data/feed", url: "https://updates.example.test:8444" },
        hosts: [
          {
            name: "mac-laptop",
            ssh: "mac-laptop",
            kind: "macos-arm64-app",
            delivery: "feed",
            signIdentity: "MarsCode Local Signing",
            signKeychain: "~/.config/marscode/signing/mac-codesign.keychain-db",
            signKeychainPasswordFile: "~/.config/marscode/signing/keychain.password",
          },
        ],
      }),
    );
    expect(parsed.hosts[0]).toMatchObject({
      signIdentity: "MarsCode Local Signing",
      signKeychain: "~/.config/marscode/signing/mac-codesign.keychain-db",
      signKeychainPasswordFile: "~/.config/marscode/signing/keychain.password",
    });

    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          hosts: [
            {
              name: "linux-box",
              ssh: "linux-box",
              kind: "linux-x64-server",
              signIdentity: "MarsCode Local Signing",
            },
          ],
        }),
      ),
    ).toThrow(/only valid for macos-arm64-app/);

    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          hosts: [
            {
              name: "mac-laptop",
              ssh: "mac-laptop",
              kind: "macos-arm64-app",
              signKeychain: "~/.config/marscode/signing/mac-codesign.keychain-db",
            },
          ],
        }),
      ),
    ).toThrow(/without signIdentity/);

    expect(() =>
      parseFleetDeployConfig(
        JSON.stringify({
          schema: 1,
          hosts: [
            {
              name: "mac-laptop",
              ssh: "mac-laptop",
              kind: "macos-arm64-app",
              signIdentity: "MarsCode Local Signing",
              signKeychainPasswordFile: "~/.config/marscode/signing/keychain.password",
            },
          ],
        }),
      ),
    ).toThrow(/without signKeychain/);

    const script = buildMacDeployScript({
      headSha: "a".repeat(40),
      version: "0.1.17-nightly.20261214.74578",
      repo: "~/Dev/marscode",
      dataRoot: "~/.local/share/marscode-sync",
      appPath: "/Applications/T3 Code (Nightly).app",
      t3Home: "~/.t3",
      updateFeedUrl: "https://updates.example.test:8444",
      delivery: "feed",
      signIdentity: "MarsCode Local Signing",
      signKeychain: "~/.config/marscode/signing/mac-codesign.keychain-db",
      signKeychainPasswordFile: "~/.config/marscode/signing/keychain.password",
    });
    expect(script).toContain("SIGN_IDENTITY='MarsCode Local Signing'");
    expect(script).toContain(
      'security unlock-keychain -p "$(cat "$SIGN_KEYCHAIN_PASSWORD_FILE")" "$SIGN_KEYCHAIN"',
    );
    expect(script).toContain('security set-keychain-settings "$SIGN_KEYCHAIN"');
    expect(script).toContain('export T3CODE_DESKTOP_MAC_LOCAL_SIGN_IDENTITY="$SIGN_IDENTITY"');
    expect(script).toContain('export T3CODE_DESKTOP_MAC_LOCAL_SIGN_KEYCHAIN="$SIGN_KEYCHAIN"');
    expect(script).toContain(".marscode-sign-id");
  });
});
