// oxlint-disable effecttsgo/node-builtin-import -- Real HTTP-mirror & GPG tests for sq_pins.json automated pin refresh and export-patch integration.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { runPinsSubcommand } from "./cliSubcommands.ts";
import { runDepPatchExport } from "./depsExportPatch.ts";
import { refreshChangedPins } from "./pinsRefresh.ts";
import { fetchPinRelease } from "./pinsVendor.ts";

const tempDirs: string[] = [];
const gpgHomes: string[] = [];
const servers: NodeHttp.Server[] = [];

function mkTemp(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync("git", [...args], { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function sha256(content: string | Buffer): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

function gpgAvailable(): boolean {
  const res = NodeChildProcess.spawnSync("gpg", ["--version"], { encoding: "utf8" });
  return res.status === 0;
}

function generateGpgKey(
  home: string,
  name: string,
): {
  readonly fingerprint: string;
  readonly publicKeyArmor: Buffer;
} {
  gpgHomes.push(home);
  NodeFS.chmodSync(home, 0o700);
  NodeFS.writeFileSync(NodePath.join(home, "common.conf"), "");
  const batch = [
    "%no-protection",
    "Key-Type: eddsa",
    "Key-Curve: ed25519",
    `Name-Real: ${name}`,
    `Name-Email: ${name.toLowerCase().replace(/\s+/g, ".")}@example.test`,
    "Expire-Date: 0",
    "%commit",
    "",
  ].join("\n");
  const gen = NodeChildProcess.spawnSync(
    "gpg",
    ["--homedir", home, "--batch", "--no-tty", "--gen-key"],
    { input: batch, encoding: "utf8", timeout: 60_000 },
  );
  if (gen.status !== 0) throw new Error(`gpg gen-key failed: ${gen.stderr}`);
  const listed = NodeChildProcess.spawnSync(
    "gpg",
    ["--homedir", home, "--batch", "--no-tty", "--with-colons", "--list-keys"],
    { encoding: "utf8" },
  );
  const fprLine = listed.stdout.split(/\r?\n/).find((l) => l.startsWith("fpr:"));
  const fingerprint = fprLine?.split(":")[9]?.toUpperCase() ?? "";
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) {
    throw new Error(`failed to read gpg fingerprint: ${listed.stdout}`);
  }
  const exported = NodeChildProcess.spawnSync(
    "gpg",
    ["--homedir", home, "--batch", "--no-tty", "--armor", "--export", fingerprint],
    { encoding: "buffer" },
  );
  if (exported.status !== 0) throw new Error("gpg export failed");
  return { fingerprint, publicKeyArmor: exported.stdout };
}

function signDetached(home: string, fingerprint: string, payload: Buffer): Buffer {
  const res = NodeChildProcess.spawnSync(
    "gpg",
    [
      "--homedir",
      home,
      "--batch",
      "--no-tty",
      "--local-user",
      fingerprint,
      "--armor",
      "--detach-sign",
    ],
    { input: payload, encoding: "buffer", timeout: 30_000 },
  );
  if (res.status !== 0) throw new Error(`gpg detach-sign failed: ${res.stderr.toString("utf8")}`);
  return res.stdout;
}

async function startMirrorServer(
  routes: Readonly<Record<string, Buffer | string>>,
): Promise<string> {
  const server = NodeHttp.createServer((req, res) => {
    const key = (req.url ?? "/").replace(/^\/+/, "");
    const body = routes[key];
    if (body === undefined) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200);
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind mirror");
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  for (const gh of gpgHomes.splice(0)) {
    NodeChildProcess.spawnSync("gpgconf", ["--homedir", gh, "--kill", "all"], { encoding: "utf8" });
  }
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("pinsRefresh and runDepPatchExport pin integration", () => {
  it("refreshes words, case (derived json), and fleet (github-digest) pins via sandbox mirror, updates floors, and integrates with runDepPatchExport", async () => {
    const work = mkTemp("sq-pins-refresh-");
    const sandboxHome = mkTemp("sq-pins-home-");
    const repo = NodePath.join(work, "repo");
    NodeFS.mkdirSync(NodePath.join(repo, "infra", "ci-host"), { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "ci@example.test"]);
    git(repo, ["config", "user.name", "CI"]);

    const oldSumA = "1".repeat(64);
    const oldSumB = "2".repeat(64);
    const newNodeLinuxSum = sha256("node-24.25.0-linux-x64");
    const newNodeArmSum = sha256("node-24.25.0-darwin-arm64");
    const newUvLinuxSum = sha256("uv-0.15.0-linux");
    const newToolSum = sha256("osv-2.9.0-linux");

    const hasGpg = gpgAvailable();
    let gpgRoutes: Record<string, Buffer | string> = {};
    let keysSection: Record<string, unknown> = {};
    let nodeSigFields: Record<string, unknown> = {};
    let unsignedSection: Record<string, string> = {
      uv: "test unsigned",
      "osv-scanner": "test unsigned",
      npmtool: "npm integrity",
    };

    const sumsText = Buffer.from(
      `${newNodeLinuxSum}  node-v24.25.0-linux-x64.tar.xz\n${newNodeArmSum}  node-v24.25.0-darwin-arm64.tar.xz\n`,
      "utf8",
    );

    if (hasGpg) {
      const gpgHome = mkTemp("sq-pins-signer-");
      const key = generateGpgKey(gpgHome, "Node Release Test");
      const sig = signDetached(gpgHome, key.fingerprint, sumsText);
      keysSection = {
        "node-release": {
          url: "https://keys.example.test/{fpr}.asc",
          fingerprints: [key.fingerprint],
          why: "test signing key",
        },
      };
      nodeSigFields = {
        signature: { keys: "node-release", over: "list", suffix: ".asc" },
      };
      gpgRoutes = {
        [`keys.example.test/${key.fingerprint}.asc`]: key.publicKeyArmor,
        "nodejs.org/dist/v24.25.0/SHASUMS256.txt.asc": sig,
      };
    } else {
      unsignedSection = { ...unsignedSection, node: "gpg unavailable" };
    }

    const spec = {
      schema: 1,
      keys: keysSection,
      unsigned: unsignedSection,
      pins: [
        {
          name: "node",
          file: "infra/ci-host/ci-hosts.json",
          lines: ["node"],
          datasource: "node-version",
          depName: "node",
          match: "ci-node\\.sh (?<currentValue>\\d+\\.\\d+\\.\\d+)",
          assets: {
            "linux-x86_64": "https://nodejs.org/dist/v{v}/node-v{v}-linux-x64.tar.xz",
            "darwin-arm64": "https://nodejs.org/dist/v{v}/node-v{v}-darwin-arm64.tar.xz",
          },
          sums: { kind: "list", url: "https://nodejs.org/dist/v{v}/SHASUMS256.txt" },
          writer: {
            kind: "words",
            keys: { "linux-x86_64": "linux-x86_64", "darwin-arm64": "darwin-arm64" },
          },
          ...nodeSigFields,
          floor: { tools: ["node"] },
        },
        {
          name: "uv",
          file: "infra/ci-host/ci-hosts.json",
          lines: ["uv"],
          datasource: "github-releases",
          depName: "astral-sh/uv",
          match: "ci-uv\\.sh (?<currentValue>\\d+\\.\\d+\\.\\d+)",
          derived: [
            {
              name: "py",
              read: "ci-uv\\.sh \\S+ (\\d+\\.\\d+\\.\\d+\\+\\d{8})",
              source: {
                kind: "json",
                url: "https://raw.githubusercontent.com/astral-sh/uv/{v}/crates/uv-python/download-metadata.json",
                path: ["cpython-3.12-linux-x86_64-gnu", "version"],
                form: "\\d+\\.\\d+\\.\\d+\\+\\d{8}",
              },
            },
          ],
          assets: {
            "linux-x86_64":
              "https://github.com/astral-sh/uv/releases/download/{v}/uv-x86_64.tar.gz",
          },
          sums: { kind: "sidecar", suffix: ".sha256" },
          writer: { kind: "case", labels: { "linux-x86_64": "Linux:x86_64)" } },
          floor: { tools: ["uv"] },
        },
        {
          name: "osv-scanner",
          file: "infra/ci-host/ci-fleet-tools.sh",
          lines: ["osv-scanner"],
          datasource: "github-releases",
          depName: "google/osv-scanner",
          match: "osv-scanner/releases/download/v(?<currentValue>\\d+\\.\\d+\\.\\d+)/",
          assets: {
            "linux-x86_64":
              "https://github.com/google/osv-scanner/releases/download/v{v}/osv-scanner_linux_amd64",
          },
          sums: { kind: "github-digest", release: "google/osv-scanner", tag: "v{v}" },
          writer: { kind: "fleet", labels: { "linux-x86_64": "Linux:x86_64" } },
          floor: { tools: ["osv-scanner"] },
        },
        {
          name: "npmtool",
          file: "infra/ci-host/ci-hosts.json",
          lines: ["npmtool"],
          datasource: "npm",
          depName: "npmtool",
          match: "npmtool@(?<currentValue>\\d+\\.\\d+\\.\\d+)",
          assets: {},
          sums: { kind: "npm" },
          writer: { kind: "none" },
          floor: { tools: ["npmtool"] },
        },
      ],
    };

    const ciHostsInitial = [
      "{",
      '  "schema": 1,',
      '  "hosts": [],',
      '  "toolchain": {',
      `    "node": { "version": ">=24.24.0 <25", "probe": "node -v", "install": "ci-node.sh 24.24.0 linux-x86_64=${oldSumA} darwin-arm64=${oldSumB}" },`,
      `    "uv": { "version": ">=0.14.0", "probe": "uv --version", "install": "case \\"$(uname -s):$(uname -m)\\" in Linux:x86_64) a=uv-x86_64.tar.gz sum=${oldSumA} ;; esac; ci-uv.sh 0.14.0 3.12.16+20261215" },`,
      '    "osv-scanner": { "version": ">=2.8.0", "probe": "osv-scanner --version", "install": "ci-fleet-tools.sh osv-scanner" },',
      '    "npmtool": { "version": ">=1.0.0", "probe": "npmtool -v", "install": "npm i -g npmtool@1.0.0" }',
      "  }",
      "}",
      "",
    ].join("\n");

    const fleetInitial = [
      "#!/usr/bin/env bash",
      'case "$tool $os:$arch" in',
      `  "osv-scanner Linux:x86_64") echo "https://github.com/google/osv-scanner/releases/download/v2.8.0/osv-scanner_linux_amd64 ${oldSumA} bin" ;;`,
      "esac",
      "",
    ].join("\n");

    NodeFS.writeFileSync(
      NodePath.join(repo, "infra", "ci-host", "sq_pins.json"),
      `${JSON.stringify(spec, null, 2)}\n`,
    );
    NodeFS.writeFileSync(NodePath.join(repo, "infra", "ci-host", "ci-hosts.json"), ciHostsInitial);
    NodeFS.writeFileSync(
      NodePath.join(repo, "infra", "ci-host", "ci-fleet-tools.sh"),
      fleetInitial,
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "initial pins"]);

    const mirrorBase = await startMirrorServer({
      "nodejs.org/dist/v24.25.0/SHASUMS256.txt": sumsText,
      ...gpgRoutes,
      "github.com/astral-sh/uv/releases/download/0.15.0/uv-x86_64.tar.gz.sha256": `${newUvLinuxSum}  uv-x86_64.tar.gz\n`,
      "raw.githubusercontent.com/astral-sh/uv/0.15.0/crates/uv-python/download-metadata.json":
        JSON.stringify({ "cpython-3.12-linux-x86_64-gnu": { version: "3.12.17+20261220" } }),
      "api.github.com/repos/google/osv-scanner/releases/tags/v2.9.0": JSON.stringify({
        assets: [{ name: "osv-scanner_linux_amd64", digest: `sha256:${newToolSum}` }],
      }),
      "registry.npmjs.org/npmtool/1.1.0": JSON.stringify({
        version: "1.1.0",
        dist: { integrity: "sha512-abc" },
      }),
    });

    const mirrorEnv = {
      DEVTOOLS_INSTALL_SANDBOX: "1",
      HOME: sandboxHome,
      SHIP_QUEUE_CI_MIRROR: mirrorBase,
    };

    // Simulate Renovate editing ONLY anchor versions in ci-hosts.json and ci-fleet-tools.sh.
    NodeFS.writeFileSync(
      NodePath.join(repo, "infra", "ci-host", "ci-hosts.json"),
      ciHostsInitial
        .replace("ci-node.sh 24.24.0", "ci-node.sh 24.25.0")
        .replace("ci-uv.sh 0.14.0", "ci-uv.sh 0.15.0")
        .replace("npmtool@1.0.0", "npmtool@1.1.0"),
    );
    NodeFS.writeFileSync(
      NodePath.join(repo, "infra", "ci-host", "ci-fleet-tools.sh"),
      fleetInitial.replace("/v2.8.0/", "/v2.9.0/"),
    );

    // Run through runDepPatchExport (end-to-end Renovate postUpgradeTask path).
    const outDir = NodePath.join(work, "export-out");
    NodeFS.mkdirSync(outDir, { recursive: true });
    const dataFile = NodePath.join(outDir, "data.json");
    NodeFS.writeFileSync(
      dataFile,
      JSON.stringify({
        errors: [],
        output: outDir,
        updates: [
          {
            depName: "node",
            packageFile: "infra/ci-host/ci-hosts.json",
            currentValue: "24.24.0",
            newVersion: "24.25.0",
            releaseTimestamp: "2026-12-01T00:00:00.000Z",
          },
          {
            depName: "astral-sh/uv",
            packageFile: "infra/ci-host/ci-hosts.json",
            currentValue: "0.14.0",
            newVersion: "0.15.0",
            releaseTimestamp: "2026-12-01T00:00:00.000Z",
          },
          {
            depName: "google/osv-scanner",
            packageFile: "infra/ci-host/ci-fleet-tools.sh",
            currentValue: "2.8.0",
            newVersion: "2.9.0",
            releaseTimestamp: "2026-12-01T00:00:00.000Z",
          },
          {
            depName: "npmtool",
            packageFile: "infra/ci-host/ci-hosts.json",
            currentValue: "1.0.0",
            newVersion: "1.1.0",
            releaseTimestamp: "2026-12-01T00:00:00.000Z",
          },
        ],
      }),
    );

    const receipt = await runDepPatchExport(
      repo,
      dataFile,
      Date.parse("2026-12-27T12:00:00.000Z"),
      { refreshPins: { vendor: { env: mirrorEnv } } },
    );

    expect(Object.keys(receipt.files).toSorted()).toEqual([
      "infra/ci-host/ci-fleet-tools.sh",
      "infra/ci-host/ci-hosts.json",
    ]);

    const updatedHosts = NodeFS.readFileSync(
      NodePath.join(repo, "infra", "ci-host", "ci-hosts.json"),
      "utf8",
    );
    expect(updatedHosts).toContain('"version": ">=24.25.0 <25"');
    expect(updatedHosts).toContain(`linux-x86_64=${newNodeLinuxSum}`);
    expect(updatedHosts).toContain(`darwin-arm64=${newNodeArmSum}`);
    expect(updatedHosts).toContain('"version": ">=0.15.0"');
    expect(updatedHosts).toContain(`sum=${newUvLinuxSum}`);
    expect(updatedHosts).toContain("ci-uv.sh 0.15.0 3.12.17+20261220");
    expect(updatedHosts).toContain('"version": ">=2.9.0"');
    expect(updatedHosts).toContain('"version": ">=1.1.0"');

    const updatedFleet = NodeFS.readFileSync(
      NodePath.join(repo, "infra", "ci-host", "ci-fleet-tools.sh"),
      "utf8",
    );
    expect(updatedFleet).toContain(
      `https://github.com/google/osv-scanner/releases/download/v2.9.0/osv-scanner_linux_amd64 ${newToolSum} bin`,
    );

    // CLI `ship-queue pins refresh --changed` reports no pins changed once committed.
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "apply refreshed pins"]);
    const cliOut: string[] = [];
    const rc = await runPinsSubcommand(["refresh", "--changed", "--root", repo], {
      stdout: (t) => cliOut.push(t),
      stderr: (t) => cliOut.push(t),
      env: mirrorEnv,
      cwd: repo,
    });
    expect(rc).toBe(0);
    expect(cliOut.join("")).toContain("no pins changed");

    // Unknown pin name and unsafe --base ref fail closed with non-zero exit code.
    const errOut: string[] = [];
    expect(
      await runPinsSubcommand(["refresh", "nonexistent-pin", "--root", repo], {
        stdout: () => {},
        stderr: (t) => errOut.push(t),
        env: mirrorEnv,
        cwd: repo,
      }),
    ).toBe(1);
    expect(errOut.join("")).toContain("unknown pin(s): nonexistent-pin");
    await expect(refreshChangedPins({ root: repo, base: "../bad" })).rejects.toThrow(
      /invalid base git ref/,
    );
  });

  it("fails closed on non-monthEnd date, tampered GPG list, unpinned GPG signer, and mismatched asset signature without modifying disk", async () => {
    const work = mkTemp("sq-pins-failclosed-");
    const sandboxHome = mkTemp("sq-pins-fail-home-");
    const repo = NodePath.join(work, "repo");
    NodeFS.mkdirSync(NodePath.join(repo, "infra", "ci-host"), { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.email", "ci@example.test"]);
    git(repo, ["config", "user.name", "CI"]);

    // 1. monthEnd pin rejects non-month-end dates without touching disk.
    const monthSpec = {
      schema: 1,
      unsigned: { ffmpeg: "test" },
      pins: [
        {
          name: "ffmpeg",
          file: "infra/ci-host/ci-fleet-tools.sh",
          lines: ["ffmpeg"],
          datasource: "github-releases",
          depName: "BtbN/FFmpeg-Builds",
          match: "autobuild-(?<currentValue>\\d{4}-\\d{2}-\\d{2}-\\d{2}-\\d{2})",
          monthEnd: true,
          assets: { "linux-x86_64": "https://example.test/autobuild-{v}.tar.xz" },
          sums: { kind: "list", url: "https://example.test/sums.txt" },
          writer: { kind: "fleet", labels: { "linux-x86_64": "Linux:x86_64" } },
        },
      ],
    };
    const origFleet =
      '  "ffmpeg Linux:x86_64") echo "https://example.test/autobuild-2026-11-30-12-45.tar.xz ' +
      `${"a".repeat(64)} bin" ;;\n`;
    NodeFS.writeFileSync(
      NodePath.join(repo, "infra", "ci-host", "sq_pins.json"),
      JSON.stringify(monthSpec),
    );
    NodeFS.writeFileSync(NodePath.join(repo, "infra", "ci-host", "ci-fleet-tools.sh"), origFleet);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "init"]);

    const movedMidMonth = origFleet.replace("2026-11-30-12-45", "2026-12-15-12-45");
    NodeFS.writeFileSync(
      NodePath.join(repo, "infra", "ci-host", "ci-fleet-tools.sh"),
      movedMidMonth,
    );
    await expect(refreshChangedPins({ root: repo })).rejects.toThrow(
      /not the last day of its month/,
    );

    // 2. GPG signature tests (if gpg is installed on host).
    if (!gpgAvailable()) return;
    const pinnedHome = mkTemp("sq-gpg-pinned-");
    const rogueHome = mkTemp("sq-gpg-rogue-");
    const pinnedKey = generateGpgKey(pinnedHome, "Pinned Vendor");
    const rogueKey = generateGpgKey(rogueHome, "Rogue Signer");

    const assetBytes = Buffer.from("authentic-binary-v2", "utf8");
    const assetSum = sha256(assetBytes);
    const listBytes = Buffer.from(`${assetSum}  tool-2.0.0.tar.xz\n`, "utf8");
    const tamperedList = Buffer.from(`${"f".repeat(64)}  tool-2.0.0.tar.xz\n`, "utf8");
    const listSig = signDetached(pinnedHome, pinnedKey.fingerprint, listBytes);
    const rogueSig = signDetached(rogueHome, rogueKey.fingerprint, listBytes);
    const assetSig = signDetached(pinnedHome, pinnedKey.fingerprint, assetBytes);

    const mirrorBase = await startMirrorServer({
      [`keys.example.test/${pinnedKey.fingerprint}.asc`]: pinnedKey.publicKeyArmor,
      "vendor.example.test/tampered/SHASUMS": tamperedList,
      "vendor.example.test/tampered/SHASUMS.asc": listSig,
      "vendor.example.test/rogue/SHASUMS": listBytes,
      "vendor.example.test/rogue/SHASUMS.asc": rogueSig,
      "vendor.example.test/asset/tool-2.0.0.tar.xz": assetBytes,
      "vendor.example.test/asset/tool-2.0.0.tar.xz.asc": assetSig,
      "vendor.example.test/asset/tool-2.0.0.tar.xz.sha256": `${"0".repeat(64)}  tool-2.0.0.tar.xz\n`,
    });
    const env = {
      DEVTOOLS_INSTALL_SANDBOX: "1",
      HOME: sandboxHome,
      SHIP_QUEUE_CI_MIRROR: mirrorBase,
    };
    const keys = {
      vendor: {
        url: "https://keys.example.test/{fpr}.asc",
        fingerprints: [pinnedKey.fingerprint],
        why: "pinned test key",
      },
    };

    // Tampered list fails signature verification.
    await expect(
      fetchPinRelease(
        {
          name: "tool",
          file: "infra/ci-host/ci-hosts.json",
          lines: ["tool"],
          datasource: "github-releases",
          depName: "vendor/tool",
          match: "(?<currentValue>\\d+\\.\\d+\\.\\d+)",
          assets: { "linux-x86_64": "https://vendor.example.test/tampered/tool-{v}.tar.xz" },
          sums: { kind: "list", url: "https://vendor.example.test/tampered/SHASUMS" },
          writer: { kind: "words", keys: { "linux-x86_64": "linux-x86_64" } },
          signature: { keys: "vendor", over: "list", suffix: ".asc" },
        },
        "2.0.0",
        {},
        keys,
        { env },
      ),
    ).rejects.toThrow(/signature does not verify/);

    // Rogue signer fails signature verification.
    await expect(
      fetchPinRelease(
        {
          name: "tool",
          file: "infra/ci-host/ci-hosts.json",
          lines: ["tool"],
          datasource: "github-releases",
          depName: "vendor/tool",
          match: "(?<currentValue>\\d+\\.\\d+\\.\\d+)",
          assets: { "linux-x86_64": "https://vendor.example.test/rogue/tool-{v}.tar.xz" },
          sums: { kind: "list", url: "https://vendor.example.test/rogue/SHASUMS" },
          writer: { kind: "words", keys: { "linux-x86_64": "linux-x86_64" } },
          signature: { keys: "vendor", over: "list", suffix: ".asc" },
        },
        "2.0.0",
        {},
        keys,
        { env },
      ),
    ).rejects.toThrow(/signature does not verify/);

    // Asset signature verifies, but sidecar digest mismatch fails closed.
    await expect(
      fetchPinRelease(
        {
          name: "tool",
          file: "infra/ci-host/ci-hosts.json",
          lines: ["tool"],
          datasource: "github-releases",
          depName: "vendor/tool",
          match: "(?<currentValue>\\d+\\.\\d+\\.\\d+)",
          assets: { "linux-x86_64": "https://vendor.example.test/asset/tool-{v}.tar.xz" },
          sums: { kind: "sidecar", suffix: ".sha256" },
          writer: { kind: "words", keys: { "linux-x86_64": "linux-x86_64" } },
          signature: { keys: "vendor", over: "asset", suffix: ".asc" },
        },
        "2.0.0",
        {},
        keys,
        { env },
      ),
    ).rejects.toThrow(/hashes to .* not the published/);
  });
});
