// oxlint-disable effecttsgo/node-builtin-import -- Real git repositories, SSH clone fallback, and PeerLink CI placement/arch routing tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  parseShipQueueCiRunRequest,
  validateRemoteBaseRef,
  type ShipQueueCiPeerInfo,
} from "@t3tools/guard-protocol/ship-queue-ci-types";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { normalizeArch, validateCiHostsManifest } from "./ciHosts.ts";
import { applyToolCatalog, resolveLiveToolCatalog } from "./ciHostsCatalog.ts";
import { readCiHostPreferences } from "./ciHostPreferences.ts";
import { buildPeerLinkHostOverlay } from "./ciPeerDiscovery.ts";
import { HOST_LOAD_SH, manifestCiPlacer } from "./ciPlacement.ts";
import { runRemoteCi } from "./ciRemote.ts";
import { runRemoteCiWithFailover } from "./ciRemoteFailover.ts";
import { runPeerLinkCi } from "./ciRemotePeer.ts";
import { ensureLocalRepoCheckout, isSafeGitHubSlug } from "./ciRepoClone.ts";
import { FULL_CONTENTION_WAIT_MS } from "./ciRouteRank.ts";
import { selectRouteTarget } from "./ciRouter.ts";
import { defaultDeps } from "./cli.ts";
import { parseShipDeclaration, type ShipDeclaration } from "./declaration.ts";
import { createJob } from "./jobStore.ts";

const cleanupDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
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

function emptyDecl(overrides: Partial<ShipDeclaration> = {}): ShipDeclaration {
  return {
    ...parseShipDeclaration(
      "base_ref=origin/main\nship_repo=demo-repo\nship_gh_repo=acme/demo-repo\nship_ci=scripts/ci.sh\nship_ci_tool=node\n",
    ),
    ...overrides,
  };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    NodeFS.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ensureLocalRepoCheckout", () => {
  it("clones missing repos on demand, reuses or discovers existing checkouts, avoids clobbering non-git dirs, and bootstraps empty repos", async () => {
    const root = mkTempDir("sq-repo-clone-");
    const bareOrigin = NodePath.join(root, "origin.git");
    const seedDir = NodePath.join(root, "seed");
    NodeFS.mkdirSync(bareOrigin, { recursive: true });
    NodeFS.mkdirSync(seedDir, { recursive: true });
    runGit(bareOrigin, ["init", "--bare", "-b", "main"]);
    runGit(seedDir, ["init", "-b", "main"]);
    NodeFS.writeFileSync(NodePath.join(seedDir, "README.md"), "hello\n");
    runGit(seedDir, ["add", "."]);
    runGit(seedDir, ["commit", "-m", "initial"]);
    runGit(seedDir, ["remote", "add", "origin", bareOrigin]);
    runGit(seedDir, ["push", "-u", "origin", "main"]);

    const deps = defaultDeps(NodePath.join(root, "queue"));

    // 1. Clones on demand into missing target dir
    const targetDir = NodePath.join(root, "Dev", "demo-repo");
    const cloned = await ensureLocalRepoCheckout({
      repoSlug: "acme/demo-repo",
      targetDir,
      cloneUrlOverride: bareOrigin,
      run: deps.run,
    });
    expect(cloned.ok).toBe(true);
    if (!cloned.ok) return;
    expect(cloned.action).toBe("cloned");
    expect(cloned.dir).toBe(targetDir);
    expect(NodeFS.readFileSync(NodePath.join(targetDir, "README.md"), "utf8")).toBe("hello\n");

    // Set origin to GitHub slug so matching checks verify reuse + discovery
    runGit(targetDir, ["remote", "set-url", "origin", "https://github.com/acme/demo-repo.git"]);

    // 2. Reuses existing matching checkout
    const reused = await ensureLocalRepoCheckout({
      repoSlug: "acme/demo-repo",
      targetDir,
      run: deps.run,
    });
    expect(reused.ok).toBe(true);
    if (reused.ok) expect(reused.action).toBe("existing");

    // 3. Discovers matching checkout in fallbackDirs
    const discovered = await ensureLocalRepoCheckout({
      repoSlug: "acme/demo-repo",
      targetDir: NodePath.join(root, "other-target"),
      fallbackDirs: [targetDir],
      run: deps.run,
    });
    expect(discovered.ok).toBe(true);
    if (discovered.ok) {
      expect(discovered.action).toBe("discovered");
      expect(discovered.dir).toBe(targetDir);
    }

    // 4. Never clobbers a non-empty non-git directory; uses fallbackCloneDir instead
    const occupiedDir = NodePath.join(root, "occupied");
    const fallbackClone = NodePath.join(root, "managed-primary");
    NodeFS.mkdirSync(occupiedDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(occupiedDir, "user.txt"), "keep\n");
    const fallbackRes = await ensureLocalRepoCheckout({
      repoSlug: "acme/demo-repo",
      targetDir: occupiedDir,
      fallbackCloneDir: fallbackClone,
      cloneUrlOverride: bareOrigin,
      run: deps.run,
    });
    expect(fallbackRes.ok).toBe(true);
    if (fallbackRes.ok) {
      expect(fallbackRes.dir).toBe(fallbackClone);
      expect(fallbackRes.action).toBe("cloned");
    }
    expect(NodeFS.readFileSync(NodePath.join(occupiedDir, "user.txt"), "utf8")).toBe("keep\n");

    // 5. Credential-free bootstrap initializes empty repo with origin remote when clone fails
    const initTarget = NodePath.join(root, "bootstrapped-repo");
    const initRes = await ensureLocalRepoCheckout({
      repoSlug: "acme/private-demo",
      targetDir: initTarget,
      cloneUrlOverride: NodePath.join(root, "does-not-exist.git"),
      allowEmptyInit: true,
      run: deps.run,
    });
    expect(initRes.ok).toBe(true);
    if (initRes.ok) {
      expect(initRes.action).toBe("initialized");
      expect(runGit(initTarget, ["remote", "get-url", "origin"])).toContain("does-not-exist.git");
    }

    // 5b. Concurrent/unowned race protection: a failed clone never deletes destination files
    //     populated concurrently, and an unreadable chmod-000 dir fails closed (not treated as empty).
    const racedDir = NodePath.join(root, "raced-dest");
    NodeFS.mkdirSync(racedDir, { recursive: true });
    const racedFail = await ensureLocalRepoCheckout({
      repoSlug: "owner-b/raced-dest",
      targetDir: racedDir,
      cloneUrlOverride: NodePath.join(root, "missing-origin.git"),
      run: async (cmd) => {
        // Simulate another owner populating racedDir while owner-b's clone is failing
        NodeFS.writeFileSync(NodePath.join(racedDir, "owner-a-file.txt"), "keep-me\n");
        return deps.run(cmd);
      },
    });
    expect(racedFail.ok).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(racedDir, "owner-a-file.txt"), "utf8")).toBe(
      "keep-me\n",
    );

    const unreadableDir = NodePath.join(root, "unreadable-dest");
    NodeFS.mkdirSync(unreadableDir, { mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(unreadableDir, "secret.txt"), "stay\n");
    NodeFS.chmodSync(unreadableDir, 0o000);
    try {
      const unreadableRes = await ensureLocalRepoCheckout({
        repoSlug: "acme/unreadable-dest",
        targetDir: unreadableDir,
        cloneUrlOverride: bareOrigin,
        run: deps.run,
      });
      expect(unreadableRes.ok).toBe(false);
    } finally {
      NodeFS.chmodSync(unreadableDir, 0o700);
    }
    expect(NodeFS.readFileSync(NodePath.join(unreadableDir, "secret.txt"), "utf8")).toBe("stay\n");

    // 6. Rejects unsafe slugs and unsafe baseRef / secret / relative path wire payloads;
    //    accepts real 90m CI_TIMEOUT_MS and distinct ship_repo vs ship_gh_repo names;
    //    never mistakes a subdirectory inside a parent checkout for its own repo.
    const nestedNonGitDir = NodePath.join(targetDir, "nested-subdir");
    NodeFS.mkdirSync(nestedNonGitDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(nestedNonGitDir, "file.txt"), "nested\n");
    const nestedRes = await ensureLocalRepoCheckout({
      repoSlug: "acme/demo-repo",
      targetDir: nestedNonGitDir,
      run: deps.run,
    });
    expect(nestedRes.ok).toBe(false);

    expect(isSafeGitHubSlug("./repo")).toBe(false);
    expect(isSafeGitHubSlug("acme/.")).toBe(false);
    expect(isSafeGitHubSlug("acme/-bad")).toBe(false);
    expect(validateRemoteBaseRef("origin/main")).toBe("refs/remotes/origin/main");
    expect(validateRemoteBaseRef("refs/remotes/origin/release/v1")).toBe(
      "refs/remotes/origin/release/v1",
    );
    expect(validateRemoteBaseRef("refs/heads/main")).toBeNull();
    expect(validateRemoteBaseRef("refs/tags/v1")).toBeNull();
    const validRealTimeout = parseShipQueueCiRunRequest({
      jobId: "1",
      repo: "acme/Demo-Repo",
      repoName: "demo-alias",
      branch: "feat/x",
      baseRef: "origin/main",
      baseSha: "a".repeat(40),
      ontoSha: "a".repeat(40),
      tipSha: "b".repeat(40),
      bundleBase64: "AAAA",
      body: "",
      steps: [
        {
          name: "ship_ci",
          cmdline: "scripts/ci.sh",
          withholdSecrets: false,
          timeoutMs: 90 * 60_000,
        },
      ],
      secrets: {},
      ciEvidence: [],
      passExcludes: [],
      ciTools: [],
      ciServices: [],
    });
    expect(validRealTimeout).not.toBeNull();
    expect(validRealTimeout?.repoName).toBe("demo-alias");
    expect(validRealTimeout?.steps[0]?.timeoutMs).toBe(90 * 60_000);
    expect(
      parseShipQueueCiRunRequest({
        jobId: "1",
        repo: "acme/demo",
        repoName: "demo",
        branch: "feat/x",
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        ontoSha: "a".repeat(40),
        tipSha: "b".repeat(40),
        bundleBase64: "AAAA",
        body: "",
        steps: [],
        secrets: {},
        ciEvidence: [],
        passExcludes: [],
        ciTools: [],
        ciServices: [],
      }),
    ).toBeNull();
    expect(
      parseShipQueueCiRunRequest({
        jobId: "1",
        repo: "acme/demo",
        repoName: "demo",
        branch: "feat/x",
        baseRef: "origin/main",
        baseSha: "a".repeat(40),
        ontoSha: "a".repeat(40),
        tipSha: "b".repeat(40),
        bundleBase64: "AAAA",
        body: "",
        steps: [],
        secrets: { FLY_API_TOKEN: "bad\nvalue" },
        ciEvidence: [],
        passExcludes: [],
        ciTools: [],
        ciServices: [],
      }),
    ).toBeNull();
    expect(
      parseShipQueueCiRunRequest({
        jobId: "1",
        repo: "acme/demo",
        repoName: "demo",
        branch: "feat/x",
        baseRef: "origin/main",
        baseSha: "a".repeat(40),
        ontoSha: "a".repeat(40),
        tipSha: "b".repeat(40),
        bundleBase64: "AAAA",
        body: "",
        steps: [],
        secrets: {},
        ciEvidence: ["./dot"],
        passExcludes: [],
        ciTools: [],
        ciServices: [],
      }),
    ).toBeNull();
  });
});

describe("PeerLink CI placement, arch gate, and deduplication", () => {
  it("load-balances across x86 and ARM PeerLink peers with zero ci-hosts.json, restricts x86_64-only jobs, and skips battery/maintenance peers", async () => {
    const root = mkTempDir("sq-peer-balance-");
    const queueRoot = NodePath.join(root, "queue");
    const homeDir = NodePath.join(root, "home");
    NodeFS.mkdirSync(queueRoot, { recursive: true });
    NodeFS.mkdirSync(homeDir, { recursive: true });

    const fixedNowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const nowIso = "2026-12-20T12:00:00.000Z";
    const catalogRes = resolveLiveToolCatalog({ homeDir });
    const validatedCatalog = validateCiHostsManifest(
      applyToolCatalog(
        {
          schema: 1,
          hosts: [{ name: "local", ssh: null, role: "ci", data_root: "/data/Dev" }],
        },
        catalogRes.catalog,
      ).raw,
    );
    const satisfyingTools: Record<string, string> = {};
    for (const [toolName, spec] of Object.entries(validatedCatalog.manifest?.toolchain ?? {})) {
      const m = spec.version.match(/\d+(?:\.\d+){0,2}/);
      satisfyingTools[toolName] = m ? m[0] : "1.0.0";
    }
    let armPower: "ac" | "battery" = "ac";
    let armMaint = false;

    const makePeers = (): ReadonlyArray<ShipQueueCiPeerInfo> => [
      {
        environmentId: "env-arm-peer",
        label: "ARM Peer",
        hostname: "arm-box",
        os: "linux",
        arch: "aarch64",
        cpus: 16,
        cpuPct: 5,
        power: armPower,
        dataRoot: "/data/Dev",
        tools: { ...satisfyingTools, __os: "linux", __arch: "aarch64" },
        maintenance: armMaint,
        sampledAtIso: nowIso,
      },
      {
        environmentId: "env-x86-peer",
        label: "x86 Peer",
        hostname: "x86-box",
        os: "linux",
        arch: "x64",
        cpus: 8,
        cpuPct: 35,
        power: "ac",
        dataRoot: "/data/Dev",
        tools: { ...satisfyingTools, __os: "linux", __arch: "x64" },
        maintenance: false,
        sampledAtIso: nowIso,
      },
    ];

    const deps = defaultDeps(queueRoot);
    const placer = manifestCiPlacer({
      queueRoot,
      manifestPath: NodePath.join(root, "missing-ci-hosts.json"),
      deps: { runLocal: deps.run, homeDir, nowMs: () => fixedNowMs },
      discoverPeerLinkHosts: async () => ({ peers: makePeers() }),
      telemetry: {
        getNodesMap: () => ({
          // Mark local host heavily busy so PeerLink peers clearly win load balancing
          [NodeOS.hostname().replace(/[^A-Za-z0-9._-]+/g, "-") || "local"]: {
            host: { name: "local", cpus: 4, cpu_pct: 95, cpu_hist: [95], ts: nowIso },
            power: "ac",
          },
        }),
      },
    });

    // 1. Arch-agnostic job picks idle 16-core ARM PeerLink peer
    const generalPlacement = await placer({
      jobId: "job-1",
      decl: emptyDecl({ ciArch: [] }),
      services: [],
      activeLeases: [],
    });
    expect(generalPlacement.kind).toBe("remote");
    if (generalPlacement.kind === "remote") {
      expect(generalPlacement.host.peerEnvironmentId).toBe("env-arm-peer");
      expect(generalPlacement.note).toContain("[peer-link]");
    }

    // 2. x86_64-only job excludes ARM peer and selects x86_64 PeerLink peer (even when peer reports Node's "x64")
    expect(normalizeArch("x64")).toBe("x86_64");
    expect(normalizeArch("amd64")).toBe("x86_64");
    expect(normalizeArch("arm64")).toBe("aarch64");
    const x86Placement = await placer({
      jobId: "job-2",
      decl: emptyDecl({ ciArch: ["x86_64"] }),
      services: [],
      activeLeases: [],
    });
    expect(x86Placement.kind).toBe("remote");
    if (x86Placement.kind === "remote") {
      expect(x86Placement.host.peerEnvironmentId).toBe("env-x86-peer");
    }
    // Zero-config local host reporting Node's "x64" satisfies ship_ci_arch=x86_64
    const x64LocalPlacer = manifestCiPlacer({
      queueRoot,
      manifestPath: NodePath.join(root, "missing-ci-hosts.json"),
      deps: { runLocal: deps.run, homeDir, nowMs: () => fixedNowMs },
      localArch: "x64",
      discoverPeerLinkHosts: async () => ({ peers: [] }),
    });
    const x64LocalRes = await x64LocalPlacer({
      jobId: "job-2b",
      decl: emptyDecl({ ciArch: ["x86_64"], ciLocalOnly: true }),
      services: [],
      activeLeases: [],
    });
    expect(x64LocalRes.kind).toBe("local");

    // 3. ARM peer on battery is skipped automatically -> routes to x86 peer
    armPower = "battery";
    const batteryPlacement = await placer({
      jobId: "job-3",
      decl: emptyDecl({ ciArch: [] }),
      services: [],
      activeLeases: [],
    });
    expect(batteryPlacement.kind).toBe("remote");
    if (batteryPlacement.kind === "remote") {
      expect(batteryPlacement.host.peerEnvironmentId).toBe("env-x86-peer");
    }

    // 4. ARM peer under maintenance is excluded automatically -> routes to x86 peer
    armPower = "ac";
    armMaint = true;
    const maintPlacement = await placer({
      jobId: "job-4",
      decl: emptyDecl({ ciArch: [] }),
      services: [],
      activeLeases: [],
    });
    expect(maintPlacement.kind).toBe("remote");
    if (maintPlacement.kind === "remote") {
      expect(maintPlacement.host.peerEnvironmentId).toBe("env-x86-peer");
    }

    // 5. Physical-host deduplication skips PeerLink peer whose hostname matches an already-probed
    //    OR disabled (`hosts off` / maintenance) SSH host, normalizing user@host.domain forms.
    const overlay = buildPeerLinkHostOverlay({
      peers: makePeers(),
      existingHosts: [
        {
          name: "arm-ssh-alias",
          ssh: "ci@arm-box.example.com",
          role: "ci",
          data_root: "/data/Dev",
        },
      ],
      probedExistingHostNames: new Set(),
      disabledExistingHostNames: new Set(["arm-ssh-alias"]),
      localHostname: "controller-host",
    });
    expect(overlay.entries.map((e) => e.peerEnvironmentId)).toEqual(["env-x86-peer"]);

    // 6. PeerLink maintenance does NOT turn an unrelated unqualified job into a 60m wait:
    //    ARM peer is in maintenance, x86 peer lacks `docker`, job needs x86_64 + docker -> fast fail!
    const fastFailPlacer = manifestCiPlacer({
      queueRoot,
      manifestPath: NodePath.join(root, "missing-ci-hosts.json"),
      deps: { runLocal: deps.run, homeDir, nowMs: () => fixedNowMs },
      discoverPeerLinkHosts: async () => ({
        peers: [
          {
            ...makePeers()[0]!,
            maintenance: true,
          },
          {
            ...makePeers()[1]!,
            tools: { node: "24.0.0", __os: "linux", __arch: "x86_64" },
          },
        ],
      }),
      telemetry: {
        getNodesMap: () => ({
          [NodeOS.hostname().replace(/[^A-Za-z0-9._-]+/g, "-") || "local"]: {
            host: { name: "local", cpus: 4, cpu_pct: 10, cpu_hist: [10], ts: nowIso },
            power: "ac",
          },
        }),
      },
    });
    const unqualifiedPlacement = await fastFailPlacer({
      jobId: "job-5",
      decl: emptyDecl({ ciArch: ["x86_64"], ciTools: ["nonexistent-tool-xyz"] }),
      services: [],
      activeLeases: [],
    });
    expect(unqualifiedPlacement.kind).toBe("fail");

    // 7. When the ONLY matching peer is in maintenance, job waits with ci_hosts_maintenance (not unreachable)
    const maintWaitPlacer = manifestCiPlacer({
      queueRoot,
      manifestPath: NodePath.join(root, "missing-ci-hosts.json"),
      deps: { runLocal: deps.run, homeDir, nowMs: () => fixedNowMs },
      discoverPeerLinkHosts: async () => ({
        peers: [
          {
            ...makePeers()[0]!,
            arch: "aarch64",
            tools: { ...satisfyingTools, __os: "linux", __arch: "aarch64" },
            maintenance: true,
          },
        ],
      }),
    });
    const maintWait = await maintWaitPlacer({
      jobId: "job-6",
      decl: emptyDecl({ ciArch: ["aarch64"] }),
      services: [],
      activeLeases: [],
    });
    expect(maintWait.kind).toBe("wait");
    if (maintWait.kind === "wait") {
      expect(maintWait.reason).toContain("ci_hosts_maintenance");
    }

    // 8. readCiHostPreferences never inherits local host's weight for a PeerLink worker
    const prefDir = mkTempDir("sq-prefs-");
    NodeFS.writeFileSync(
      NodePath.join(prefDir, "client-settings.json"),
      JSON.stringify({
        loadBalancingEnabled: true,
        loadBalancingHostWeights: {
          "controller-host": 95,
          "arm-box": 25,
        },
      }),
    );
    const weights = readCiHostPreferences(
      [
        { name: "local-box", ssh: null, on: undefined },
        { name: "arm-box", ssh: null, peerEnvironmentId: "env-arm-peer", on: undefined },
        { name: "unlisted-peer", ssh: null, peerEnvironmentId: "env-other", on: undefined },
      ],
      { t3StateDir: prefDir, localHostname: "controller-host" },
    );
    expect(weights.get("local-box")).toBe(95);
    expect(weights.get("arm-box")).toBe(25);
    expect(weights.has("unlisted-peer")).toBe(false);

    // 9. Zero-config ARM host enforces ship_ci_arch=x86_64 even when zero peers are discovered or ciLocalOnly=true
    const zeroPeerPlacer = manifestCiPlacer({
      queueRoot,
      manifestPath: NodePath.join(root, "missing-ci-hosts.json"),
      deps: { runLocal: deps.run, homeDir, nowMs: () => fixedNowMs },
      localArch: "aarch64",
      discoverPeerLinkHosts: async () => ({ peers: [] }),
    });
    const zeroPeerFail = await zeroPeerPlacer({
      jobId: "job-7",
      decl: emptyDecl({ ciArch: ["x86_64"], ciLocalOnly: true }),
      services: [],
      activeLeases: [],
    });
    expect(zeroPeerFail.kind).toBe("fail");
    if (zeroPeerFail.kind === "fail") {
      expect(zeroPeerFail.reason).toContain("ci_host_wrong_arch");
    }
    const zeroPeerFailoverWait = await zeroPeerPlacer({
      jobId: "job-8",
      decl: emptyDecl({ ciArch: ["x86_64"] }),
      services: [],
      activeLeases: [],
      excludeHosts: ["peer-x86"],
    });
    expect(zeroPeerFailoverWait.kind).toBe("wait");
    if (zeroPeerFailoverWait.kind === "wait") {
      expect(zeroPeerFailoverWait.reason).toContain("ci_host_unreachable");
    }

    // 10. IPC-weighted ranking & bounded contention wait: avoid dumping onto a starved full 8-core
    //     low-IPC host when a 20-core host is busy, but dispatch once wait exceeds FULL_CONTENTION_WAIT_MS.
    const ipcManifest = {
      schema: 1 as const,
      hosts: [
        { name: "slow-8", ssh: "slow-8", role: "ci", data_root: "/data", ipc_factor: 0.45 },
        { name: "dev-16", ssh: null, role: "ci", data_root: "/data", ipc_factor: 0.85 },
        { name: "fast-20", ssh: "fast-20", role: "ci", data_root: "/data", ipc_factor: 0.7 },
      ],
      toolchain: {},
    };
    const ipcWeights = new Map([
      ["slow-8", 100],
      ["dev-16", 50],
      ["fast-20", 100],
    ]);
    const ipcRanked = selectRouteTarget({
      manifest: ipcManifest,
      queueRoot,
      candidates: [
        { name: "slow-8", kind: "remote", busy: 4, cores: 8, active: 0, limit: 4, ipcFactor: 0.45 },
        {
          name: "dev-16",
          kind: "local",
          busy: 16,
          cores: 16,
          active: 0,
          limit: 8,
          ipcFactor: 0.85,
        },
      ],
      hostWeights: ipcWeights,
    });
    expect(ipcRanked.kind).toBe("selected");
    if (ipcRanked.kind === "selected") {
      expect(ipcRanked.target.host).toBe("dev-16");
    }

    const contentionManifestPath = NodePath.join(root, "contention-ci-hosts.json");
    NodeFS.writeFileSync(
      contentionManifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "slow-8", ssh: "slow-8", role: "ci", data_root: "/data", ipc_factor: 0.45 },
          { name: "fast-20", ssh: "fast-20", role: "ci", data_root: "/data", ipc_factor: 0.7 },
        ],
        toolchain: {
          node: { version: ">=20.0.0", probe: "echo 24.0.0", install: null, base: true },
        },
      }),
    );
    let fastBusyPct = 95;
    let fastPower: "ac" | "battery" = "ac";
    const contentionPlacer = manifestCiPlacer({
      queueRoot,
      manifestPath: contentionManifestPath,
      hostWeights: new Map([
        ["slow-8", 100],
        ["fast-20", 100],
      ]),
      discoverPeerLinkHosts: async () => ({ peers: [] }),
      deps: {
        nowMs: () => fixedNowMs,
        homeDir,
        runLocal: async () => ({
          exitCode: 0,
          stdout: "__os\tlinux\n__arch\tx86_64\nnode\t24.0.0\n",
          stderr: "",
        }),
        runRemote: async () => ({
          exitCode: 0,
          stdout: "__os\tlinux\n__arch\tx86_64\nnode\t24.0.0\n",
          stderr: "",
        }),
      },
      telemetry: {
        getNodesMap: () => ({
          "slow-8": {
            host: { name: "slow-8", cpus: 8, cpu_pct: 50, cpu_hist: [50], ts: nowIso },
            power: "ac",
          },
          "fast-20": {
            host: {
              name: "fast-20",
              cpus: 20,
              cpu_pct: fastBusyPct,
              cpu_hist: [fastBusyPct],
              ts: nowIso,
            },
            power: fastPower,
          },
        }),
      },
    });
    // fast-20 has 10 active leases -> slow-8 wins full tie-break with budget=3c (eff 1.35c) -> wait!
    const contendedLeases = Array.from({ length: 10 }, (_, idx) => ({
      jobId: `a${idx}`,
      host: "fast-20",
      routedAtSec: Math.floor(fixedNowMs / 1000) - 10,
      ciDone: false,
    }));
    const waited = await contentionPlacer({
      jobId: "job-9",
      decl: emptyDecl({ ciArch: ["x86_64"] }),
      services: [],
      activeLeases: contendedLeases,
      waitElapsedMs: 0,
    });
    expect(waited.kind).toBe("wait");
    if (waited.kind === "wait") {
      expect(waited.reason).toContain("ci_hosts_contended");
      expect(waited.reason).toContain("waiting_for=fast-20");
    }
    // Even when fast-20 itself is selected while saturated (budget=2c), wait briefly instead of thrashing
    const saturatedFastWait = await contentionPlacer({
      jobId: "job-9b",
      decl: emptyDecl({ ciArch: ["x86_64"] }),
      services: [],
      activeLeases: contendedLeases.slice(0, 3),
      waitElapsedMs: 0,
    });
    expect(saturatedFastWait.kind).toBe("wait");
    if (saturatedFastWait.kind === "wait") {
      expect(saturatedFastWait.reason).toContain("ci_hosts_contended");
    }
    // Past FULL_CONTENTION_WAIT_MS -> dispatches immediately onto slow-8 without starving
    const fallbackAfterCap = await contentionPlacer({
      jobId: "job-10",
      decl: emptyDecl({ ciArch: ["x86_64"] }),
      services: [],
      activeLeases: contendedLeases,
      waitElapsedMs: FULL_CONTENTION_WAIT_MS,
    });
    expect(fallbackAfterCap.kind).toBe("remote");
    if (fallbackAfterCap.kind === "remote") {
      expect(fallbackAfterCap.host.name).toBe("slow-8");
    }
    // If fast-20 is on battery -> never waits for a battery host
    fastPower = "battery";
    const noWaitOnBattery = await contentionPlacer({
      jobId: "job-11",
      decl: emptyDecl({ ciArch: ["x86_64"] }),
      services: [],
      activeLeases: contendedLeases,
      waitElapsedMs: 0,
    });
    expect(noWaitOnBattery.kind).toBe("remote");
    // Once fast-20 frees up -> routes immediately to fast-20
    fastPower = "ac";
    fastBusyPct = 5;
    const fastFreed = await contentionPlacer({
      jobId: "job-12",
      decl: emptyDecl({ ciArch: ["x86_64"] }),
      services: [],
      activeLeases: [],
      waitElapsedMs: 15_000,
    });
    expect(fastFreed.kind).toBe("remote");
    if (fastFreed.kind === "remote") {
      expect(fastFreed.host.name).toBe("fast-20");
    }

    // 11. HOST_LOAD_SH outputs valid "BUSY CORES BATTERY" under POSIX sh
    const loadSample = await deps.run({ command: "sh", args: ["-c", HOST_LOAD_SH], cwd: root });
    expect(loadSample.exitCode).toBe(0);
    const [loadVal, coreVal, battVal] = loadSample.stdout.trim().split(/\s+/);
    expect(Number.isFinite(Number(loadVal))).toBe(true);
    expect(Number.isInteger(Number(coreVal)) && Number(coreVal) >= 1).toBe(true);
    expect(battVal === "0" || battVal === "1").toBe(true);

    // 12. Existing ci-hosts.json with out-of-range ipc_factor fails closed (never synthesizes default 1.0)
    const badManifestPath = NodePath.join(root, "bad-ipc-ci-hosts.json");
    NodeFS.writeFileSync(
      badManifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: "bad-host", ssh: null, role: "ci", data_root: "/data", ipc_factor: 99 }],
        toolchain: {},
      }),
    );
    const badManifestPlacer = manifestCiPlacer({
      queueRoot,
      manifestPath: badManifestPath,
      deps: { runLocal: deps.run, homeDir, nowMs: () => fixedNowMs },
      discoverPeerLinkHosts: async () => ({ peers: makePeers() }),
    });
    const badManifestRes = await badManifestPlacer({
      jobId: "job-13",
      decl: emptyDecl({ ciArch: [] }),
      services: [],
      activeLeases: [],
    });
    expect(badManifestRes.kind).toBe("fail");
    if (badManifestRes.kind === "fail") {
      expect(badManifestRes.reason).toContain("ipc_factor");
    }
  });

  it("rejects PeerLink ran results with missing, unknown, or malformed step events instead of recording a false pass", async () => {
    const root = mkTempDir("sq-peer-incomplete-");
    const queueRoot = NodePath.join(root, "queue");
    const worktree = NodePath.join(root, "wt");
    NodeFS.mkdirSync(queueRoot, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(worktree, "scripts"), { recursive: true });
    runGit(worktree, ["init", "-b", "main"]);
    NodeFS.writeFileSync(
      NodePath.join(worktree, "scripts", "ci.sh"),
      "#!/usr/bin/env bash\necho ok\n",
      {
        mode: 0o755,
      },
    );
    runGit(worktree, ["add", "."]);
    runGit(worktree, ["commit", "-m", "base"]);
    const baseSha = runGit(worktree, ["rev-parse", "HEAD"]);
    const deps = defaultDeps(queueRoot);

    let mockIdx = 0;
    const runWithMockEvents = async (lines: ReadonlyArray<string>) => {
      mockIdx += 1;
      const sockPath = NodePath.join(root, `mock-${mockIdx}.sock`);
      const server = NodeNet.createServer((conn) => {
        conn.once("data", () => {
          for (const line of lines) {
            conn.write(`${JSON.stringify({ type: "stdout", text: `${line}\n` })}\n`);
          }
          conn.end(`${JSON.stringify({ type: "exit", code: 0 })}\n`);
        });
      });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      try {
        return await runPeerLinkCi({
          host: {
            name: "mock-peer",
            ssh: null,
            peerEnvironmentId: "env-mock-peer",
            role: "ci",
            data_root: root,
          },
          decl: emptyDecl({ repo: "demo-repo", ghRepo: "acme/demo-repo" }),
          ctx: {
            jobId: "job-mock-1",
            repo: "demo-repo",
            primary: worktree,
            worktree,
            branch: "feat/x",
            baseRef: "origin/main",
            baseSha,
            ontoSha: baseSha,
            tipSha: baseSha,
            ghRepo: "acme/demo-repo",
            queueRoot,
            stepTree: worktree,
            dataRoot: root,
          },
          body: "",
          steps: [
            {
              name: "ship_ci",
              cmdline: "scripts/ci.sh",
              withholdSecrets: false,
              timeoutMs: 60_000,
            },
          ],
          secrets: {},
          run: deps.run,
          log: () => {},
          onStep: () => true,
          socketPath: sockPath,
          env: { ...process.env, HOST_GUARDS_TEST: "1" },
          allowTestOverride: true,
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };

    // Missing step event before `ran` -> fails closed as infra (never false pass)
    const missingStep = await runWithMockEvents([JSON.stringify({ type: "result", kind: "ran" })]);
    expect(missingStep.kind).toBe("infra");
    if (missingStep.kind === "infra") {
      expect(missingStep.detail).toContain("incomplete step results");
    }

    // Unknown step name before `ran` -> fails closed as infra
    const unknownStep = await runWithMockEvents([
      JSON.stringify({
        type: "step",
        name: "wrong_step",
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 1,
      }),
      JSON.stringify({ type: "result", kind: "ran" }),
    ]);
    expect(unknownStep.kind).toBe("infra");
    if (unknownStep.kind === "infra") {
      expect(unknownStep.detail).toContain("unexpected step event");
    }

    // Malformed step event (missing durationMs) -> fails closed as infra
    const malformedStep = await runWithMockEvents([
      JSON.stringify({ type: "step", name: "ship_ci", exitCode: 0, stdout: "", stderr: "" }),
      JSON.stringify({ type: "result", kind: "ran" }),
    ]);
    expect(malformedStep.kind).toBe("infra");
    if (malformedStep.kind === "infra") {
      expect(malformedStep.detail).toContain("malformed step event");
    }
  });

  it("bootstraps missing SSH worker repo via git init when clone fails, and fails over from an unreachable PeerLink host to local fallback", async () => {
    const root = mkTempDir("sq-ssh-bootstrap-failover-");
    const queueRoot = NodePath.join(root, "queue");
    const remoteHome = NodePath.join(root, "remote-home");
    const worktree = NodePath.join(root, "wt");
    NodeFS.mkdirSync(queueRoot, { recursive: true });
    NodeFS.mkdirSync(remoteHome, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(worktree, "scripts"), { recursive: true });
    runGit(worktree, ["init", "-b", "main"]);
    NodeFS.writeFileSync(
      NodePath.join(worktree, "scripts", "ci.sh"),
      "#!/usr/bin/env bash\necho ok\n",
      {
        mode: 0o755,
      },
    );
    runGit(worktree, ["add", "."]);
    runGit(worktree, ["commit", "-m", "base"]);
    const baseSha = runGit(worktree, ["rev-parse", "HEAD"]);

    // Verify SSH ensureCloneScript falls through to git init bootstrap when clone fails on missing repo
    const deps = defaultDeps(queueRoot);
    const remoteCommands: string[] = [];
    const sshRes = await runRemoteCi({
      host: {
        name: "ssh-worker",
        ssh: "worker-alias",
        role: "ci",
        data_root: NodePath.join(root, "data"),
      },
      decl: emptyDecl({ repo: "private-demo", ghRepo: "acme/private-demo" }),
      ctx: {
        jobId: "job-ssh-boot",
        repo: "private-demo",
        primary: worktree,
        worktree,
        branch: "feat/boot",
        baseRef: "origin/main",
        baseSha,
        ontoSha: baseSha,
        tipSha: baseSha,
        ghRepo: "acme/private-demo",
        queueRoot,
        stepTree: worktree,
        dataRoot: NodePath.join(root, "data"),
      },
      body: "",
      steps: [],
      secrets: {},
      run: async (cmd) => {
        if (cmd.command === "git" && cmd.args.includes("push")) {
          // Stop cleanly right after verifying ensureCloneScript bootstrapped the repo!
          return { exitCode: 1, stdout: "", stderr: "mock push stop" };
        }
        return deps.run(cmd);
      },
      runRemote: async (_alias, script) => {
        remoteCommands.push(script);
        if (remoteCommands.length === 1) {
          // Execute ensureCloneScript locally in an isolated remoteHome with a stub PATH where git clone fails and gh is absent
          const fakeBin = NodePath.join(root, "fake-bin");
          const realGit = NodeChildProcess.execFileSync("which", ["git"], {
            encoding: "utf8",
          }).trim();
          NodeFS.mkdirSync(fakeBin, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(fakeBin, "git"),
            `#!/usr/bin/env bash\nfor a in "$@"; do if [ "$a" = "clone" ]; then exit 128; fi; done\nexec ${JSON.stringify(realGit)} "$@"\n`,
            { mode: 0o755 },
          );
          return deps.run({
            command: "bash",
            args: ["-c", script],
            cwd: remoteHome,
            env: {
              HOME: remoteHome,
              PATH: `${fakeBin}:/usr/bin:/bin`,
            },
          });
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      log: () => {},
      onStep: () => true,
      nowMs: () => Date.UTC(2026, 11, 20, 12, 0, 0),
    });
    expect(sshRes.kind).toBe("infra");
    expect(remoteCommands[0]).toContain("http.lowSpeedLimit=1024");
    const bootstrappedDir = NodePath.join(remoteHome, "Dev", "private-demo");
    expect(NodeFS.existsSync(NodePath.join(bootstrappedDir, ".git"))).toBe(true);
    expect(runGit(bootstrappedDir, ["remote", "get-url", "origin"])).toBe(
      "https://github.com/acme/private-demo.git",
    );

    // Verify runRemoteCiWithFailover fails over cleanly from an unreachable PeerLink host to local fallback
    const { record: job } = createJob(
      queueRoot,
      {
        repo: "acme/private-demo",
        primary: worktree,
        worktree,
        branch: "feat/boot",
        base_branch: "main",
        remote: "origin",
        title: "test",
        head_sha: baseSha,
      },
      "Closes #1\n",
      { now: () => "2026-12-20T12:00:00.000Z" },
    );
    const failoverLogs: string[] = [];
    const decl = emptyDecl({ repo: "private-demo", ghRepo: "acme/private-demo" });
    const failoverRes = await runRemoteCiWithFailover({
      deps: {
        ...deps,
        ciPlacer: async ({ excludeHosts }) => {
          expect(excludeHosts).toContain("dead-peer");
          return {
            kind: "local",
            host: "local",
            dataRoot: NodePath.join(root, "data"),
            note: "falling back to local",
          };
        },
      },
      job,
      decl,
      effectiveDecl: decl,
      initialHost: {
        name: "dead-peer",
        ssh: null,
        peerEnvironmentId: "env-dead-peer",
        role: "ci",
        data_root: NodePath.join(root, "data"),
      },
      ctx: {
        jobId: job.id,
        repo: "private-demo",
        primary: worktree,
        worktree,
        branch: "feat/boot",
        baseRef: "origin/main",
        baseSha,
        ontoSha: baseSha,
        tipSha: baseSha,
        ghRepo: "acme/private-demo",
        queueRoot,
        stepTree: worktree,
        dataRoot: NodePath.join(root, "data"),
      },
      steps: [
        { name: "ship_ci", cmdline: "scripts/ci.sh", withholdSecrets: false, timeoutMs: 5_000 },
      ],
      secrets: {},
      services: null,
      serviceNames: [],
      body: "",
      log: (t) => failoverLogs.push(t),
      cancelled: () => false,
      record: () => true,
      serviceTiming: () => () => {},
      activeLeases: () => [],
      updateLease: () => true,
      ciServicesHeader: "services:",
    });
    expect(failoverRes.kind).toBe("local");
    expect(failoverLogs.some((l) => l.includes("dead-peer unavailable"))).toBe(true);
  });
});
