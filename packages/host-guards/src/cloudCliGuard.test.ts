// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { cloudCliGuardName, decideCloudCli } from "./cloudCliGuard.ts";
import { decideReleaseGuard } from "./releaseGuard.ts";
import { loadHostConfig } from "./hostConfig.ts";
import type { ProcFsReader } from "./procFs.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: ReadonlyArray<string>): void {
  const res = NodeChildProcess.spawnSync("/usr/bin/git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_AUTHOR_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
}

function makeDrillProcFs(cwd: string, script: string): ProcFsReader {
  const systemDirs = new Set(["/usr/local/bin", "/usr/bin", "/bin"]);
  return {
    hasProc: () => true,
    selfPid: () => 500,
    currentUid: () => 1000,
    readText: (filePath) => {
      if (filePath === "/proc/500/stat" || filePath === "/proc/self/stat") {
        return "500 (node) S 400 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 111";
      }
      if (filePath === "/proc/400/stat") {
        return "400 (bash) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 100";
      }
      if (filePath === "/proc/400/cmdline") return `bash\0${script}\0`;
      if (filePath === "/proc/400/environ") return "PATH=/usr/local/bin:/usr/bin:/bin\0";
      return null;
    },
    readLink: (linkPath) => {
      if (linkPath === "/proc/400/exe") return "/usr/bin/bash";
      if (linkPath === "/proc/400/cwd") return cwd;
      return null;
    },
    readDir: () => [],
    stat: (target) => {
      if (target === "/usr/bin/bash") {
        return { dev: 1, ino: 10, uid: 0, mode: 0o100755, isFile: true };
      }
      if (systemDirs.has(target)) {
        return { dev: 1, ino: 20, uid: 0, mode: 0o040755, isFile: false };
      }
      return null;
    },
    lstat: () => null,
    realpath: (p) => p,
    canonicalHome: () => "/home/testuser",
  };
}

function makeFlatFleetFixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-cloud-cli-"));
  tempDirs.push(root);
  const top = NodeFS.realpathSync(root);
  const bare = NodePath.join(top, "remote.git");
  const repoDir = NodePath.join(top, "src", "example-fleet");
  NodeFS.mkdirSync(bare, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(repoDir, "scripts", "drills"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(repoDir, "scripts", "gates"), { recursive: true });

  git(bare, ["init", "--bare", "-b", "main"]);
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["remote", "add", "origin", "https://github.com/example-org/example-fleet.git"]);

  NodeFS.writeFileSync(
    NodePath.join(repoDir, "playbook.json"),
    JSON.stringify({ contracts: { fleet: { file: "scripts/gates/fleet-shape.json" } } }),
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts", "gates", "fleet-shape.json"),
    JSON.stringify({
      apps: {
        "example-api": {
          deployDrills: ["scripts/drills/deploy-api.sh"],
          provider: "fly",
          secretDrills: ["scripts/drills/config-set.sh"],
          secretsFrom: "doppler-example/prd",
        },
        "example-api-sbx": {
          provider: "fly",
          secretDrills: ["scripts/drills/config-set.sh"],
          secretsFrom: "doppler-example/sbx",
        },
      },
    }),
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts", "drills", "config-set.sh"),
    "#!/bin/bash\nexit 0\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts", "drills", "deploy-api.sh"),
    "#!/bin/bash\nexit 0\n",
  );

  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "init"]);
  git(repoDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  const configPath = NodePath.join(top, "host-guards.json");
  NodeFS.writeFileSync(
    configPath,
    JSON.stringify({
      cloudCliPolicy: {
        blockDirectDopplerWrites: true,
        blockDirectFlyDeploy: true,
        blockDirectFlySecrets: true,
        protectedDopplerProjects: [],
      },
      dataRoot: NodePath.join(top, "data"),
      orgs: ["example-org"],
      protectedApps: [],
      realGh: "/usr/bin/gh",
      realGit: "/usr/bin/git",
      sourceRoot: NodePath.join(top, "src"),
      stateDir: NodePath.join(top, "state"),
    }),
  );

  return { config: loadHostConfig({ configPath }), repoDir };
}

describe("decideCloudCli read-only fly subcommands and flat provider=fly fleet-shape support", () => {
  it("allows read-only fly machine, scale, and config queries while refusing mutations", () => {
    const { config, repoDir } = makeFlatFleetFixture();

    for (const allowedArgs of [
      ["fly", "machines", "list", "-a", "example-api", "--json"],
      ["fly", "machines", "status", "abc123", "-a", "example-api"],
      ["fly", "machine", "list", "-a", "example-api"],
      ["fly", "machine", "status", "abc123", "-a", "example-api"],
      ["fly", "scale", "show", "-a", "example-api"],
      ["fly", "config", "show", "-a", "example-api"],
      ["fly", "config", "display", "-a", "example-api"],
      ["fly", "config", "validate", "-a", "example-api"],
      ["fly", "m", "list", "-a", "example-api"],
      ["fly", "-j", "m", "ls", "-a", "example-api"],
      ["fly", "list"],
      ["fly", "apps", "list", "--json"],
      ["fly", "machine", "--json", "list", "-a", "example-api"],
      ["fly", "m", "status", "abc123", "-a", "example-api"],
      ["fly", "--debug", "machines", "list", "-a", "example-api"],
      ["fly", "--unknown=val", "machines", "list", "-a", "example-api"],
      ["fly", "secrets", "list", "-a", "example-api", "--json"],
      ["doppler", "secrets", "get", "FOO", "--project", "example", "--config", "sbx", "--plain"],
      ["doppler", "secrets", "--project", "example", "--config", "sbx", "--only-names", "--json"],
    ]) {
      expect(decideCloudCli(allowedArgs, repoDir, config).verdict, allowedArgs.join(" ")).toBe(
        "allow",
      );
    }

    for (const deniedArgs of [
      ["fly", "machines", "start", "abc123", "-a", "example-api"],
      ["fly", "machines", "stop", "abc123", "-a", "example-api"],
      ["fly", "machines", "destroy", "abc123", "-a", "example-api"],
      ["fly", "machines", "update", "abc123", "-a", "example-api"],
      ["fly", "machine", "restart", "abc123", "-a", "example-api"],
      ["fly", "m", "update", "abc123", "-a", "example-api"],
      ["fly", "m", "destroy", "--force", "-a", "example-api"],
      ["fly", "machine", "--entrypoint", "list", "update", "abc123", "-y", "-a", "example-api"],
      ["fly", "machine", "--json", "list", "update", "abc123", "-a", "example-api"],
      ["fly", "scale", "--process-group", "show", "count", "0", "-a", "example-api"],
      ["fly", "scale", "-q", "show", "count", "0", "-a", "example-api"],
      ["fly", "--entrypoint", "status", "machine", "update", "abc123", "-a", "example-api"],
      ["fly", "secrets", "--entrypoint", "list", "set", "FOO=bar", "-a", "example-api"],
      [
        "doppler",
        "secrets",
        "--scope",
        ".",
        "set",
        "FOO=bar",
        "--project",
        "example",
        "--config",
        "sbx",
      ],
      [
        "doppler",
        "--scope",
        ".",
        "secrets",
        "upload",
        "/dev/stdin",
        "--project",
        "example",
        "--config",
        "sbx",
      ],
      ["fly", "scale", "count", "2", "-a", "example-api"],
      ["fly", "config", "save", "-a", "example-api"],
      ["fly", "secrets", "import", "-a", "example-api"],
      ["fly", "deploy", "-a", "example-api"],
    ]) {
      expect(decideCloudCli(deniedArgs, repoDir, config).verdict, deniedArgs.join(" ")).toBe(
        "deny",
      );
    }
  });

  it("loads flat provider=fly secretDrills, deployDrills, and doppler project from secretsFrom", () => {
    const { config, repoDir } = makeFlatFleetFixture();

    expect(
      decideCloudCli(["fly", "secrets", "import", "-a", "example-api-sbx"], repoDir, config)
        .verdict,
    ).toBe("deny");
    expect(
      decideCloudCli(
        ["doppler", "secrets", "upload", "/dev/stdin", "--project", "example", "--config", "sbx"],
        repoDir,
        config,
      ).verdict,
    ).toBe("deny");

    const secretDrillProc = makeDrillProcFs(repoDir, "scripts/drills/config-set.sh");
    expect(
      decideCloudCli(
        ["fly", "secrets", "import", "-a", "example-api-sbx"],
        repoDir,
        config,
        secretDrillProc,
      ).verdict,
    ).toBe("allow");
    expect(
      decideCloudCli(
        ["fly", "secrets", "deploy", "-a", "example-api"],
        repoDir,
        config,
        secretDrillProc,
      ).verdict,
    ).toBe("allow");
    expect(
      decideCloudCli(
        ["doppler", "secrets", "upload", "/dev/stdin", "--project", "example", "--config", "sbx"],
        repoDir,
        config,
        secretDrillProc,
      ).verdict,
    ).toBe("allow");
    expect(
      decideCloudCli(
        ["fly", "machine", "start", "abc123", "-a", "example-api"],
        repoDir,
        config,
        secretDrillProc,
      ).verdict,
    ).toBe("allow");
    expect(
      decideCloudCli(
        ["fly", "machines", "stop", "abc123", "-a", "example-api"],
        repoDir,
        config,
        secretDrillProc,
      ).verdict,
    ).toBe("deny");
    expect(
      decideCloudCli(["fly", "deploy", "-a", "example-api"], repoDir, config, secretDrillProc)
        .verdict,
    ).toBe("deny");

    const deployDrillProc = makeDrillProcFs(repoDir, "scripts/drills/deploy-api.sh");
    expect(
      decideCloudCli(["fly", "deploy", "-a", "example-api"], repoDir, config, deployDrillProc)
        .verdict,
    ).toBe("allow");

    expect(cloudCliGuardName("fly")).toBe("fly-deploy");
    expect(cloudCliGuardName("/usr/local/bin/flyctl")).toBe("fly-deploy");
    expect(cloudCliGuardName("doppler")).toBe("cloud-cli");
  });

  it("steers direct fly deploy refusals to ship-queue when .tree-guard.conf declares ship_deploy* and suppresses that hint inside SHIP_QUEUE_JOB=deploy", () => {
    const { config, repoDir } = makeFlatFleetFixture();
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=example\nship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod\n",
    );
    git(repoDir, ["add", ".tree-guard.conf"]);
    git(repoDir, ["commit", "-q", "-m", "declare ship_deploy_prod"]);
    git(repoDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    const prevJob = process.env.SHIP_QUEUE_JOB;
    try {
      delete process.env.SHIP_QUEUE_JOB;
      const directDeploy = decideCloudCli(["fly", "deploy", "-a", "example-api"], repoDir, config);
      expect(directDeploy.verdict).toBe("deny");
      expect(directDeploy.reason).toContain("deploys through ship-queue");
      expect(directDeploy.reason).toContain("ship-queue submit");

      const directSecrets = decideCloudCli(
        ["fly", "secrets", "set", "FOO=bar", "-a", "example-api"],
        repoDir,
        config,
      );
      expect(directSecrets.verdict).toBe("deny");
      expect(directSecrets.reason).not.toContain("deploys through ship-queue");

      process.env.SHIP_QUEUE_JOB = "deploy";
      const inShipDeploy = decideCloudCli(["fly", "deploy", "-a", "example-api"], repoDir, config);
      expect(inShipDeploy.verdict).toBe("deny");
      expect(inShipDeploy.reason).not.toContain("deploys through ship-queue");
      expect(inShipDeploy.reason).toContain("SHIP_QUEUE_JOB=deploy");
    } finally {
      if (prevJob === undefined) delete process.env.SHIP_QUEUE_JOB;
      else process.env.SHIP_QUEUE_JOB = prevJob;
    }
  });

  it("refuses broken local fly --config and EAS project preflight with noOwnerModal before prompting", () => {
    const { config, repoDir } = makeFlatFleetFixture();
    const missingFlyCfg = decideCloudCli(
      ["fly", "deploy", "-a", "example-api", "-c", "missing/fly.toml"],
      repoDir,
      config,
    );
    expect(missingFlyCfg.verdict).toBe("deny");
    expect(missingFlyCfg.noOwnerModal).toBe(true);
    expect(missingFlyCfg.reason).toContain("host cloud preflight");

    const scratchDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "eas-preflight-"));
    tempDirs.push(scratchDir);
    const missingProject = decideReleaseGuard(
      ["project:init", "--non-interactive"],
      scratchDir,
      config,
    );
    expect(missingProject.verdict).toBe("deny");
    expect(missingProject.noOwnerModal).toBe(true);
    expect(missingProject.reason).toContain("package.json");
    expect(missingProject.reason).toContain("app.json, app.config.*, or package.json expo config");

    const missingAliasInit = decideReleaseGuard(["init", "--non-interactive"], scratchDir, config);
    expect(missingAliasInit.verdict).toBe("deny");
    expect(missingAliasInit.noOwnerModal).toBe(true);

    NodeFS.writeFileSync(
      NodePath.join(scratchDir, "package.json"),
      '{"name":"demo","expo":{"name":"demo"}}\n',
    );
    const pkgExpoInit = decideReleaseGuard(["init", "--non-interactive"], scratchDir, config);
    expect(pkgExpoInit.verdict).toBe("deny");
    expect(pkgExpoInit.noOwnerModal).toBeUndefined();

    const pkgExpoProjectInit = decideReleaseGuard(
      ["project:init", "--non-interactive"],
      scratchDir,
      config,
    );
    expect(pkgExpoProjectInit.verdict).toBe("deny");
    expect(pkgExpoProjectInit.noOwnerModal).toBeUndefined();

    const updateWithoutEasJson = decideReleaseGuard(
      ["update", "--branch", "production", "-m", "--cwd=/definitely/missing/dir"],
      scratchDir,
      config,
    );
    expect(updateWithoutEasJson.verdict).toBe("deny");
    expect(updateWithoutEasJson.noOwnerModal).toBeUndefined();

    const submitWithoutEasJson = decideReleaseGuard(
      ["submit", "--platform", "android", "--path", "app.aab"],
      scratchDir,
      config,
    );
    expect(submitWithoutEasJson.verdict).toBe("deny");
    expect(submitWithoutEasJson.noOwnerModal).toBeUndefined();

    const missingEasJsonBuild = decideReleaseGuard(
      ["build", "--platform", "android"],
      scratchDir,
      config,
    );
    expect(missingEasJsonBuild.verdict).toBe("deny");
    expect(missingEasJsonBuild.noOwnerModal).toBe(true);
    expect(missingEasJsonBuild.reason).toContain("eas.json");

    NodeFS.writeFileSync(NodePath.join(scratchDir, "eas.json"), '{"cli":{"version":">= 1.0.0"}}\n');
    const readyBuild = decideReleaseGuard(["build", "--platform", "android"], scratchDir, config);
    expect(readyBuild.verdict).toBe("deny");
    expect(readyBuild.noOwnerModal).toBeUndefined();
  });

  it("blocks destructive fly apps/volumes/certs/ips commands, positional app names, and canonical providers.* shapes", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hg-cloud-providers-"));
    tempDirs.push(root);
    const top = NodeFS.realpathSync(root);
    const repoDir = NodePath.join(top, "src", "canon-fleet");
    NodeFS.mkdirSync(repoDir, { recursive: true });

    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["remote", "add", "origin", "https://github.com/example-org/canon-fleet.git"]);

    NodeFS.writeFileSync(
      NodePath.join(repoDir, "fleet-shape.json"),
      JSON.stringify({
        why: ["Canonical providers.* fleet shape fixture."],
        apps: {
          "canon-api": {
            why: "Production API",
            provider: "fly-eu",
            environment: "production",
            paths: { config: ["apps/api/fly.toml"] },
          },
        },
        providers: {
          "fly-eu": {
            kind: "fly",
            why: "Primary Fly org",
            apps: {
              "canon-api": { config: "apps/api/fly.toml", machines: [], volumes: [] },
              "canon-worker": { config: "apps/worker/fly.toml", machines: [], volumes: [] },
            },
          },
          vault: {
            kind: "doppler",
            why: "Secrets store",
            project: "canon-secrets",
            configs: {},
          },
        },
      }),
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "init"]);
    git(repoDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    const configPath = NodePath.join(top, "host-guards.json");
    NodeFS.writeFileSync(
      configPath,
      JSON.stringify({
        cloudCliPolicy: {
          blockDirectDopplerWrites: true,
          blockDirectFlyDeploy: true,
          blockDirectFlySecrets: true,
          protectedDopplerProjects: [],
        },
        dataRoot: NodePath.join(top, "data"),
        orgs: ["example-org"],
        protectedApps: [],
        realGh: "/usr/bin/gh",
        realGit: "/usr/bin/git",
        sourceRoot: NodePath.join(top, "src"),
        stateDir: NodePath.join(top, "state"),
      }),
    );
    const config = loadHostConfig({ configPath });

    // Read-only subcommands stay allowed.
    for (const allowed of [
      ["fly", "apps", "list", "--json"],
      ["fly", "volumes", "list", "-a", "canon-api"],
      ["fly", "vol", "show", "vol_123", "-a", "canon-api"],
      ["fly", "certs", "show", "api.example.test", "-a", "canon-api"],
      ["fly", "ips", "list", "-a", "canon-api"],
    ]) {
      expect(decideCloudCli(allowed, repoDir, config).verdict, allowed.join(" ")).toBe("allow");
    }

    // Destructive apps/volumes/certs/ips/destroy + positional app names + Doppler providers.* denied.
    for (const denied of [
      ["fly", "apps", "destroy", "canon-api", "-y"],
      ["fly", "apps", "destroy", "--", "canon-api"],
      ["fly", "apps", "destroy", "canon-worker", "-a", "unrelated-app"],
      ["fly", "destroy", "canon-worker"],
      ["fly", "volumes", "destroy", "vol_123", "-a", "canon-api"],
      ["fly", "vol", "delete", "vol_123", "-a", "canon-worker"],
      ["fly", "certs", "delete", "api.example.test", "-a", "canon-api"],
      ["fly", "ips", "release", "203.0.113.10", "-a", "canon-api"],
      ["fly", "deploy", "-c", "apps/worker/fly.toml"],
      ["doppler", "secrets", "set", "API_KEY=1", "-p", "canon-secrets", "-c", "prd"],
    ]) {
      expect(decideCloudCli(denied, repoDir, config).verdict, denied.join(" ")).toBe("deny");
    }

    // FLY_APP env var, attached -a/-c flags, directory -c, positional deploy <dir> (preserving case), and unreadable explicit -c.
    NodeFS.mkdirSync(NodePath.join(repoDir, "Apps", "Api"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "Apps", "Api", "fly.toml"),
      'app = "canon-api"\n',
      "utf8",
    );
    expect(
      decideCloudCli(["fly", "m", "destroy", "m1"], repoDir, config, undefined, {
        FLY_APP: "canon-api",
      }).verdict,
    ).toBe("deny");
    expect(decideCloudCli(["fly", "deploy", "-acanon-api"], repoDir, config).verdict).toBe("deny");
    expect(decideCloudCli(["fly", "deploy", "-cApps/Api/fly.toml"], repoDir, config).verdict).toBe(
      "deny",
    );
    expect(decideCloudCli(["fly", "deploy", "-c", "Apps/Api"], repoDir, config).verdict).toBe(
      "deny",
    );
    expect(decideCloudCli(["fly", "deploy", "Apps/Api"], repoDir, config).verdict).toBe("deny");
    expect(
      decideCloudCli(["fly", "deploy", "--build-arg", "K=V", "Apps/Api"], repoDir, config).verdict,
    ).toBe("deny");
    expect(
      decideCloudCli(["fly", "deploy", "Apps/Api", "--wait-timeout", "5m"], repoDir, config)
        .verdict,
    ).toBe("deny");
    expect(
      decideCloudCli(
        ["fly", "deploy", "--build-arg", "K=V"],
        NodePath.join(repoDir, "Apps", "Api"),
        config,
      ).verdict,
    ).toBe("deny");
    // Explicit -a overrides FLY_APP when targeting an unprotected app.
    expect(
      decideCloudCli(
        ["fly", "m", "destroy", "m1", "-a", "unprotected"],
        repoDir,
        config,
        undefined,
        {
          FLY_APP: "canon-api",
        },
      ).verdict,
    ).toBe("allow");
    // Missing explicit -c without an app flag fails closed as preflight (noOwnerModal).
    const missingCfg = decideCloudCli(
      ["fly", "deploy", "-c", "nonexistent/fly.toml"],
      repoDir,
      config,
    );
    expect(missingCfg.verdict).toBe("deny");
    expect(missingCfg.noOwnerModal).toBe(true);
    expect(missingCfg.reason).toContain("host cloud preflight");
  });
});
