// oxlint-disable effecttsgo/node-builtin-import -- Behavioral tests for live git-committed CI tool catalog loading and probe cache invalidation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadCiHostsManifest } from "./ciHosts.ts";
import { resolveLiveToolCatalog, toolCatalogFingerprint } from "./ciHostsCatalog.ts";
import { runHostsSubcommand } from "./cliSubcommands.ts";
import { checkCiHosts, hostProbeFilePath, probeCiHost } from "./hostProbe.ts";
import { NON_TOOL_PROBE_KEYS } from "./hostPrefixPolicy.ts";
import { createCiHostsReloader } from "./policyReload.ts";
import { checkHostsToolDrift } from "./toolDrift.ts";
import { reconcileToolDrift } from "./toolDriftReconcile.ts";
import { withoutTestOverrides } from "./workerLauncher.ts";

const tempDirs: string[] = [];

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

function makeCatalogJson(uvVersion: string, extraTool?: string): string {
  return `${JSON.stringify(
    {
      schema: 1,
      toolchain: {
        uv: {
          version: `>=${uvVersion}`,
          base: true,
          probe: "uv --version",
          install: `install-uv ${uvVersion}`,
        },
        ...(extraTool
          ? {
              [extraTool]: {
                version: ">=1.0.0",
                base: false,
                probe: `${extraTool} --version`,
                install: `install-${extraTool} 1.0.0`,
              },
            }
          : {}),
      },
    },
    null,
    2,
  )}\n`;
}

function makeMarscodeGitRepo(uvVersion: string): { readonly root: string; readonly sha: string } {
  const root = mkTemp("sq-live-catalog-git-");
  const catalogPath = NodePath.join(root, "infra", "ci-host", "ci-hosts.json");
  NodeFS.mkdirSync(NodePath.dirname(catalogPath), { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "ci@example.test"]);
  git(root, ["config", "user.name", "CI"]);
  NodeFS.writeFileSync(catalogPath, makeCatalogJson(uvVersion), "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", `uv ${uvVersion}`]);
  const sha = git(root, ["rev-parse", "HEAD"]);
  git(root, ["update-ref", "refs/remotes/origin/main", sha]);
  return { root, sha };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("live git-committed ciHostsCatalog loading", () => {
  it("reads committed origin/main (ignoring uncommitted working tree edits) and never downgrades hosts against a stale bundled catalog", async () => {
    const work = mkTemp("sq-live-catalog-work-");
    const queueRoot = NodePath.join(work, "queue");
    const hostsOnlyManifest = NodePath.join(work, "ci-hosts.json");
    NodeFS.writeFileSync(
      hostsOnlyManifest,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: "ci-1", ssh: null, role: "ci", data_root: "/data/Dev" }],
      }),
      "utf8",
    );

    const { root: marscodeRoot, sha: sha1 } = makeMarscodeGitRepo("0.99.0");
    // Uncommitted working-tree tamper must be completely ignored while `.git` exists!
    NodeFS.writeFileSync(
      NodePath.join(marscodeRoot, "infra", "ci-host", "ci-hosts.json"),
      makeCatalogJson("0.0.1"),
      "utf8",
    );

    const loaded = loadCiHostsManifest({ overridePath: hostsOnlyManifest, marscodeRoot });
    expect(loaded.ok).toBe(true);
    expect(loaded.catalogFingerprint).toBe(`git:${sha1}`);
    expect(loaded.manifest?.toolchain.uv?.version).toBe(">=0.99.0");
    expect(loaded.manifest?.toolchain.uv?.install).toBe("install-uv 0.99.0");

    // Reconciling a host already on 0.99.0 must NOT downgrade it to an older bundled version.
    const installedScripts: string[] = [];
    const rec = await reconcileToolDrift({
      queueRoot,
      manifestPath: hostsOnlyManifest,
      marscodeRoot,
      freshProbe: true,
      deps: {
        runLocal: async (spec) => {
          const script = spec.args[1] ?? "";
          if (script.includes("install-uv")) {
            installedScripts.push(script);
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return {
            exitCode: 0,
            stdout: "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nuv\t0.99.0\n",
            stderr: "",
          };
        },
      },
    });
    expect(rec.ok).toBe(true);
    expect(rec.attempted).toEqual([]);
    expect(installedScripts).toEqual([]);

    // checkCiHosts and CLI `hosts drift --source <dir>` both see the live 0.99.0 catalog.
    const check = await checkCiHosts({
      queueRoot,
      manifestPath: hostsOnlyManifest,
      marscodeRoot,
      deps: {
        runLocal: async () => ({
          exitCode: 0,
          stdout: "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nuv\t0.99.0\n",
          stderr: "",
        }),
      },
    });
    expect(check.ok).toBe(true);
    expect(check.drift).toBe(false);

    const cliOut: string[] = [];
    const cliErr: string[] = [];
    const rc = await runHostsSubcommand(
      queueRoot,
      ["drift", "--source", marscodeRoot],
      {
        stdout: (t) => cliOut.push(t),
        stderr: (t) => cliErr.push(t),
        env: { HOST_GUARDS_TEST: "1", SHIP_QUEUE_CI_HOSTS: hostsOnlyManifest },
        cwd: work,
      },
      {
        runLocal: async () => ({
          exitCode: 0,
          stdout: "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nuv\t0.98.0\n",
          stderr: "",
        }),
      },
    );
    expect(rc).toBe(1);
    expect(cliOut.join("")).toContain("uv@>=0.99.0[0.98.0]");
  });

  it("supports explicit sourceRef, invalidates .probe and createCiHostsReloader when origin/main advances, and falls back to file read without .git", async () => {
    const work = mkTemp("sq-live-catalog-invalidate-");
    const queueRoot = NodePath.join(work, "queue");
    const hostsOnlyManifest = NodePath.join(work, "ci-hosts.json");
    NodeFS.writeFileSync(
      hostsOnlyManifest,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: "ci-1", ssh: null, role: "ci", data_root: "/data/Dev" }],
      }),
      "utf8",
    );

    const { root: marscodeRoot, sha: sha1 } = makeMarscodeGitRepo("0.99.0");
    const reloader = createCiHostsReloader({ overridePath: hostsOnlyManifest, marscodeRoot });
    const r1 = reloader.reload();
    expect(r1.changed).toBe(true);
    expect(r1.manifest?.toolchain.uv?.version).toBe(">=0.99.0");
    expect(reloader.reload().changed).toBe(false);

    // Probe once under sha1 -> cached on disk with __catalog_fp=git:<sha1>.
    let probeCalls = 0;
    const fixedNow = 1_798_000_000_000;
    const runProbe = async () => {
      probeCalls += 1;
      return {
        exitCode: 0,
        stdout: "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nuv\t0.99.0\n",
        stderr: "",
      };
    };
    const probeSec = Math.floor(fixedNow / 1000);
    const originRefPath = NodePath.join(marscodeRoot, ".git", "refs", "remotes", "origin", "main");
    NodeFS.utimesSync(hostsOnlyManifest, probeSec - 10, probeSec - 10);
    NodeFS.utimesSync(originRefPath, probeSec - 10, probeSec - 10);
    const m1 = loadCiHostsManifest({ overridePath: hostsOnlyManifest, marscodeRoot });
    const p1 = await probeCiHost({
      queueRoot,
      manifest: m1.manifest!,
      manifestPath: hostsOnlyManifest,
      catalogFingerprint: m1.catalogFingerprint,
      catalogMtimeMs: m1.catalogMtimeMs,
      host: m1.manifest!.hosts[0]!,
      deps: { nowMs: () => fixedNow, runLocal: runProbe },
    });
    expect(p1?.__catalog_fp).toBe(`git:${sha1}`);
    expect(probeCalls).toBe(1);

    // Same catalog + within TTL -> cache hit, 0 new probes.
    const probePath = hostProbeFilePath(queueRoot, "ci-1");
    NodeFS.utimesSync(probePath, probeSec, probeSec);
    await probeCiHost({
      queueRoot,
      manifest: m1.manifest!,
      manifestPath: hostsOnlyManifest,
      catalogFingerprint: m1.catalogFingerprint,
      catalogMtimeMs: m1.catalogMtimeMs,
      host: m1.manifest!.hosts[0]!,
      deps: { nowMs: () => fixedNow + 1_000, runLocal: runProbe },
    });
    expect(probeCalls).toBe(1);

    // Advance origin/main to a newer commit (0.100.0): reloader detects change & .probe invalidates!
    NodeFS.writeFileSync(
      NodePath.join(marscodeRoot, "infra", "ci-host", "ci-hosts.json"),
      makeCatalogJson("0.100.0"),
      "utf8",
    );
    git(marscodeRoot, ["add", "."]);
    git(marscodeRoot, ["commit", "-q", "-m", "uv 0.100.0"]);
    const sha2 = git(marscodeRoot, ["rev-parse", "HEAD"]);
    git(marscodeRoot, ["update-ref", "refs/remotes/origin/main", sha2]);

    expect(toolCatalogFingerprint({ marscodeRoot })).toBe(`git:${sha2}`);
    const r2 = reloader.reload();
    expect(r2.changed).toBe(true);
    expect(r2.digest).not.toBe(r1.digest);

    // Explicit sourceRef=sha1 still resolves old commit 0.99.0.
    const oldRef = loadCiHostsManifest({
      overridePath: hostsOnlyManifest,
      marscodeRoot,
      sourceRef: sha1,
    });
    expect(oldRef.manifest?.toolchain.uv?.version).toBe(">=0.99.0");

    // Invalid, path-traversal, or nonexistent explicit sourceRef fails closed (never falls back to bundled).
    for (const badRef of ["../etc/passwd", "refs\\evil", "nonexistent-branch-xyz"]) {
      const failed = loadCiHostsManifest({
        overridePath: hostsOnlyManifest,
        marscodeRoot,
        sourceRef: badRef,
      });
      expect(failed.ok).toBe(false);
      expect(failed.errors[0]).toMatch(/invalid catalog ref|cannot resolve catalog ref/);
    }

    // Security boundary: ambient MARSCODE_ROOT env is ignored by resolveLiveToolCatalog and stripped by withoutTestOverrides.
    const stripped = withoutTestOverrides({
      MARSCODE_ROOT: "/tmp/evil",
      SHIP_QUEUE_SOURCE_REF: "evil",
      PATH: "/usr/bin",
    });
    expect(stripped.MARSCODE_ROOT).toBeUndefined();
    expect(stripped.SHIP_QUEUE_SOURCE_REF).toBeUndefined();
    const ambient = resolveLiveToolCatalog({
      env: { MARSCODE_ROOT: marscodeRoot, VITEST: "true" },
    });
    expect(ambient.fingerprint).toBe("bundled");
    expect(NON_TOOL_PROBE_KEYS.has("__catalog_fp")).toBe(true);

    // checkHostsToolDrift (fresh: false) MUST invalidate stale sha1 .probe and re-probe!
    const drift = await checkHostsToolDrift({
      queueRoot,
      manifestPath: hostsOnlyManifest,
      marscodeRoot,
      fresh: false,
      deps: { nowMs: () => fixedNow + 2_000, runLocal: runProbe },
    });
    expect(drift.ok).toBe(true);
    expect(drift.report?.hasDrift).toBe(true);
    expect(probeCalls).toBe(2);

    // Non-git directory fixture falls back to reading infra/ci-host/ci-hosts.json directly.
    const nonGitRoot = mkTemp("sq-live-catalog-nongit-");
    const nonGitFile = NodePath.join(nonGitRoot, "infra", "ci-host", "ci-hosts.json");
    NodeFS.mkdirSync(NodePath.dirname(nonGitFile), { recursive: true });
    NodeFS.writeFileSync(nonGitFile, makeCatalogJson("0.77.0"), "utf8");
    const direct = resolveLiveToolCatalog({ marscodeRoot: nonGitRoot });
    expect(direct.fingerprint.startsWith("file:")).toBe(true);
    expect(
      (direct.catalog as { toolchain: { uv: { version: string } } }).toolchain.uv.version,
    ).toBe(">=0.77.0");
  });
});
