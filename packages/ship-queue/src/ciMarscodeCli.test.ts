// oxlint-disable effecttsgo/node-builtin-import -- Runs the real CI host CLI installer script against real MarsCode CLIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { homeEnvAt, homeVars } from "@t3tools/guard-protocol/testing/cli-home";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { provisionCiHost } from "./hostProvision.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";

const REPO = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../../..");
const INSTALLER = NodePath.join(REPO, "infra/ci-host/ci-marscode-cli.sh");
const MARKER = "# Installed by MarsCode; reinstalls replace this file.";

let tmp: string;
let home: string;
let payload: string;

beforeEach(() => {
  tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ci-marscode-cli-")));
  home = NodePath.join(tmp, "home");
  payload = NodePath.join(tmp, "payload");
  NodeFS.mkdirSync(NodePath.join(home, ".local", "bin"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(payload, "infra", "ci-host"), { recursive: true });
  // The payload as hosts sync unpacks it: the installer beside the CLIs' bundles.
  NodeFS.copyFileSync(INSTALLER, NodePath.join(payload, "infra", "ci-host", "ci-marscode-cli.sh"));
});

afterEach(() => {
  NodeFS.rmSync(tmp, { recursive: true, force: true });
});

/** The payload's bundle for NAME runs the real MarsCode CLI at ENTRY (node runs its TypeScript source). */
function bundle(name: string, entry: string): void {
  const file = NodePath.join(payload, "packages", name, "dist", "bin.mjs");
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const href = NodeURL.pathToFileURL(NodePath.join(REPO, entry)).href;
  NodeFS.writeFileSync(file, `import ${JSON.stringify(href)};\n`);
}

function installer(name: string) {
  return NodeChildProcess.spawnSync(
    "bash",
    [NodePath.join(payload, "infra", "ci-host", "ci-marscode-cli.sh"), name],
    {
      cwd: tmp,
      encoding: "utf8",
      env: homeEnvAt(home, {
        ...process.env,
        PATH: `${NodePath.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      }),
    },
  );
}

/** The original's install layout: the bin is a link into its own lib directory. */
function originalLink(name: string): { link: string; script: string } {
  const lib = NodePath.join(home, ".local", "lib", name);
  NodeFS.mkdirSync(lib, { recursive: true });
  const script = NodePath.join(lib, name);
  NodeFS.writeFileSync(script, "#!/bin/sh\necho original\n", { mode: 0o755 });
  const link = NodePath.join(home, ".local", "bin", name);
  NodeFS.symlinkSync(script, link);
  return { link, script };
}

const binOf = (name: string) => NodePath.join(home, ".local", "bin", name);
const runBin = (name: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(binOf(name), [...args], {
    cwd: tmp,
    encoding: "utf8",
    env: homeEnvAt(home),
  });

describe("ci-marscode-cli.sh flag-parity guard", () => {
  it("replaces another install's runlog link with a runlog that passes --ci-suite parity", () => {
    const { link, script } = originalLink("runlog");
    bundle("runlog", "packages/runlog/src/bin.ts");
    const r = installer("runlog");
    expect(r.status, r.stderr).toBe(0);
    expect(NodeFS.lstatSync(link).isSymbolicLink()).toBe(false);
    expect(NodeFS.readFileSync(link, "utf8")).toContain(`${MARKER}\n`);
    expect(NodeFS.readFileSync(script, "utf8")).toBe("#!/bin/sh\necho original\n");
    const suite = runBin("runlog", ["--ci-suite", "host", "--", "true"]);
    expect(suite.status).toBe(0);
    expect(suite.stdout).toMatch(
      /^ci-suite: begin host pid=\d+ by=runlog\nci-suite: end host pass/,
    );
  });

  it("skips a runlog without --ci-suite over another install's with one warning line, exit 0", () => {
    const { link, script } = originalLink("runlog");
    // A real MarsCode CLI with no --ci-suite where runlog's bundle belongs, as a stale build would be.
    bundle("runlog", "packages/fleet/src/bin.ts");
    const r = installer("runlog");
    expect(r.status).toBe(0);
    expect(r.stdout.split("\n").filter(Boolean)).toHaveLength(1);
    expect(r.stdout).toContain(
      `ci-marscode-cli.sh: warning: skipped runlog: kept ${link} (a link to ${script}, not installed by MarsCode) because`,
    );
    expect(r.stdout).toMatch(/it exited [1-9]/);
    expect(r.stdout).toContain("runlog --ci-suite x -- true");
    expect(r.stdout).toContain("; remove it to let MarsCode install its runlog.\n");
    expect(NodeFS.readlinkSync(link)).toBe(script);
    expect(runBin("runlog", []).stdout).toBe("original\n");
    const lib = NodePath.join(home, ".local", "lib", "marscode-tools");
    expect(NodeFS.existsSync(NodePath.join(lib, "runlog"))).toBe(false);
    expect(NodeFS.readdirSync(NodePath.join(lib, ".releases"))).toEqual([]);
  });

  it("always replaces another install's playbook link and dangling link, while keeping a directory or symlink to a directory", () => {
    const { link, script } = originalLink("playbook");
    bundle("playbook", "packages/playbook/src/bin.ts");
    let r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("warning: skipped");
    expect(NodeFS.lstatSync(link).isSymbolicLink()).toBe(false);
    expect(NodeFS.readFileSync(link, "utf8")).toContain(`${MARKER}\n`);
    expect(NodeFS.readFileSync(script, "utf8")).toBe("#!/bin/sh\necho original\n");
    expect(runBin("playbook", ["version"]).status).toBe(0);

    // Dangling symlink at ~/.local/bin/playbook is also replaced cleanly.
    NodeFS.rmSync(link);
    NodeFS.symlinkSync(NodePath.join(tmp, "missing-playbook"), link);
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(NodeFS.lstatSync(link).isSymbolicLink()).toBe(false);
    expect(NodeFS.readFileSync(link, "utf8")).toContain(`${MARKER}\n`);

    // A real directory or a symlink to a directory is safely refused without moving files inside it.
    const realDir = NodePath.join(tmp, "playbook-dir");
    NodeFS.mkdirSync(realDir);
    NodeFS.rmSync(link);
    NodeFS.symlinkSync(realDir, link);
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      `ci-marscode-cli.sh: warning: skipped playbook: kept ${link} (not a regular file`,
    );
    expect(NodeFS.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(NodeFS.readdirSync(realDir)).toEqual([]);

    NodeFS.rmSync(link);
    NodeFS.mkdirSync(link);
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      `ci-marscode-cli.sh: warning: skipped playbook: kept ${link} (not a regular file`,
    );
    expect(NodeFS.lstatSync(link).isDirectory()).toBe(true);
    expect(NodeFS.readdirSync(link)).toEqual([]);
  });

  it("skips over a plain file another install wrote", () => {
    const own = binOf("runlog");
    NodeFS.writeFileSync(own, "#!/bin/sh\necho mine\n", { mode: 0o755 });
    bundle("runlog", "packages/fleet/src/bin.ts");
    const r = installer("runlog");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("(a file another install wrote, not installed by MarsCode)");
    expect(NodeFS.readFileSync(own, "utf8")).toBe("#!/bin/sh\necho mine\n");
  });

  it("reinstalls over MarsCode's own wrappers, older ones without the marker too, with no parity check", () => {
    const bundlePath = NodePath.join(
      home,
      ".local",
      "lib",
      "marscode-tools",
      "playbook",
      "dist",
      "bin.mjs",
    );
    NodeFS.writeFileSync(binOf("playbook"), `#!/usr/bin/env bash\nexec node ${bundlePath} "$@"\n`, {
      mode: 0o755,
    });
    bundle("playbook", "packages/playbook/src/bin.ts");
    let r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(NodeFS.readFileSync(binOf("playbook"), "utf8")).toContain(MARKER);
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(runBin("playbook", ["version"]).status).toBe(0);
  });

  it("takes a pre-marker wrapper written with printf %q as MarsCode's own", () => {
    // A home whose path printf %q escapes, as the old installer wrote it into the wrapper.
    home = NodePath.join(tmp, "home with space");
    NodeFS.mkdirSync(NodePath.join(home, ".local", "bin"), { recursive: true });
    const bundlePath = NodePath.join(
      home,
      ".local",
      "lib",
      "marscode-tools",
      "playbook",
      "dist",
      "bin.mjs",
    );
    const quoted = NodeChildProcess.execFileSync(
      "bash",
      ["-c", 'printf %q "$1"', "_", bundlePath],
      {
        encoding: "utf8",
      },
    );
    expect(quoted).toContain("\\ ");
    NodeFS.writeFileSync(binOf("playbook"), `#!/usr/bin/env bash\nexec node ${quoted} "$@"\n`, {
      mode: 0o755,
    });
    bundle("playbook", "packages/playbook/src/bin.ts");
    const r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("warning: skipped");
    expect(NodeFS.readFileSync(binOf("playbook"), "utf8")).toContain(MARKER);
  });

  it("installs where nothing is installed yet", () => {
    bundle("runlog", "packages/runlog/src/bin.ts");
    expect(installer("runlog").status).toBe(0);
    expect(runBin("runlog", ["--ci-suite", "x", "--", "false"]).status).toBe(1);
  });
});

/** The payload's design scan: a built bundle's shape, one ES module that prints the scan's JSON. */
function designScan(): string {
  const text = "process.stdout.write(JSON.stringify({ findings: [], files: 0 }));\n";
  const file = NodePath.join(payload, "packages", "playbook", "dist", "pb_design_scan.mjs");
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
  return text;
}

describe("ci-marscode-cli.sh design scan", () => {
  const scanAt = () => NodePath.join(home, ".local", "lib", "playbook", "pb_design_scan.mjs");
  const scanMarker = `// ${MARKER.slice(2)}`;

  it("installs the playbook's design scan where repos run it, marked as MarsCode's, and it runs", () => {
    bundle("playbook", "packages/playbook/src/bin.ts");
    const text = designScan();
    const r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`ci-marscode-cli.sh: installed ${scanAt()}`);
    expect(NodeFS.readFileSync(scanAt(), "utf8")).toBe(`${scanMarker}\n${text}`);
    const run = NodeChildProcess.spawnSync(process.execPath, [scanAt()], { encoding: "utf8" });
    expect(JSON.parse(run.stdout)).toEqual({ findings: [], files: 0 });
  });

  it("replaces another install's design scan file or dangling link, while keeping a directory or symlink to a directory", () => {
    originalLink("playbook");
    bundle("playbook", "packages/playbook/src/bin.ts");
    const text = designScan();
    NodeFS.mkdirSync(NodePath.dirname(scanAt()), { recursive: true });
    NodeFS.writeFileSync(scanAt(), "// another install's scan\n");
    let r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("warning: skipped");
    expect(NodeFS.readFileSync(scanAt(), "utf8")).toBe(`${scanMarker}\n${text}`);

    // Dangling symlink at pb_design_scan.mjs is replaced cleanly.
    NodeFS.rmSync(scanAt());
    NodeFS.symlinkSync(NodePath.join(tmp, "missing-scan.mjs"), scanAt());
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(NodeFS.lstatSync(scanAt()).isSymbolicLink()).toBe(false);
    expect(NodeFS.readFileSync(scanAt(), "utf8")).toBe(`${scanMarker}\n${text}`);

    // Symlink to a directory is safely refused without dropping temp files inside it.
    const scanTargetDir = NodePath.join(tmp, "scan-target-dir");
    NodeFS.mkdirSync(scanTargetDir);
    NodeFS.rmSync(scanAt());
    NodeFS.symlinkSync(scanTargetDir, scanAt());
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      `ci-marscode-cli.sh: warning: skipped pb_design_scan.mjs: kept ${scanAt()} (not a regular file, not installed by MarsCode)`,
    );
    expect(NodeFS.lstatSync(scanAt()).isSymbolicLink()).toBe(true);
    expect(NodeFS.readdirSync(scanTargetDir)).toEqual([]);

    // Real directory is safely refused.
    NodeFS.rmSync(scanAt());
    NodeFS.mkdirSync(scanAt());
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      `ci-marscode-cli.sh: warning: skipped pb_design_scan.mjs: kept ${scanAt()} (not a regular file, not installed by MarsCode)`,
    );
    expect(NodeFS.lstatSync(scanAt()).isDirectory()).toBe(true);
    expect(NodeFS.readdirSync(scanAt())).toEqual([]);
  });

  it("installs marscode_rsi atomically for playbook, imports in python3, and keeps unmanaged dirs", () => {
    bundle("playbook", "packages/playbook/src/bin.ts");
    const srcPkg = NodePath.join(payload, "packages", "rsi-core", "marscode_rsi");
    NodeFS.mkdirSync(srcPkg, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(srcPkg, "__init__.py"), 'VERSION = "0.1.0"\n');
    NodeFS.writeFileSync(NodePath.join(srcPkg, "stats.py"), "MARKER = 42\n");
    const rsiLib = NodePath.join(home, ".local", "lib", "marscode-rsi");
    const rsiTarget = NodePath.join(rsiLib, "marscode_rsi");

    let r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`ci-marscode-cli.sh: installed ${rsiTarget}`);
    expect(NodeFS.lstatSync(rsiTarget).isSymbolicLink()).toBe(true);
    const py = NodeChildProcess.spawnSync(
      "python3",
      ["-c", "import marscode_rsi.stats as s; print(s.MARKER)"],
      { encoding: "utf8", env: { ...process.env, PYTHONPATH: rsiLib } },
    );
    expect(py.status, py.stderr).toBe(0);
    expect(py.stdout.trim()).toBe("42");

    // Reinstall replaces the symlink cleanly.
    NodeFS.writeFileSync(NodePath.join(srcPkg, "stats.py"), "MARKER = 99\n");
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    const py2 = NodeChildProcess.spawnSync(
      "python3",
      ["-c", "import marscode_rsi.stats as s; print(s.MARKER)"],
      { encoding: "utf8", env: { ...process.env, PYTHONPATH: rsiLib } },
    );
    expect(py2.status, py2.stderr).toBe(0);
    expect(py2.stdout.trim()).toBe("99");

    // An unmanaged real directory is left untouched with a warning.
    NodeFS.rmSync(rsiTarget);
    NodeFS.mkdirSync(rsiTarget, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(rsiTarget, "keep.txt"), "mine\n");
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("ci-marscode-cli.sh: warning: skipped marscode_rsi: kept");
    expect(NodeFS.readFileSync(NodePath.join(rsiTarget, "keep.txt"), "utf8")).toBe("mine\n");

    // An unmanaged symlink pointing outside .releases is also left untouched.
    const devCheckout = NodePath.join(tmp, "dev-marscode-rsi");
    NodeFS.mkdirSync(devCheckout, { recursive: true });
    NodeFS.rmSync(rsiTarget, { recursive: true, force: true });
    NodeFS.symlinkSync(devCheckout, rsiTarget);
    r = installer("playbook");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("ci-marscode-cli.sh: warning: skipped marscode_rsi: kept");
    expect(NodeFS.readlinkSync(rsiTarget)).toBe(devCheckout);
  });
});

describe("hosts provision with a CLI the installer keeps", () => {
  it("skips the refused CLI, installs the others and succeeds", async () => {
    // The payload where provision points CI_HOST_PAYLOAD on a host.
    const hostPayload = NodePath.join(home, ".local", "share", "ship-queue-ci", "marscode-ci-host");
    NodeFS.mkdirSync(NodePath.dirname(hostPayload), { recursive: true });
    NodeFS.renameSync(payload, hostPayload);
    payload = hostPayload;
    bundle("runlog", "packages/fleet/src/bin.ts");
    bundle("playbook", "packages/playbook/src/bin.ts");
    const runlogLink = originalLink("runlog");
    const playbookLink = originalLink("playbook");
    const install = (name: string) =>
      `bash "$CI_HOST_PAYLOAD/infra/ci-host/ci-marscode-cli.sh" ${name}`;
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: "local", ssh: null, role: "ci", data_root: NodePath.join(tmp, "data") }],
        toolchain: {
          runlog: {
            version: "*",
            probe: "command -v runlog",
            install: install("runlog"),
            refresh: true,
          },
          playbook: {
            version: "*",
            probe: "command -v playbook",
            install: install("playbook"),
            refresh: true,
          },
        },
      }),
    );
    const seenHomes = new Set<string>();
    const progress: string[] = [];
    const res = await provisionCiHost({
      queueRoot: NodePath.join(tmp, "queue"),
      hostName: "local",
      manifestPath,
      onProgress: (line) => progress.push(line),
      deps: {
        homeDir: home,
        // The local host's commands run with this test's home, never the real one.
        runLocal: (input) => {
          const env = { ...input.env, ...homeVars(home) };
          seenHomes.add(env.HOME ?? "");
          return nodeProcessRunner({ ...input, env });
        },
      },
    });
    expect([...seenHomes]).toEqual([home]);
    expect(res.ok, res.message).toBe(true);
    expect(res.installedTools).toEqual(["playbook"]);
    expect(res.skippedTools).toEqual(["runlog"]);
    const skippedLine = progress.find((l) => l.includes("tool=runlog"));
    expect(skippedLine).toMatch(
      /^PROVISION host=local tool=runlog result=skipped: ci-marscode-cli\.sh: warning: skipped runlog: kept .* because it exited /,
    );
    expect(NodeFS.readlinkSync(runlogLink.link)).toBe(runlogLink.script);
    expect(NodeFS.lstatSync(playbookLink.link).isSymbolicLink()).toBe(false);
    expect(runBin("playbook", ["version"]).status).toBe(0);
  });

  it("ci-jvm.sh links pinned JDK and ktlint binaries into ~/.local/bin and repoints stale symlinks", () => {
    const dataRoot = NodePath.join(tmp, "data");
    const release = "17.0.21+9";
    const sum = "0".repeat(64);
    const jdkDir = NodePath.join(dataRoot, "ship-queue-ci", `jdk-${release}`);
    NodeFS.mkdirSync(jdkDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(jdkDir, ".ship-queue-sha256"), `${sum}\n`);
    for (const jdkBinDir of [
      NodePath.join(jdkDir, "bin"),
      NodePath.join(jdkDir, "Contents", "Home", "bin"),
    ]) {
      NodeFS.mkdirSync(jdkBinDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(jdkBinDir, "java"),
        "#!/bin/sh\necho 'openjdk version \"17.0.21\" 2026-10-20' >&2\n",
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(jdkBinDir, "javac"), "#!/bin/sh\necho 'javac 17.0.21'\n", {
        mode: 0o755,
      });
      NodeFS.writeFileSync(
        NodePath.join(jdkBinDir, "keytool"),
        "#!/bin/sh\necho 'keytool 17.0.21'\n",
        { mode: 0o755 },
      );
    }

    const oldJavaDir = NodePath.join(home, ".local", "share", "old-jdk", "jdk-17", "bin");
    NodeFS.mkdirSync(oldJavaDir, { recursive: true });
    const oldJava = NodePath.join(oldJavaDir, "java");
    NodeFS.writeFileSync(
      oldJava,
      "#!/bin/sh\necho 'openjdk version \"17.0.19\" 2026-04-21' >&2\n",
      {
        mode: 0o755,
      },
    );
    const localBin = NodePath.join(home, ".local", "bin");
    NodeFS.mkdirSync(localBin, { recursive: true });
    const shadowLink = NodePath.join(localBin, "java");
    NodeFS.symlinkSync(oldJava, shadowLink);

    const scriptPath = NodePath.join(REPO, "infra", "ci-host", "ci-jvm.sh");
    const res = NodeChildProcess.spawnSync(
      "bash",
      [scriptPath, "jdk", release, `linux-x64=${sum}`, `linux-arm64=${sum}`, `darwin-arm64=${sum}`],
      {
        env: { ...homeEnvAt(home), SHIP_QUEUE_DATA_ROOT: dataRoot },
        encoding: "utf8",
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const ciJdkBin = NodePath.join(home, ".local", "share", "ship-queue-ci", "jdk", "bin");
    const ciBin = NodePath.join(home, ".local", "share", "ship-queue-ci", "bin");
    for (const tool of ["java", "javac", "keytool"]) {
      expect(NodeFS.readlinkSync(NodePath.join(ciBin, tool))).toBe(NodePath.join(ciJdkBin, tool));
      expect(NodeFS.readlinkSync(NodePath.join(localBin, tool))).toBe(
        NodePath.join(ciJdkBin, tool),
      );
    }
    const javaVersion = NodeChildProcess.spawnSync(shadowLink, ["-version"], { encoding: "utf8" });
    expect(javaVersion.status).toBe(0);
    expect(javaVersion.stderr).toContain('version "17.0.21"');

    const ktlintVer = "1.8.0";
    const ktlintDir = NodePath.join(dataRoot, "ship-queue-ci", `ktlint-${ktlintVer}`);
    NodeFS.mkdirSync(ktlintDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(ktlintDir, ".ship-queue-sha256"), `${sum}\n`);
    NodeFS.writeFileSync(
      NodePath.join(ktlintDir, "ktlint"),
      `#!/bin/sh\necho 'ktlint version ${ktlintVer}'\n`,
      { mode: 0o755 },
    );
    const staleKtlint = NodePath.join(localBin, "ktlint");
    NodeFS.symlinkSync(oldJava, staleKtlint);
    const ktlintRes = NodeChildProcess.spawnSync(
      "bash",
      [scriptPath, "ktlint", ktlintVer, `jar=${sum}`],
      {
        env: { ...homeEnvAt(home), SHIP_QUEUE_DATA_ROOT: dataRoot },
        encoding: "utf8",
      },
    );
    expect(ktlintRes.status, ktlintRes.stderr).toBe(0);
    expect(NodeFS.readlinkSync(staleKtlint)).toBe(NodePath.join(ciBin, "ktlint"));

    // Preserve a user-owned non-symlink wrapper instead of overwriting it.
    NodeFS.rmSync(shadowLink);
    NodeFS.writeFileSync(shadowLink, "#!/bin/sh\necho custom-wrapper\n", { mode: 0o755 });
    const keepRes = NodeChildProcess.spawnSync(
      "bash",
      [scriptPath, "jdk", release, `linux-x64=${sum}`, `linux-arm64=${sum}`, `darwin-arm64=${sum}`],
      {
        env: { ...homeEnvAt(home), SHIP_QUEUE_DATA_ROOT: dataRoot },
        encoding: "utf8",
      },
    );
    expect(keepRes.status, keepRes.stderr).toBe(0);
    expect(keepRes.stderr).toContain("kept non-symlink");
    expect(NodeFS.lstatSync(shadowLink).isSymbolicLink()).toBe(false);
  });
});
