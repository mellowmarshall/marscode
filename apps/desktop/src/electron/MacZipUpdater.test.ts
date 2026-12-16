// oxlint-disable effecttsgo/node-builtin-import -- Exercises MacZipUpdater filesystem staging and real POSIX swapper execution.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  installDownloadedMacZip,
  isAdhocCodesignOutput,
  isMacZipUpdaterActive,
  MAC_APP_SWAP_SCRIPT,
  parseAppUpdateProvider,
  prepareMacUpdaterForDownload,
  resolveRunningMacAppBundle,
  type MacAppInfoPlist,
  type MacUpdateDownloadedEvent,
  type MacUpdaterInternals,
} from "./MacZipUpdater.ts";

const ADHOC_CODESIGN = [
  "Executable=/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)",
  "Identifier=com.t3tools.t3code",
  "CodeDirectory v=20400 size=299 flags=0x2(adhoc) hashes=3+3 location=embedded",
  "Signature=adhoc",
  "TeamIdentifier=not set",
].join("\n");

const DEVELOPER_ID_CODESIGN = [
  "Executable=/Applications/T3 Code.app/Contents/MacOS/T3 Code",
  "Identifier=com.t3tools.t3code",
  "Authority=Developer ID Application: Example Corp (TEAM123456)",
  "Authority=Developer ID Certification Authority",
  "TeamIdentifier=TEAM123456",
].join("\n");

const GENERIC_APP_UPDATE_YML = [
  "provider: generic",
  "url: https://updates.example.test:8444",
  "channel: nightly",
].join("\n");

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

function createFakeUpdater(
  options: {
    readonly isPackaged?: boolean;
    readonly appUpdateConfigPath?: string;
  } = {},
): {
  readonly updater: MacUpdaterInternals;
  readonly dispatched: Array<MacUpdateDownloadedEvent>;
  readonly emittedEvents: Array<string>;
  getOriginalCalled: () => boolean;
  getQuitCalled: () => boolean;
} {
  let originalCalled = false;
  let quitCalled = false;
  const dispatched: Array<MacUpdateDownloadedEvent> = [];
  const emittedEvents: Array<string> = [];
  const updater: MacUpdaterInternals = {
    app: {
      isPackaged: options.isPackaged ?? true,
      appUpdateConfigPath:
        options.appUpdateConfigPath ??
        "/Applications/T3 Code (Nightly).app/Contents/Resources/app-update.yml",
      quit: () => {
        quitCalled = true;
      },
    },
    nativeUpdater: {
      emit: (event) => {
        emittedEvents.push(event);
        return true;
      },
    },
    downloadedUpdateHelper: null,
    _logger: { info: () => {}, warn: () => {}, error: () => {} },
    updateDownloaded: async () => {
      originalCalled = true;
      return [];
    },
    dispatchUpdateDownloaded: (event) => {
      dispatched.push(event);
    },
  };
  return {
    updater,
    dispatched,
    emittedEvents,
    getOriginalCalled: () => originalCalled,
    getQuitCalled: () => quitCalled,
  };
}

describe("MacZipUpdater detection guards", () => {
  it("resolves valid .app bundle paths and rejects mounted DMGs and App Translocation", () => {
    expect(
      resolveRunningMacAppBundle(
        "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)",
      ),
    ).toBe("/Applications/T3 Code (Nightly).app");
    expect(
      resolveRunningMacAppBundle("/Volumes/T3 Code Installer/T3 Code.app/Contents/MacOS/T3 Code"),
    ).toBeNull();
    expect(
      resolveRunningMacAppBundle(
        "/private/var/folders/xx/AppTranslocation/ABC/d/T3 Code.app/Contents/MacOS/T3 Code",
      ),
    ).toBeNull();
    expect(resolveRunningMacAppBundle("/usr/local/bin/node")).toBeNull();
    expect(resolveRunningMacAppBundle("relative/T3 Code.app/Contents/MacOS/T3 Code")).toBeNull();
  });

  it("parses app-update.yml provider and distinguishes adhoc vs Developer ID signing", () => {
    expect(parseAppUpdateProvider(GENERIC_APP_UPDATE_YML)).toBe("generic");
    expect(parseAppUpdateProvider("provider: 'Generic'\n")).toBe("generic");
    expect(parseAppUpdateProvider("provider: github\n")).toBe("github");
    expect(parseAppUpdateProvider("url: https://updates.example.test\n")).toBeNull();

    expect(isAdhocCodesignOutput(ADHOC_CODESIGN)).toBe(true);
    expect(
      isAdhocCodesignOutput(
        "Authority=MarsCode Local Signing\nTeamIdentifier=not set\nSignature size=1683\n",
      ),
    ).toBe(true);
    expect(isAdhocCodesignOutput(DEVELOPER_ID_CODESIGN)).toBe(false);
    expect(
      isAdhocCodesignOutput("Authority=Apple Development: Dev\nTeamIdentifier=not set\n"),
    ).toBe(false);
    expect(
      isAdhocCodesignOutput("Authority=Apple Distribution: Org\nTeamIdentifier=not set\n"),
    ).toBe(false);
    expect(isAdhocCodesignOutput("TeamIdentifier=TEAM123456\n")).toBe(false);
    expect(isAdhocCodesignOutput("")).toBe(false);
  });

  it("activates only for packaged adhoc darwin generic-feed builds and leaves signed builds on Squirrel.Mac", async () => {
    const execPath = "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)";

    // Signed official build stays on Squirrel.Mac.
    const signed = createFakeUpdater();
    expect(
      await prepareMacUpdaterForDownload(
        signed.updater,
        {},
        {
          platform: "darwin",
          execPath,
          readFile: async () => GENERIC_APP_UPDATE_YML,
          inspectCodesign: async () => DEVELOPER_ID_CODESIGN,
        },
      ),
    ).toBe(false);
    expect(isMacZipUpdaterActive(signed.updater)).toBe(false);

    // GitHub provider stays on Squirrel.Mac.
    const github = createFakeUpdater();
    expect(
      await prepareMacUpdaterForDownload(
        github.updater,
        {},
        {
          platform: "darwin",
          execPath,
          readFile: async () => "provider: github\nowner: test\n",
          inspectCodesign: async () => ADHOC_CODESIGN,
        },
      ),
    ).toBe(false);
    expect(isMacZipUpdaterActive(github.updater)).toBe(false);

    // Non-darwin / unpackaged stay inactive.
    const linux = createFakeUpdater();
    expect(
      await prepareMacUpdaterForDownload(
        linux.updater,
        {},
        {
          platform: "linux",
          execPath,
          readFile: async () => GENERIC_APP_UPDATE_YML,
          inspectCodesign: async () => ADHOC_CODESIGN,
        },
      ),
    ).toBe(false);

    const unpackaged = createFakeUpdater({ isPackaged: false });
    expect(
      await prepareMacUpdaterForDownload(
        unpackaged.updater,
        {},
        {
          platform: "darwin",
          execPath,
          readFile: async () => GENERIC_APP_UPDATE_YML,
          inspectCodesign: async () => ADHOC_CODESIGN,
        },
      ),
    ).toBe(false);

    // Adhoc generic-feed darwin build patches updateDownloaded to bypass Squirrel's localhost proxy.
    const adhoc = createFakeUpdater();
    expect(
      await prepareMacUpdaterForDownload(
        adhoc.updater,
        {},
        {
          platform: "darwin",
          execPath,
          readFile: async () => GENERIC_APP_UPDATE_YML,
          inspectCodesign: async () => ADHOC_CODESIGN,
        },
      ),
    ).toBe(true);
    expect(isMacZipUpdaterActive(adhoc.updater)).toBe(true);

    const event: MacUpdateDownloadedEvent = {
      downloadedFile: "/tmp/T3-Code-0.1.17-nightly.20261213.1-arm64.zip",
      version: "0.1.17-nightly.20261213.1",
    };
    const result = await adhoc.updater.updateDownloaded({}, event);
    expect(result).toEqual([]);
    expect(adhoc.getOriginalCalled()).toBe(false);
    expect(adhoc.dispatched).toEqual([event]);
  });
});

describe("MacZipUpdater staging validation and atomic swap", () => {
  it("validates staged .app bundle, spawns swapper with exact args, and schedules quit", async () => {
    const root = makeTempDir("t3-mac-zip-install-");
    const appsDir = NodePath.join(root, "Applications");
    const appPath = NodePath.join(appsDir, "T3 Code (Nightly).app");
    const execPath = NodePath.join(appPath, "Contents", "MacOS", "T3 Code (Nightly)");
    const zipPath = NodePath.join(root, "T3-Code-0.1.17-nightly.20261213.1-arm64.zip");
    NodeFS.mkdirSync(NodePath.dirname(execPath), { recursive: true });
    NodeFS.writeFileSync(execPath, "old-binary");
    NodeFS.writeFileSync(zipPath, "fake-zip");

    const { updater, emittedEvents, getQuitCalled } = createFakeUpdater();
    expect(
      await prepareMacUpdaterForDownload(
        updater,
        {},
        {
          platform: "darwin",
          execPath,
          readFile: async () => GENERIC_APP_UPDATE_YML,
          inspectCodesign: async () => ADHOC_CODESIGN,
        },
      ),
    ).toBe(true);
    await updater.updateDownloaded(
      {},
      {
        downloadedFile: zipPath,
        version: "0.1.17-nightly.20261213.1",
      },
    );

    const spawnedArgs: Array<ReadonlyArray<string>> = [];
    await installDownloadedMacZip(
      updater,
      { isForceRunAfter: true },
      {
        pid: 42424,
        extractZip: async (_zip, stageDir) => {
          const stagedExec = NodePath.join(
            stageDir,
            "T3 Code (Nightly).app",
            "Contents",
            "MacOS",
            "T3 Code (Nightly)",
          );
          NodeFS.mkdirSync(NodePath.dirname(stagedExec), { recursive: true });
          NodeFS.writeFileSync(stagedExec, "new-binary");
          // __MACOSX metadata directory should be ignored.
          NodeFS.mkdirSync(NodePath.join(stageDir, "__MACOSX"), { recursive: true });
        },
        readInfoPlist: async (plistPath): Promise<MacAppInfoPlist> => ({
          bundleId: "com.t3tools.t3code",
          shortVersion: plistPath.startsWith(appPath)
            ? "0.1.16-nightly.20261212.1"
            : "0.1.17-nightly.20261213.1",
          executable: "T3 Code (Nightly)",
        }),
        spawnSwapper: (args) => {
          spawnedArgs.push(args);
        },
        scheduleQuit: (fn) => fn(),
      },
    );

    expect(spawnedArgs).toHaveLength(1);
    const [pidArg, targetArg, stagedArg, stageDirArg, relaunchArg] = spawnedArgs[0]!;
    expect(pidArg).toBe("42424");
    expect(targetArg).toBe(appPath);
    expect(stageDirArg?.startsWith(NodePath.join(appsDir, ".t3-update-"))).toBe(true);
    expect(stagedArg).toBe(NodePath.join(stageDirArg!, "T3 Code (Nightly).app"));
    expect(relaunchArg).toBe("1");
    expect(emittedEvents).toEqual(["before-quit-for-update"]);
    expect(getQuitCalled()).toBe(true);
  });

  it("cleans up staging directory and allows retry on bundle-id, version, or executable mismatch", async () => {
    const root = makeTempDir("t3-mac-zip-reject-");
    const appsDir = NodePath.join(root, "Applications");
    const appPath = NodePath.join(appsDir, "T3 Code (Nightly).app");
    const execPath = NodePath.join(appPath, "Contents", "MacOS", "T3 Code (Nightly)");
    const zipPath = NodePath.join(root, "update.zip");
    NodeFS.mkdirSync(NodePath.dirname(execPath), { recursive: true });
    NodeFS.writeFileSync(execPath, "old");
    NodeFS.writeFileSync(zipPath, "zip");

    const { updater, getQuitCalled } = createFakeUpdater();
    await prepareMacUpdaterForDownload(
      updater,
      {},
      {
        platform: "darwin",
        execPath,
        readFile: async () => GENERIC_APP_UPDATE_YML,
        inspectCodesign: async () => ADHOC_CODESIGN,
      },
    );
    await updater.updateDownloaded(
      {},
      {
        downloadedFile: zipPath,
        version: "0.1.17-nightly.20261213.2",
      },
    );

    const extractValidTree = async (_zip: string, stageDir: string) => {
      const stagedExec = NodePath.join(
        stageDir,
        "T3 Code (Nightly).app",
        "Contents",
        "MacOS",
        "T3 Code (Nightly)",
      );
      NodeFS.mkdirSync(NodePath.dirname(stagedExec), { recursive: true });
      NodeFS.writeFileSync(stagedExec, "new");
    };

    // 1. Bundle ID mismatch.
    await expect(
      installDownloadedMacZip(
        updater,
        { isForceRunAfter: true },
        {
          extractZip: extractValidTree,
          readInfoPlist: async (plistPath) => ({
            bundleId: plistPath.startsWith(appPath) ? "com.t3tools.t3code" : "com.evil.other",
            shortVersion: "0.1.17-nightly.20261213.2",
            executable: "T3 Code (Nightly)",
          }),
          spawnSwapper: () => {
            throw new Error("should not spawn");
          },
        },
      ),
    ).rejects.toThrow(/bundle identifier mismatch/i);

    // 2. Version mismatch (also proves `installing` flag was reset so retry ran).
    await expect(
      installDownloadedMacZip(
        updater,
        { isForceRunAfter: true },
        {
          extractZip: extractValidTree,
          readInfoPlist: async () => ({
            bundleId: "com.t3tools.t3code",
            shortVersion: "0.1.16-nightly.20261212.1",
            executable: "T3 Code (Nightly)",
          }),
          spawnSwapper: () => {
            throw new Error("should not spawn");
          },
        },
      ),
    ).rejects.toThrow(/version mismatch/i);

    // 3. Symlink executable is rejected.
    await expect(
      installDownloadedMacZip(
        updater,
        { isForceRunAfter: true },
        {
          extractZip: async (_zip, stageDir) => {
            const macOsDir = NodePath.join(stageDir, "T3 Code (Nightly).app", "Contents", "MacOS");
            NodeFS.mkdirSync(macOsDir, { recursive: true });
            NodeFS.symlinkSync("/bin/sh", NodePath.join(macOsDir, "T3 Code (Nightly)"));
          },
          readInfoPlist: async () => ({
            bundleId: "com.t3tools.t3code",
            shortVersion: "0.1.17-nightly.20261213.2",
            executable: "T3 Code (Nightly)",
          }),
          spawnSwapper: () => {
            throw new Error("should not spawn");
          },
        },
      ),
    ).rejects.toThrow(/executable is missing/i);

    expect(getQuitCalled()).toBe(false);
    // All temporary .t3-update-* staging dirs must have been removed.
    const remaining = NodeFS.readdirSync(appsDir).filter((name) => name.startsWith(".t3-update-"));
    expect(remaining).toEqual([]);
  });

  it("executes real POSIX swapper script: waits for parent exit, swaps atomically, cleans up, relaunches, and rolls back on failure", async () => {
    const root = makeTempDir("t3-mac-swap-sh-");
    const appsDir = NodePath.join(root, "Applications");
    const appPath = NodePath.join(appsDir, "T3 Code (Nightly).app");
    const stageDir = NodePath.join(appsDir, ".t3-update-stage1");
    const stagedApp = NodePath.join(stageDir, "T3 Code (Nightly).app");
    const stubBin = NodePath.join(root, "bin");
    const openLog = NodePath.join(root, "open.log");

    NodeFS.mkdirSync(appPath, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(appPath, "version.txt"), "old-version");
    NodeFS.mkdirSync(stagedApp, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(stagedApp, "version.txt"), "new-version");
    NodeFS.mkdirSync(stubBin, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(stubBin, "open"),
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(openLog)}\n`,
      { mode: 0o755 },
    );

    // Start a real short-lived process standing in for the quitting Electron parent.
    const parent = NodeChildProcess.spawn("sleep", ["0.4"], { stdio: "ignore" });
    expect(parent.pid).toBeDefined();

    const swapper = NodeChildProcess.spawn(
      "/bin/sh",
      ["-c", MAC_APP_SWAP_SCRIPT, "_", String(parent.pid), appPath, stagedApp, stageDir, "1"],
      {
        env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ""}` },
        stdio: "pipe",
      },
    );

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      swapper.once("error", reject);
      swapper.once("close", (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(appPath, "version.txt"), "utf8")).toBe("new-version");
    expect(NodeFS.existsSync(stageDir)).toBe(false);
    expect(NodeFS.readdirSync(appsDir).filter((n) => n.startsWith(".t3-update-"))).toEqual([]);
    expect(NodeFS.readFileSync(openLog, "utf8").trim()).toBe(`-a ${appPath}`);

    // Rollback test: if stagedApp is missing when swap runs, original appPath must be restored and relaunched.
    const brokenStage = NodePath.join(appsDir, ".t3-update-broken");
    NodeFS.mkdirSync(brokenStage, { recursive: true });
    const rollbackRes = NodeChildProcess.spawnSync(
      "/bin/sh",
      [
        "-c",
        MAC_APP_SWAP_SCRIPT,
        "_",
        "999999999",
        appPath,
        NodePath.join(brokenStage, "Missing.app"),
        brokenStage,
        "1",
      ],
      {
        env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ""}` },
        encoding: "utf8",
      },
    );
    expect(rollbackRes.status).not.toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(appPath, "version.txt"), "utf8")).toBe("new-version");
    expect(NodeFS.existsSync(brokenStage)).toBe(false);
    expect(NodeFS.readFileSync(openLog, "utf8").trim().split("\n")).toEqual([
      `-a ${appPath}`,
      `-a ${appPath}`,
    ]);
  });

  it("restores Squirrel delegation and clears stale pendingDownload across generic -> non-generic -> generic switches on the same updater", async () => {
    const execPath = "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)";
    const receivedCalls: Array<{
      readonly receiver: unknown;
      readonly zipFileInfo: unknown;
      readonly event: MacUpdateDownloadedEvent;
    }> = [];
    const fake = createFakeUpdater();
    fake.updater.updateDownloaded = async function (this: MacUpdaterInternals, zipFileInfo, event) {
      receivedCalls.push({ receiver: this, zipFileInfo, event });
      return ["squirrel-handled"];
    };

    const deps = {
      platform: "darwin" as const,
      execPath,
      readFile: async () => GENERIC_APP_UPDATE_YML,
      inspectCodesign: async () => ADHOC_CODESIGN,
    };

    // 1. Activate on explicit generic feed and record a pending download.
    expect(
      await prepareMacUpdaterForDownload(fake.updater, { explicitGenericFeed: true }, deps),
    ).toBe(true);
    expect(isMacZipUpdaterActive(fake.updater)).toBe(true);
    await fake.updater.updateDownloaded(
      { url: "https://updates.example.test/v1.zip" },
      { downloadedFile: "/tmp/v1.zip", version: "1.0.0" },
    );
    expect(fake.dispatched).toHaveLength(1);
    expect(receivedCalls).toHaveLength(0);

    // 2. Explicitly switch to a non-generic feed (even though app-update.yml is generic):
    //    must deactivate, clear stale pendingDownload, and delegate back to original Squirrel handler.
    expect(
      await prepareMacUpdaterForDownload(fake.updater, { explicitGenericFeed: false }, deps),
    ).toBe(false);
    expect(isMacZipUpdaterActive(fake.updater)).toBe(false);
    const squirrelZipInfo = { url: "https://github.com/example/v2.zip" };
    const squirrelEvent = { downloadedFile: "/tmp/v2.zip", version: "2.0.0" };
    expect(await fake.updater.updateDownloaded(squirrelZipInfo, squirrelEvent)).toEqual([
      "squirrel-handled",
    ]);
    expect(receivedCalls).toEqual([
      { receiver: fake.updater, zipFileInfo: squirrelZipInfo, event: squirrelEvent },
    ]);
    await expect(
      installDownloadedMacZip(fake.updater, { isForceRunAfter: true }, deps),
    ).rejects.toThrow(/not active/);

    // 3. Switch back to explicit generic feed: reactivates cleanly without leftover v1 download.
    expect(
      await prepareMacUpdaterForDownload(fake.updater, { explicitGenericFeed: true }, deps),
    ).toBe(true);
    expect(isMacZipUpdaterActive(fake.updater)).toBe(true);
    await expect(
      installDownloadedMacZip(fake.updater, { isForceRunAfter: true }, deps),
    ).rejects.toThrow(/No downloaded macOS update archive/);
  });
});
