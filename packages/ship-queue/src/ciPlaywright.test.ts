// oxlint-disable effecttsgo/node-builtin-import -- Runs infra/ci-host/ci-playwright.sh against realistic Playwright 1.66+ and <=1.65 layouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { homeEnvAt } from "@t3tools/guard-protocol/testing/cli-home";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { validateCiHostsManifest } from "./ciHosts.ts";

const REPO = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../../..");
const SCRIPT = NodePath.join(REPO, "infra/ci-host/ci-playwright.sh");
const MANIFEST = NodePath.join(REPO, "infra/ci-host/ci-hosts.json");

let tmp: string;
let home: string;
let cacheDir: string;
let webkitCacheDir: string;
let pwDir: string;

function writeStubPlaywright(version: string, dirs: Record<string, ReadonlyArray<string>>): void {
  NodeFS.mkdirSync(pwDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(pwDir, "package.json"), JSON.stringify({ version }));
  NodeFS.writeFileSync(
    NodePath.join(pwDir, "cli.js"),
    `const dirs = ${JSON.stringify(dirs)};
const browser = process.argv[process.argv.length - 1];
for (const loc of dirs[browser] ?? []) {
  console.log("  Install location:    " + loc);
}
`,
  );
}

function makeBuildDir(
  dir: string,
  opts: {
    readonly complete?: boolean;
    readonly validated?: boolean;
    readonly binRel?: string;
  },
): void {
  NodeFS.mkdirSync(dir, { recursive: true });
  if (opts.complete !== false) {
    NodeFS.writeFileSync(NodePath.join(dir, "INSTALLATION_COMPLETE"), "");
  }
  if (opts.validated) {
    NodeFS.writeFileSync(NodePath.join(dir, "DEPENDENCIES_VALIDATED"), "");
  }
  if (opts.binRel) {
    const binPath = NodePath.join(dir, opts.binRel);
    NodeFS.mkdirSync(NodePath.dirname(binPath), { recursive: true });
    // Symlink a real host binary so Linux `ldd` exercises real ELF inspection.
    NodeFS.symlinkSync(process.execPath, binPath);
  }
}

function runProbe(browser: "chromium" | "webkit", extraPathDir?: string) {
  const basePath = `${NodePath.dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const pathVal = extraPathDir ? `${extraPathDir}:${basePath}` : basePath;
  return NodeChildProcess.spawnSync("bash", [SCRIPT, "probe", browser], {
    encoding: "utf8",
    env: {
      ...homeEnvAt(home),
      PATH: pathVal,
    },
  });
}

beforeEach(() => {
  tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ci-playwright-")));
  home = NodePath.join(tmp, "home");
  cacheDir = NodePath.join(home, ".cache", "ms-playwright");
  webkitCacheDir = NodePath.join(home, ".local", "share", "ship-queue-ci", "ms-playwright");
  pwDir = NodePath.join(
    home,
    ".local",
    "share",
    "ship-queue-ci",
    "npm",
    "lib",
    "node_modules",
    "playwright-core",
  );
  NodeFS.mkdirSync(home, { recursive: true });
});

afterEach(() => {
  NodeFS.rmSync(tmp, { recursive: true, force: true });
});

describe("ci-playwright.sh probe", () => {
  it("accepts Playwright 1.66+ chromium and ffmpeg builds without DEPENDENCIES_VALIDATED when Linux binaries resolve all libs", () => {
    const chromiumDir = NodePath.join(cacheDir, "chromium-1260");
    const shellDir = NodePath.join(cacheDir, "chromium_headless_shell-1260");
    const ffmpegDir = NodePath.join(cacheDir, "ffmpeg-1013");
    makeBuildDir(chromiumDir, { binRel: "chrome-linux64/chrome" });
    makeBuildDir(shellDir, { binRel: "chrome-headless-shell-linux64/chrome-headless-shell" });
    makeBuildDir(ffmpegDir, { binRel: "ffmpeg-linux" });
    writeStubPlaywright("1.66.1", { chromium: [chromiumDir, ffmpegDir, shellDir] });

    const res = runProbe("chromium");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("1.66.1");
  });

  it("accepts Playwright 1.66+ webkit when webkit has DEPENDENCIES_VALIDATED and ffmpeg only has INSTALLATION_COMPLETE", () => {
    const webkitDir = NodePath.join(webkitCacheDir, "webkit-2413");
    const ffmpegDir = NodePath.join(webkitCacheDir, "ffmpeg-1013");
    makeBuildDir(webkitDir, { validated: true });
    makeBuildDir(ffmpegDir, { binRel: "ffmpeg-linux" });
    writeStubPlaywright("1.66.1", { webkit: [webkitDir, ffmpegDir] });

    const binDir = NodePath.join(tmp, "bin-dbus");
    NodeFS.mkdirSync(binDir, { recursive: true });
    const dbusStub = NodePath.join(binDir, "dbus-run-session");
    NodeFS.writeFileSync(dbusStub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const res = runProbe("webkit", binDir);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("1.66.1");
  });

  it("rejects webkit when DEPENDENCIES_VALIDATED is missing", () => {
    const webkitDir = NodePath.join(webkitCacheDir, "webkit-2413");
    const ffmpegDir = NodePath.join(webkitCacheDir, "ffmpeg-1013");
    makeBuildDir(webkitDir, { validated: false });
    makeBuildDir(ffmpegDir, { binRel: "ffmpeg-linux" });
    writeStubPlaywright("1.66.1", { webkit: [webkitDir, ffmpegDir] });

    const binDir = NodePath.join(tmp, "bin-dbus-reject");
    NodeFS.mkdirSync(binDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(binDir, "dbus-run-session"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });

    const res = runProbe("webkit", binDir);
    expect(res.status).not.toBe(0);
  });

  it("rejects chromium when INSTALLATION_COMPLETE or executable is missing", () => {
    const chromiumDir = NodePath.join(cacheDir, "chromium-1260");
    const shellDir = NodePath.join(cacheDir, "chromium_headless_shell-1260");
    makeBuildDir(chromiumDir, { complete: false, binRel: "chrome-linux64/chrome" });
    makeBuildDir(shellDir, { binRel: "chrome-headless-shell-linux64/chrome-headless-shell" });
    writeStubPlaywright("1.66.1", { chromium: [chromiumDir, shellDir] });

    expect(runProbe("chromium").status).not.toBe(0);

    NodeFS.writeFileSync(NodePath.join(chromiumDir, "INSTALLATION_COMPLETE"), "");
    NodeFS.rmSync(NodePath.join(chromiumDir, "chrome-linux64/chrome"));
    const linuxUnameDir = NodePath.join(tmp, "bin-linux-uname");
    NodeFS.mkdirSync(linuxUnameDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(linuxUnameDir, "uname"), "#!/bin/sh\necho Linux\n", {
      mode: 0o755,
    });
    expect(runProbe("chromium", linuxUnameDir).status).not.toBe(0);
  });

  it("rejects chromium on Linux when ldd reports a missing shared library (with positive control)", () => {
    const chromiumDir = NodePath.join(cacheDir, "chromium-1260");
    makeBuildDir(chromiumDir, { binRel: "chrome-linux64/chrome" });
    writeStubPlaywright("1.66.1", { chromium: [chromiumDir] });

    const okBinDir = NodePath.join(tmp, "bin-clean-lib");
    NodeFS.mkdirSync(okBinDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(okBinDir, "uname"), "#!/bin/sh\necho Linux\n", {
      mode: 0o755,
    });
    NodeFS.writeFileSync(
      NodePath.join(okBinDir, "ldd"),
      "#!/bin/sh\necho 'libc.so.6 => /lib/x86_64-linux-gnu/libc.so.6'\nexit 0\n",
      { mode: 0o755 },
    );
    expect(runProbe("chromium", okBinDir).status).toBe(0);

    const badBinDir = NodePath.join(tmp, "bin-missing-lib");
    NodeFS.mkdirSync(badBinDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(badBinDir, "uname"), "#!/bin/sh\necho Linux\n", {
      mode: 0o755,
    });
    NodeFS.writeFileSync(
      NodePath.join(badBinDir, "ldd"),
      "#!/bin/sh\necho 'libnss3.so => not found'\nexit 0\n",
      { mode: 0o755 },
    );
    expect(runProbe("chromium", badBinDir).status).not.toBe(0);
  });

  it("allows statically linked ffmpeg on Linux but rejects non-dynamic chromium binaries", () => {
    const chromiumDir = NodePath.join(cacheDir, "chromium-1260");
    const ffmpegDir = NodePath.join(cacheDir, "ffmpeg-1013");
    makeBuildDir(chromiumDir, { binRel: "chrome-linux64/chrome" });
    makeBuildDir(ffmpegDir, { binRel: "ffmpeg-linux" });

    const staticBinDir = NodePath.join(tmp, "bin-static-ldd");
    NodeFS.mkdirSync(staticBinDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(staticBinDir, "uname"), "#!/bin/sh\necho Linux\n", {
      mode: 0o755,
    });
    NodeFS.writeFileSync(
      NodePath.join(staticBinDir, "ldd"),
      "#!/bin/sh\necho 'not a dynamic executable' >&2\nexit 1\n",
      { mode: 0o755 },
    );

    writeStubPlaywright("1.66.1", { chromium: [ffmpegDir] });
    expect(runProbe("chromium", staticBinDir).status).toBe(0);

    writeStubPlaywright("1.66.1", { chromium: [chromiumDir] });
    expect(runProbe("chromium", staticBinDir).status).not.toBe(0);
  });

  it("accepts legacy Playwright <=1.65 layouts that have DEPENDENCIES_VALIDATED", () => {
    const chromiumDir = NodePath.join(cacheDir, "chromium-1255");
    makeBuildDir(chromiumDir, { validated: true });
    writeStubPlaywright("1.65.2", { chromium: [chromiumDir] });

    const res = runProbe("chromium");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("1.65.2");
  });

  it("declares ci-playwright.sh probe for both Playwright tools in ci-hosts.json", () => {
    const raw = JSON.parse(NodeFS.readFileSync(MANIFEST, "utf8")) as Record<string, unknown>;
    const validated = validateCiHostsManifest({
      ...raw,
      hosts: [{ name: "ci-host", ssh: null, role: "ci", data_root: "/tmp/ci" }],
    });
    expect(validated.ok, validated.errors.join("; ")).toBe(true);
    expect(validated.manifest?.toolchain["playwright-chromium"]?.probe).toContain(
      'ci-playwright.sh" probe chromium',
    );
    expect(validated.manifest?.toolchain["playwright-webkit"]?.probe).toContain(
      'ci-playwright.sh" probe webkit',
    );
  });
});
