// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Real bash execution tests for strict POSIX PATH confinement, catalog bins/poppler/tesseract, and root drift approvals.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadCiHostsManifest, validateCiHostsManifest, type CiHostsManifest } from "./ciHosts.ts";
import { trackedToolCatalog } from "./ciHostsCatalog.ts";
import {
  buildRemotePathConfinementScript,
  materializeConfinedBinDir,
  resolveConfinedCiToolPlan,
  trackedCatalogToolchain,
} from "./ciPathConfinement.ts";
import { runCiSteps } from "./ciSteps.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { buildHostProbeScript, parseProbeOutput, type HostExecDeps } from "./hostProbe.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { loadPassRepo } from "./passRepo.ts";
import type { PassContext } from "./passTypes.ts";
import { buildRemoteStepScript, runLocalStep } from "./stepRunner.ts";
import { fixtureCleanups, makeFixture } from "./testing/shipStepsFixture.ts";
import { resolveSystemPostgresBinDir } from "./toolchainEnv.ts";
import {
  reconcileToolDrift,
  releaseInFlightHost,
  tryClaimInFlightHost,
} from "./toolDriftReconcile.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  while (fixtureCleanups.length > 0) fixtureCleanups.pop()?.();
  for (const dir of tmpDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmp(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function writeExec(dir: string, name: string, body: string): string {
  NodeFS.mkdirSync(dir, { recursive: true });
  const filePath = NodePath.join(dir, name);
  NodeFS.writeFileSync(filePath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return filePath;
}

describe("ci-hosts catalog bins, pdftoppm, and tesseract", () => {
  it("validates the committed catalog with pdftoppm, tesseract, and bins entries", () => {
    const raw = trackedToolCatalog() as Record<string, unknown>;
    const validated = validateCiHostsManifest({
      ...raw,
      hosts: [{ name: "hub", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" }],
    });
    expect(validated.ok).toBe(true);
    expect(validated.errors).toEqual([]);
    const tc = validated.manifest!.toolchain;
    expect(tc.pdftoppm?.root?.linux).toBe("/usr/bin/apt-get install -y poppler-utils");
    expect(tc.pdftoppm?.bins).toContain("pdftoppm");
    expect(tc.pdftoppm?.bins).toContain("pdfinfo");
    expect(tc.tesseract?.root?.linux).toBe("/usr/bin/apt-get install -y tesseract-ocr");
    expect(tc.tesseract?.bins).toEqual(["tesseract"]);
    expect(tc.postgres?.root?.linux).toBe(
      "/usr/bin/apt-get install -y postgresql-18 postgresql-18-pgvector",
    );
    expect(tc.postgres?.bins).toEqual([
      "psql",
      "pg_dump",
      "pg_restore",
      "pg_isready",
      "initdb",
      "pg_ctl",
      "postgres",
    ]);
    expect(tc.redis?.root?.linux).toBe("/usr/bin/apt-get install -y redis-server");
    expect(tc.redis?.bins).toEqual(["redis-server", "redis-cli"]);
    expect(tc.nginx?.root?.linux).toBe("/usr/bin/apt-get install -y nginx");
    expect(tc.nginx?.bins).toEqual(["nginx"]);
    expect(tc.versitygw?.install).toContain("versitygw_v");
    expect(tc.versitygw?.bins).toEqual(["versitygw"]);
    expect(tc.linux?.bins).toEqual([]);
  });

  it("executes native postgres server/client bins when declared in both local and remote confinement and blocks undeclared", async () => {
    const tc = trackedCatalogToolchain();
    const emptyPlan = resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: [] });
    for (const bin of [
      "psql",
      "pg_dump",
      "pg_restore",
      "pg_isready",
      "initdb",
      "pg_ctl",
      "postgres",
    ]) {
      expect(emptyPlan.blockedBins[bin]).toBe("postgres");
    }
    expect(emptyPlan.blockedBins["redis-server"]).toBe("redis");
    expect(emptyPlan.blockedBins.nginx).toBe("nginx");
    expect(emptyPlan.blockedBins.versitygw).toBe("versitygw");

    const root = makeTmp("sq-pg-confine-");
    const pgLib = NodePath.join(root, "lib", "postgresql");
    const pgShare = NodePath.join(root, "share", "postgresql");
    const pg16Bin = NodePath.join(pgLib, "16", "bin");
    const pg18Bin = NodePath.join(pgLib, "18", "bin");
    const pg19Bin = NodePath.join(pgLib, "19", "bin");
    const fakeUsrBin = NodePath.join(root, "fake-usr-bin");
    const stepTree = NodePath.join(root, "step-tree");
    const wt = NodePath.join(root, "wt");
    const queueRoot = NodePath.join(root, "queue");
    NodeFS.mkdirSync(NodePath.join(pgShare, "18", "extension"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(pgShare, "18", "extension", "vector.control"),
      "# pgvector\n",
    );
    NodeFS.mkdirSync(stepTree, { recursive: true });
    NodeFS.mkdirSync(queueRoot, { recursive: true });

    const pgBins = ["psql", "pg_dump", "pg_restore", "pg_isready", "initdb", "pg_ctl", "postgres"];
    for (const bin of pgBins) {
      writeExec(pg16Bin, bin, `echo "pg16-${bin}"`);
      writeExec(pg18Bin, bin, `echo "pg18-${bin}"`);
      writeExec(pg19Bin, bin, `echo "pg19-${bin}"`);
    }
    // Simulate Ubuntu pg_wrapper in /usr/bin (only client commands exist there).
    writeExec(fakeUsrBin, "psql", 'echo "wrapper-psql"');
    writeExec(fakeUsrBin, "redis-server", 'echo "redis-ok"');
    writeExec(fakeUsrBin, "nginx", 'echo "nginx-ok"');
    writeExec(fakeUsrBin, "versitygw", 'echo "versitygw-ok"');

    // Selection prefers highest version that has vector.control (18 over vector-less 19 and 16).
    expect(resolveSystemPostgresBinDir({ libDir: pgLib, shareDir: pgShare })).toBe(pg18Bin);

    // Initialize a real git repo for remote script execution (`git rev-parse --absolute-git-dir`).
    const gitSync = (cwd: string, args: string[]) => {
      const res = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    };
    NodeFS.mkdirSync(wt, { recursive: true });
    gitSync(wt, ["init", "-b", "main"]);
    gitSync(wt, ["config", "user.email", "ci@example.test"]);
    gitSync(wt, ["config", "user.name", "CI"]);
    NodeFS.writeFileSync(NodePath.join(wt, "README"), "ok\n");
    gitSync(wt, ["add", "."]);
    gitSync(wt, ["commit", "-m", "init"]);

    const scriptBody = [
      "#!/usr/bin/env bash",
      "set -u",
      'case "$1" in',
      '  run) for b in postgres initdb pg_ctl psql pg_dump pg_restore pg_isready redis-server nginx versitygw; do out=$($b 2>&1) || exit $?; printf "%s\\n" "$out"; done ;;',
      '  blocked) for b in postgres initdb pg_ctl psql; do ($b >/dev/null 2>&1); rc=$?; echo "$b=$rc"; [ "$rc" -eq 127 ] || exit 1; done ;;',
      "esac",
      "",
    ].join("\n");
    NodeFS.writeFileSync(NodePath.join(stepTree, "check.sh"), scriptBody, { mode: 0o755 });
    const gitDir = NodeChildProcess.spawnSync(
      "git",
      ["-C", wt, "rev-parse", "--absolute-git-dir"],
      {
        encoding: "utf8",
      },
    ).stdout.trim();
    const remoteBaseTree = NodePath.join(gitDir, "ship-queue-base");
    NodeFS.mkdirSync(remoteBaseTree, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(remoteBaseTree, "check.sh"), scriptBody, { mode: 0o755 });

    const baseCtx = {
      jobId: "job-pg-confine",
      repo: "demo",
      primary: wt,
      worktree: wt,
      branch: "feat/test",
      baseRef: "origin/main",
      baseSha: "1".repeat(40),
      queueRoot,
      stepTree,
      dataRoot: root,
      toolchain: tc,
    };
    const searchPath = `${fakeUsrBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;
    const declaredTools = ["postgres", "redis", "nginx", "versitygw"];

    // 1. Local execution: declared runs all 7 PG18 binaries + redis + nginx + versitygw; undeclared exits 127.
    const localOk = await runLocalStep({
      mode: "ci",
      ctx: { ...baseCtx, confinedPathTools: declaredTools },
      cmdline: "check.sh run",
      baseEnv: { PATH: searchPath, HOME: root },
      homeDir: root,
      postgresLibDir: pgLib,
      postgresShareDir: pgShare,
      run: nodeProcessRunner,
    });
    expect(localOk.exitCode, localOk.stderr).toBe(0);
    for (const bin of pgBins) {
      expect(localOk.stdout).toContain(`pg18-${bin}`);
    }
    expect(localOk.stdout).toContain("redis-ok");
    expect(localOk.stdout).toContain("nginx-ok");
    expect(localOk.stdout).toContain("versitygw-ok");

    const localBlocked = await runLocalStep({
      mode: "ci",
      ctx: { ...baseCtx, confinedPathTools: [] },
      cmdline: "check.sh blocked",
      baseEnv: { PATH: searchPath, HOME: root },
      homeDir: root,
      postgresLibDir: pgLib,
      postgresShareDir: pgShare,
      run: nodeProcessRunner,
    });
    expect(localBlocked.exitCode, localBlocked.stderr).toBe(0);
    expect(localBlocked.stdout).toContain("postgres=127");
    expect(localBlocked.stdout).toContain("initdb=127");
    expect(localBlocked.stdout).toContain("pg_ctl=127");
    expect(localBlocked.stdout).toContain("psql=127");

    // 2. Remote script execution: identical parity through buildRemoteStepScript!
    const remoteScriptOk = buildRemoteStepScript({
      remoteWorktree: wt,
      remoteDataRootDeclared: root,
      ctx: { ...baseCtx, confinedPathTools: declaredTools },
      cmdline: "check.sh run",
      postgresLibDir: pgLib,
      postgresShareDir: pgShare,
    });
    const remoteOk = NodeChildProcess.spawnSync("bash", ["-c", remoteScriptOk], {
      cwd: wt,
      encoding: "utf8",
      env: { HOME: root, PATH: searchPath },
      input: "",
    });
    expect(remoteOk.status, remoteOk.stderr).toBe(0);
    for (const bin of pgBins) {
      expect(remoteOk.stdout).toContain(`pg18-${bin}`);
    }
    expect(remoteOk.stdout).toContain("redis-ok");
    expect(remoteOk.stdout).toContain("nginx-ok");
    expect(remoteOk.stdout).toContain("versitygw-ok");

    const remoteScriptBlocked = buildRemoteStepScript({
      remoteWorktree: wt,
      remoteDataRootDeclared: root,
      ctx: { ...baseCtx, confinedPathTools: [] },
      cmdline: "check.sh blocked",
      postgresLibDir: pgLib,
      postgresShareDir: pgShare,
    });
    const remoteBlocked = NodeChildProcess.spawnSync("bash", ["-c", remoteScriptBlocked], {
      cwd: wt,
      encoding: "utf8",
      env: { HOME: root, PATH: searchPath },
      input: "",
    });
    expect(remoteBlocked.status, remoteBlocked.stderr).toBe(0);
    expect(remoteBlocked.stdout).toContain("postgres=127");
    expect(remoteBlocked.stdout).toContain("initdb=127");
    expect(remoteBlocked.stdout).toContain("pg_ctl=127");
    expect(remoteBlocked.stdout).toContain("psql=127");
  });

  it("checks runtime OpenSSL 3.5+ before build-time OpenSSL in nginx probe", () => {
    const tc = trackedCatalogToolchain();
    const probeNginx = (configureArgs: string, verLine: string) => {
      const root = makeTmp("sq-nginx-probe-");
      const binDir = NodePath.join(root, "bin");
      NodeFS.mkdirSync(binDir, { recursive: true });
      for (const util of [
        "bash",
        "cat",
        "grep",
        "head",
        "mktemp",
        "rm",
        "sed",
        "timeout",
        "tr",
        "uname",
      ]) {
        for (const dir of ["/usr/bin", "/bin"]) {
          const cand = NodePath.join(dir, util);
          if (NodeFS.existsSync(cand)) {
            NodeFS.symlinkSync(cand, NodePath.join(binDir, util));
            break;
          }
        }
      }
      writeExec(
        binDir,
        "nginx",
        `if [ "\${1:-}" = "-V" ]; then echo ${JSON.stringify(configureArgs)} >&2; else echo ${JSON.stringify(verLine)} >&2; fi`,
      );
      const miniManifest: CiHostsManifest = {
        schema: 1,
        hosts: [{ name: "hub", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" }],
        toolchain: { nginx: tc.nginx! },
      };
      const res = NodeChildProcess.spawnSync("bash", ["-c", buildHostProbeScript(miniManifest)], {
        cwd: root,
        encoding: "utf8",
        env: { HOME: root, PATH: binDir },
      });
      expect(res.status).toBe(0);
      return parseProbeOutput(res.stdout).nginx;
    };

    expect(probeNginx("built with OpenSSL 3.5.5 27 Jan 2026", "nginx version: nginx/1.28.3")).toBe(
      "1.28.3",
    );
    expect(
      probeNginx(
        "built with OpenSSL 3.5.5 27 Jan 2026 (running with OpenSSL 3.4.0 22 Oct 2024)",
        "nginx version: nginx/1.28.3",
      ),
    ).toBe("missing");
    expect(
      probeNginx(
        "built with OpenSSL 3.0.13 30 Jan 2024 (running with OpenSSL 3.5.5 27 Jan 2026)",
        "nginx version: nginx/1.28.3",
      ),
    ).toBe("1.28.3");
    expect(probeNginx("built with OpenSSL 3.0.13 30 Jan 2024", "nginx version: nginx/1.28.3")).toBe(
      "missing",
    );
  });

  it("reports missing (never 1) when pdftoppm and tesseract are absent on PATH", () => {
    const root = makeTmp("sq-probe-missing-");
    const minBin = NodePath.join(root, "min-bin");
    NodeFS.mkdirSync(minBin, { recursive: true });
    for (const util of ["bash", "cat", "grep", "head", "mktemp", "rm", "timeout", "tr", "uname"]) {
      for (const dir of ["/usr/bin", "/bin"]) {
        const cand = NodePath.join(dir, util);
        if (NodeFS.existsSync(cand)) {
          NodeFS.symlinkSync(cand, NodePath.join(minBin, util));
          break;
        }
      }
    }
    const tc = trackedCatalogToolchain();
    const miniManifest: CiHostsManifest = {
      schema: 1,
      hosts: [{ name: "hub", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" }],
      toolchain: {
        pdftoppm: tc.pdftoppm!,
        tesseract: tc.tesseract!,
      },
    };
    const res = NodeChildProcess.spawnSync("bash", ["-c", buildHostProbeScript(miniManifest)], {
      cwd: root,
      encoding: "utf8",
      env: { HOME: root, PATH: minBin },
    });
    expect(res.status).toBe(0);
    const parsed = parseProbeOutput(res.stdout);
    expect(parsed.pdftoppm).toBe("missing");
    expect(parsed.tesseract).toBe("missing");
  });

  it("rejects unsafe or duplicate bins entries in ci-hosts.json", () => {
    const base = {
      schema: 1,
      hosts: [{ name: "hub", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" }],
      toolchain: {
        git: {
          version: ">=2.40",
          probe: "git --version",
          install: null,
          base: true,
          bins: ["git", "../evil"],
        },
      },
    };
    expect(validateCiHostsManifest(base).ok).toBe(false);
    const dup = {
      ...base,
      toolchain: {
        git: { ...base.toolchain.git, bins: ["git", "git"] },
      },
    };
    expect(validateCiHostsManifest(dup).ok).toBe(false);
  });
});

describe("strict POSIX PATH confinement", () => {
  it("blocks undeclared catalog tools and uncataloged binaries, preserves host-guards shims, and allows declared tools", async () => {
    const root = makeTmp("sq-confine-");
    const guardBin = NodePath.join(root, "guard-bin");
    const rawBin = NodePath.join(root, "raw-bin");
    const wt = NodePath.join(root, "wt");
    const stepTree = NodePath.join(root, "steps");
    const queueRoot = NodePath.join(root, "queue");
    NodeFS.mkdirSync(wt, { recursive: true });
    NodeFS.mkdirSync(stepTree, { recursive: true });
    NodeFS.mkdirSync(queueRoot, { recursive: true });

    const guardNode = writeExec(guardBin, "node", 'echo "from-guard-shim"');
    writeExec(rawBin, "node", 'echo "from-raw-bin"');
    writeExec(rawBin, "pdftoppm", 'echo "pdftoppm-ok"');
    writeExec(rawBin, "tesseract", 'echo "tesseract-ok"');
    writeExec(rawBin, "rogue-system-tool", 'echo "should-not-run"');

    const stepScript = NodePath.join(stepTree, "check.sh");
    NodeFS.writeFileSync(
      stepScript,
      [
        "#!/usr/bin/env bash",
        "set -u",
        'case "$1" in',
        "  posix) printf 'posix-ok:%s\\n' \"$(echo hi | sed 's/hi/ok/')\" ;;",
        "  node) node ;;",
        "  pdftoppm) pdftoppm ;;",
        "  tesseract) tesseract ;;",
        "  rogue) rogue-system-tool ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    const searchPath = `${guardBin}:${rawBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;
    const baseCtx = {
      jobId: "job-confine-1",
      repo: "demo",
      primary: wt,
      worktree: wt,
      branch: "feat/test",
      baseRef: "origin/main",
      baseSha: "1111111111111111111111111111111111111111",
      queueRoot,
      stepTree,
      dataRoot: root,
      toolchain: trackedCatalogToolchain(),
    };

    // Repo declares 0 tools: POSIX passes, catalog tools fail with actionable error, rogue tool is absent.
    const posixRes = await runLocalStep({
      mode: "ci",
      ctx: { ...baseCtx, confinedPathTools: [] },
      cmdline: "check.sh posix",
      baseEnv: { PATH: searchPath, HOME: root },
      homeDir: root,
      run: nodeProcessRunner,
    });
    expect(posixRes.exitCode).toBe(0);
    expect(posixRes.stdout.trim()).toBe("posix-ok:ok");

    const undeclaredPdf = await runLocalStep({
      mode: "ci",
      ctx: { ...baseCtx, confinedPathTools: [] },
      cmdline: "check.sh pdftoppm",
      baseEnv: { PATH: searchPath, HOME: root },
      homeDir: root,
      run: nodeProcessRunner,
    });
    expect(undeclaredPdf.exitCode).toBe(127);
    expect(undeclaredPdf.stderr).toContain("undeclared CI tool pdftoppm");
    expect(undeclaredPdf.stderr).toContain("ship_ci_tool=pdftoppm");

    const rogueRes = await runLocalStep({
      mode: "ci",
      ctx: { ...baseCtx, confinedPathTools: [] },
      cmdline: "check.sh rogue",
      baseEnv: { PATH: searchPath, HOME: root },
      homeDir: root,
      run: nodeProcessRunner,
    });
    expect(rogueRes.exitCode).toBe(127);
    expect(rogueRes.stdout).not.toContain("should-not-run");

    // Repo declares node + pdftoppm + tesseract: host-guards node shim wins, declared tools pass.
    const declaredTools = ["node", "pdftoppm", "tesseract"];
    const nodeRes = await runLocalStep({
      mode: "ci",
      ctx: { ...baseCtx, confinedPathTools: declaredTools },
      cmdline: "check.sh node",
      baseEnv: { PATH: searchPath, HOME: root },
      homeDir: root,
      run: nodeProcessRunner,
    });
    expect(nodeRes.exitCode).toBe(0);
    expect(nodeRes.stdout.trim()).toBe("from-guard-shim");
    const binNodeLink = NodePath.join(queueRoot, "jobs", baseCtx.jobId, "work", "ci-bin", "node");
    expect(NodeFS.readlinkSync(binNodeLink)).toBe(guardNode);

    const pdfRes = await runLocalStep({
      mode: "ci",
      ctx: { ...baseCtx, confinedPathTools: declaredTools },
      cmdline: "check.sh pdftoppm",
      baseEnv: { PATH: searchPath, HOME: root },
      homeDir: root,
      run: nodeProcessRunner,
    });
    expect(pdfRes.exitCode).toBe(0);
    expect(pdfRes.stdout.trim()).toBe("pdftoppm-ok");

    const ocrRes = await runLocalStep({
      mode: "ci",
      ctx: { ...baseCtx, confinedPathTools: declaredTools },
      cmdline: "check.sh tesseract",
      baseEnv: { PATH: searchPath, HOME: root },
      homeDir: root,
      run: nodeProcessRunner,
    });
    expect(ocrRes.exitCode).toBe(0);
    expect(ocrRes.stdout.trim()).toBe("tesseract-ok");
  });

  it("applies identical strict POSIX PATH confinement in the remote shell script", () => {
    const root = makeTmp("sq-remote-confine-");
    const fakeBin = NodePath.join(root, "fake-bin");
    writeExec(fakeBin, "pdftoppm", 'echo "remote-pdf-ok"');
    writeExec(fakeBin, "tesseract", 'echo "remote-ocr-ok"');
    writeExec(fakeBin, "uncataloged-bin", 'echo "nope"');

    const plan = resolveConfinedCiToolPlan({
      toolchain: trackedCatalogToolchain(),
      declaredTools: ["pdftoppm"],
    });
    const script = [
      buildRemotePathConfinementScript({
        plan,
        binDirShellExpr: `'${NodePath.join(root, "sq-bin")}'`,
      }),
      "pdftoppm",
      "tesseract 2>&1; echo tesseract_rc=$?",
      "uncataloged-bin >/dev/null 2>&1; echo uncataloged_rc=$?",
    ].join("\n");

    const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
      cwd: root,
      encoding: "utf8",
      env: {
        HOME: root,
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("remote-pdf-ok");
    expect(res.stdout).toContain("undeclared CI tool tesseract");
    expect(res.stdout).toContain("ship_ci_tool=tesseract");
    expect(res.stdout).toContain("tesseract_rc=127");
    expect(res.stdout).toContain("uncataloged_rc=127");
  });

  it("expands transitive needs across cargo/rust/pnpm/typescript/ktlint/cargo-audit and adds sccache", () => {
    const tc = trackedCatalogToolchain();
    expect(
      resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["semgrep"] }).allowedTools,
    ).toContain("uv");
    expect(
      resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["biome"] }).allowedTools,
    ).toContain("node");
    expect(
      resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["pnpm"] }).allowedTools,
    ).toContain("node");
    expect(
      resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["typescript"] }).allowedTools,
    ).toContain("node");
    expect(
      resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["ktlint"] }).allowedTools,
    ).toContain("jdk");

    const auditPlan = resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["cargo-audit"] });
    expect(auditPlan.allowedTools).toContain("cargo");
    expect(auditPlan.allowedTools).toContain("cc");
    expect(auditPlan.allowedTools).toContain("sccache");
    expect(auditPlan.allowedBins).toContain("cc");
    expect(auditPlan.allowedBins).toContain("make");
    expect(auditPlan.blockedBins.pdftoppm).toBe("pdftoppm");

    const webkitPlan = resolveConfinedCiToolPlan({
      toolchain: tc,
      declaredTools: ["webkit-video"],
    });
    expect(webkitPlan.allowedTools).toContain("playwright-webkit");
    expect(webkitPlan.allowedBins).toContain("dbus-run-session");
    expect(webkitPlan.allowedBins).toContain("dbus-daemon");

    const xvfbPlan = resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["xvfb"] });
    expect(xvfbPlan.allowedBins).toContain("Xvfb");
    expect(xvfbPlan.allowedBins).toContain("xvfb-run");
    expect(xvfbPlan.allowedBins).toContain("xauth");
    expect(xvfbPlan.allowedBins).toContain("mcookie");
    expect(xvfbPlan.allowedBins).toContain("getopt");

    const clangPlan = resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["clang"] });
    expect(clangPlan.allowedTools).toContain("cc");
    expect(clangPlan.allowedBins).toContain("clang");
    expect(clangPlan.allowedBins).toContain("ld");

    const goPlan = resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["go"] });
    expect(goPlan.allowedTools).toContain("cc");
    expect(goPlan.allowedBins).toContain("go");
    expect(goPlan.allowedBins).toContain("gcc");
  });

  it("does not apply strict PATH confinement during live runCiSteps (local or remote)", async () => {
    const fx = makeFixture();
    const helperDir = makeTmp("sq-live-ci-helper-");
    writeExec(helperDir, "aarch64-linux-gnu-gcc", 'echo "triplet-cc-ok"');
    const wt = fx.worktree("feat/live-path", {
      "ci.sh": "#!/usr/bin/env bash\nset -euo pipefail\naarch64-linux-gnu-gcc\n",
    });
    const id = await fx.submit(wt, "feat/live-path");
    const baseSha = NodeChildProcess.spawnSync("git", ["-C", wt, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).stdout.trim();
    const decl = parseShipDeclaration(
      "ship_repo=demo\nship_gh_repo=o/demo\nship_ci=ci.sh\nship_ci_tool=go\n",
    );
    const baseCtx = {
      queueRoot: fx.root,
      dataRoot: "",
      jobId: id,
      repo: "demo",
      ghRepo: "o/demo",
      worktree: wt,
      primary: fx.primary,
      baseRef: "origin/main",
      baseSha,
      ontoSha: baseSha,
      tipSha: baseSha,
      branch: "feat/live-path",
      bodyFile: NodePath.join(fx.root, "jobs", id, "body.md"),
      stepTree: wt,
    };
    const job = {
      id,
      repo: "o/demo",
      primary: fx.primary,
      worktree: wt,
      branch: "feat/live-path",
      base_branch: "main",
      remote: "origin",
      title: "t",
      head_sha: baseSha,
      state: "running" as const,
      submitted_at: fx.deps.clock.now(),
      key: `1-j${id}`,
    };

    // Local live CI keeps host PATH helpers (e.g., arch-triplet compilers) and creates no ci-bin dir.
    const prevPath = process.env.PATH;
    process.env.PATH = `${helperDir}:${prevPath ?? "/usr/bin:/bin"}`;
    let localRes;
    try {
      localRes = await runCiSteps({
        deps: {
          ...fx.deps,
          ciPlacer: async () => ({ kind: "local", host: "local", dataRoot: "", note: "" }),
        },
        job,
        decl,
        ctx: baseCtx,
        steps: [{ name: "ship_ci", cmdline: "ci.sh", withholdSecrets: false, timeoutMs: 30_000 }],
        remoteAllowed: false,
        timings: [],
      });
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    expect(localRes.kind).toBe("pass");
    if (localRes.kind === "pass") {
      expect(localRes.outputs.get("ship_ci")).toContain("triplet-cc-ok");
    }
    expect(NodeFS.existsSync(NodePath.join(fx.root, "jobs", id, "work", "ci-bin"))).toBe(false);

    // Remote live CI script does NOT strip PATH into ship-queue-bin.
    const remoteScripts: string[] = [];
    await runCiSteps({
      deps: {
        ...fx.deps,
        ciPlacer: async () => ({
          kind: "remote",
          host: {
            name: "remote-arm64",
            priority: 1,
            ssh: "remote-arm64-ssh",
            role: "ci",
            data_root: "/srv/ci",
          },
          note: "",
        }),
        ensureRemoteHostCurrent: async () => {},
        runRemote: async (_ssh, script) => {
          remoteScripts.push(script);
          if (script.includes('echo "ok $d"'))
            return { exitCode: 0, stdout: "ok /tmp/clone\n", stderr: "" };
          if (script.includes('echo "wt $wt"'))
            return { exitCode: 0, stdout: "wt /tmp/wt\n", stderr: "" };
          return { exitCode: 0, stdout: "triplet-cc-ok\n", stderr: "" };
        },
        run: async (req) => {
          if (req.command === "git" && req.args.includes("push")) {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return nodeProcessRunner(req);
        },
      },
      job,
      decl,
      ctx: baseCtx,
      steps: [{ name: "ship_ci", cmdline: "ci.sh", withholdSecrets: false, timeoutMs: 30_000 }],
      remoteAllowed: true,
      timings: [],
    });
    const ciStepScript = remoteScripts.find((s) => s.includes("SHIP_QUEUE_CI=1"));
    expect(ciStepScript).toBeDefined();
    expect(ciStepScript).not.toContain("ship-queue-bin");
    expect(ciStepScript).not.toContain('export PATH="$sq_bin"');
  });

  it("ignores relative PATH entries when materializing confined bin dirs", () => {
    const root = makeTmp("sq-rel-path-");
    const relBin = NodePath.join(root, "relbin");
    writeExec(relBin, "jq", 'echo "relative"');
    const tc = trackedCatalogToolchain();
    const plan = resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["jq"] });
    const outDir = materializeConfinedBinDir({
      binDir: NodePath.join(root, "confined"),
      searchPath: ".:./relbin",
      plan,
    });
    expect(NodeFS.existsSync(NodePath.join(outDir, "jq"))).toBe(false);
  });

  it("materializes confined bin dir directly from a custom searchPath", () => {
    const root = makeTmp("sq-mat-");
    const customBin = NodePath.join(root, "bin");
    writeExec(customBin, "jq", 'echo "1.7"');
    const tc = trackedCatalogToolchain();
    const plan = resolveConfinedCiToolPlan({ toolchain: tc, declaredTools: ["jq"] });
    const outDir = materializeConfinedBinDir({
      binDir: NodePath.join(root, "confined"),
      searchPath: `${customBin}:/usr/bin:/bin`,
      plan,
    });
    expect(NodeFS.lstatSync(NodePath.join(outDir, "jq")).isSymbolicLink()).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(outDir, "pdftoppm"), "utf8")).toContain(
      "add ship_ci_tool=%s to .tree-guard.conf",
    );
    expect(NodeFS.readFileSync(NodePath.join(outDir, "pdftoppm"), "utf8")).toContain("'pdftoppm'");
  });
});

describe("root drift reconciliation with owner sudo approval", () => {
  it("installs root apt tools on sudo/wsl hosts when owner approves, and requests+dedups approval on non-sudo hosts", async () => {
    const root = makeTmp("sq-root-drift-");
    const queueRoot = NodePath.join(root, "queue");
    const repoDir = NodePath.join(root, "repo-ocr");
    NodeFS.mkdirSync(NodePath.join(queueRoot, "repos", "ocr"), { recursive: true });
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(queueRoot, "repos", "ocr", "registration.json"),
      JSON.stringify({ primary: repoDir }),
    );
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=ocr\nship_ci_tool=pdftoppm\nship_ci_tool=tesseract\n",
    );

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "desktop", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" },
        {
          name: "wsl-worker",
          ssh: "wsl-worker",
          role: "ci",
          priority: 2,
          data_root: "~/data",
          wsl: "Ubuntu",
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        pdftoppm: {
          version: "*",
          probe: "pdftoppm -v",
          install: null,
          root: { linux: "/usr/bin/apt-get install -y poppler-utils" },
          os: ["linux"],
          bins: ["pdftoppm"],
        },
        tesseract: {
          version: "*",
          probe: "tesseract --version",
          install: null,
          root: { linux: "/usr/bin/apt-get install -y tesseract-ocr" },
          os: ["linux"],
          bins: ["tesseract"],
        },
      },
    };
    const manifestPath = NodePath.join(root, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(loadCiHostsManifest({ overridePath: manifestPath }).ok).toBe(true);

    const installed: Record<string, Set<string>> = {
      desktop: new Set(["git"]),
      "wsl-worker": new Set(["git"]),
    };
    const ranCmds: Array<{ host: string; script: string }> = [];
    let now = 1_700_000_000_000;

    const fakeExec = (host: string, script: string) => {
      ranCmds.push({ host, script });
      if (script.includes("apt-get install -y")) {
        if (script.includes("poppler-utils")) installed[host]?.add("pdftoppm");
        if (script.includes("tesseract-ocr")) installed[host]?.add("tesseract");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (script.includes('printf "__os\\t%s\\n"')) {
        const has = installed[host] ?? new Set<string>();
        return {
          exitCode: 0,
          stdout: [
            "__os\tlinux",
            "__arch\tx86_64",
            `__home\t/home/ci`,
            `git\t${has.has("git") ? "2.45.0" : "missing"}`,
            `pdftoppm\t${has.has("pdftoppm") ? "26.01.0" : "missing"}`,
            `tesseract\t${has.has("tesseract") ? "5.5.0" : "missing"}`,
          ].join("\n"),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const deps: HostExecDeps = {
      runLocal: async (req) => fakeExec("desktop", req.args.join(" ")),
      runRemote: async (ssh, script) => fakeExec(ssh, script),
      nowMs: () => now,
      nowIso: () => new Date(now).toISOString(),
    };

    const approvalPrompts: Array<{
      host: string;
      automatedRoot: boolean;
      lines: readonly string[];
    }> = [];
    const progress: string[] = [];

    const rec = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      maxHostsPerPass: 4,
      freshProbe: true,
      deps,
      onProgress: (line) => progress.push(line),
      requestRootApproval: async (req) => {
        approvalPrompts.push({
          host: req.host,
          automatedRoot: req.automatedRoot,
          lines: req.grantLines,
        });
        return { approved: true, approvedBy: "owner" };
      },
    });

    expect(rec.ok).toBe(true);
    // Both hosts requested owner approval with exact merged apt-get commands.
    expect(approvalPrompts).toHaveLength(2);
    const wslPrompt = approvalPrompts.find((p) => p.host === "wsl-worker");
    expect(wslPrompt?.automatedRoot).toBe(true);
    expect(wslPrompt?.lines[0]).toContain("poppler-utils");
    expect(wslPrompt?.lines[0]).toContain("tesseract-ocr");

    // wsl-worker auto-installed both packages after approval; desktop emitted NEEDS_ROOT.
    expect(rec.provisioned).toEqual([{ host: "wsl-worker", tools: ["pdftoppm", "tesseract"] }]);
    expect(rec.skippedRootRequired).toEqual([
      { host: "desktop", tools: ["pdftoppm", "tesseract"] },
    ]);
    expect(progress.some((l) => l.includes("NEEDS_ROOT") && l.includes("host=desktop"))).toBe(true);
    expect(rec.after?.repos[0]?.satisfyingHosts).toEqual(["wsl-worker"]);

    // Second pass within cooldown does NOT re-prompt the owner for desktop's same root grant!
    now += 60_000;
    const secondPrompts: string[] = [];
    await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      freshProbe: false,
      deps,
      requestRootApproval: async (req) => {
        secondPrompts.push(req.host);
        return { approved: false };
      },
    });
    expect(secondPrompts).toEqual([]);
  });

  it("never executes unapproved root commands for co-drifted install+root tools and respects in-flight claims", async () => {
    const root = makeTmp("sq-root-boundary-");
    const queueRoot = NodePath.join(root, "queue");
    const repoDir = NodePath.join(root, "repo-web");
    NodeFS.mkdirSync(NodePath.join(queueRoot, "repos", "web"), { recursive: true });
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(queueRoot, "repos", "web", "registration.json"),
      JSON.stringify({ primary: repoDir }),
    );
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=web\nship_ci_tool=pdftoppm\nship_ci_tool=playwright-chromium\n",
    );

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "hub", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" },
        {
          name: "guest",
          ssh: "guest",
          role: "ci",
          priority: 2,
          data_root: "~/data",
          sudo: true,
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        pdftoppm: {
          version: "*",
          probe: "pdftoppm -v",
          install: null,
          root: { linux: "/usr/bin/apt-get install -y poppler-utils" },
          os: ["linux"],
        },
        "playwright-chromium": {
          version: "*",
          probe: "echo 1.50.0",
          install: "echo install-pw",
          root: { linux: "/usr/bin/apt-get install -y unapproved-pw-deps" },
          os: ["linux"],
        },
      },
    };
    const manifestPath = NodePath.join(root, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));

    const installed = new Set<string>(["git"]);
    const guestCommands: string[] = [];
    const deps: HostExecDeps = {
      nowMs: () => 1_700_000_000_000,
      nowIso: () => "2026-12-03T00:00:00.000Z",
      runLocal: async () => ({
        exitCode: 0,
        stdout:
          "__os\tlinux\n__arch\tx86_64\n__home\t/home/ci\ngit\t2.45.0\npdftoppm\t26.01.0\nplaywright-chromium\t1.50.0\n",
        stderr: "",
      }),
      runRemote: async (_ssh, script) => {
        guestCommands.push(script);
        if (script.includes('printf "__os\\t%s\\n"')) {
          return {
            exitCode: 0,
            stdout: [
              "__os\tlinux",
              "__arch\tx86_64",
              "__home\t/home/ci",
              "git\t2.45.0",
              `pdftoppm\t${installed.has("pdftoppm") ? "26.01.0" : "missing"}`,
              `playwright-chromium\t${installed.has("playwright-chromium") ? "1.50.0" : "missing"}`,
            ].join("\n"),
            stderr: "",
          };
        }
        if (script.includes("echo install-pw")) installed.add("playwright-chromium");
        if (script.includes("poppler-utils")) installed.add("pdftoppm");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    // Claimed host must NOT trigger requestRootApproval.
    expect(tryClaimInFlightHost(queueRoot, "guest")).toBe(true);
    let promptedWhileClaimed = 0;
    try {
      const skipped = await reconcileToolDrift({
        queueRoot,
        manifestPath,
        marscodeRoot: null,
        freshProbe: true,
        deps,
        requestRootApproval: async () => {
          promptedWhileClaimed += 1;
          return { approved: true };
        },
      });
      expect(promptedWhileClaimed).toBe(0);
      expect(skipped.skippedInFlight).toEqual(["guest"]);
    } finally {
      releaseInFlightHost(queueRoot, "guest");
    }

    // Once released, approving pdftoppm installs poppler-utils as root, NEVER unapproved-pw-deps.
    const approved = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      freshProbe: true,
      deps,
      requestRootApproval: async () => ({ approved: true, approvedBy: "owner" }),
    });
    expect(approved.ok).toBe(true);
    expect(guestCommands.some((s) => s.includes("poppler-utils"))).toBe(true);
    expect(guestCommands.some((s) => s.includes("unapproved-pw-deps"))).toBe(false);
  });
});

describe("passRepo manifest validation", () => {
  it("refuses an unknown ship_ci_tool against the tracked catalog", async () => {
    const root = makeTmp("sq-pass-tool-");
    const bare = NodePath.join(root, "origin.git");
    const wt = NodePath.join(root, "repo");
    const gitSync = (cwd: string, args: string[]) => {
      const res = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    };
    NodeFS.mkdirSync(bare, { recursive: true });
    gitSync(bare, ["init", "--bare", "-b", "main"]);
    gitSync(root, ["clone", bare, wt]);
    gitSync(wt, ["config", "user.email", "ci@example.test"]);
    gitSync(wt, ["config", "user.name", "CI"]);
    NodeFS.mkdirSync(NodePath.join(wt, "scripts"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(wt, "scripts", "ci.sh"), "#!/bin/sh\nexit 0\n", {
      mode: 0o755,
    });
    NodeFS.writeFileSync(
      NodePath.join(wt, ".tree-guard.conf"),
      [
        "base_ref=origin/main",
        "ship_repo=demo",
        "ship_gh_repo=acme/demo",
        "ship_ci=scripts/ci.sh",
        "ship_ci_tool=not-a-real-catalog-tool",
        "",
      ].join("\n"),
    );
    gitSync(wt, ["add", "."]);
    gitSync(wt, ["commit", "-m", "init"]);
    gitSync(wt, ["push", "-u", "origin", "main"]);

    const passCtx = {
      root: NodePath.join(root, "queue"),
      io: { env: {}, stdout: () => {}, stderr: () => {}, cwd: wt },
      deps: { run: nodeProcessRunner },
      pass: { manifestPath: undefined },
    } as unknown as PassContext;
    await expect(loadPassRepo(passCtx, wt)).rejects.toThrow(/not-a-real-catalog-tool/);
  });
});
