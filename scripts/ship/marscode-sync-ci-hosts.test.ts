// oxlint-disable effecttsgo/node-builtin-import -- Tests for marscode-sync remote CI host payload planning and execution.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  CI_HOSTS_TARGET_ID,
  formatCiHostsDryRunLines,
  loadCiHostsForSync,
  matchesCiHostPayloadSource,
  matchesCiHostToolchainSource,
  parseCiHostsConfig,
  planCiHostsSync,
  runCiHostsSync,
} from "./marscode-sync-ci-hosts.ts";
import { emptySyncState, parseSyncState, planSync } from "./marscode-sync-plan.ts";

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "marscode-sync-ci-hosts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("marscode-sync-ci-hosts", () => {
  it("parses local and remote hosts from ci-hosts.json and deduplicates by name", () => {
    const hosts = parseCiHostsConfig(
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "local", ssh: null },
          { name: "worker-a", ssh: "worker-a-ssh" },
          { name: "worker-a", ssh: "worker-a-dup" },
          { name: "worker-b", ssh: "worker-b-ssh" },
          { name: "invalid-ssh", ssh: "" },
        ],
      }),
    );
    expect(hosts).toEqual([
      { name: "local", ssh: null },
      { name: "worker-a", ssh: "worker-a-ssh" },
      { name: "worker-b", ssh: "worker-b-ssh" },
    ]);
    expect(
      formatCiHostsDryRunLines([
        {
          host: { name: "local", ssh: null },
          decision: { action: "build", reason: "initial", sinceSha: null },
          reconcileTools: true,
        },
        {
          host: { name: "worker-a", ssh: "worker-a-ssh" },
          decision: { action: "skip", reason: "unchanged" },
        },
      ]),
    ).toEqual([
      "[dry-run] ci-host local (local): sync+reconcile-tools (initial)",
      "[dry-run] ci-host worker-a (worker-a-ssh): skip (unchanged)",
    ]);
  });

  it("diff-gates CI host sync on playbook, runlog, host-guards, and infra/ci-host paths, reconciling tools on infra/ci-host changes", () => {
    expect(matchesCiHostPayloadSource("packages/playbook/src/checks.ts")).toBe(true);
    expect(matchesCiHostPayloadSource("packages/runlog/src/cli.ts")).toBe(true);
    expect(matchesCiHostPayloadSource("packages/host-guards/src/hook.ts")).toBe(true);
    expect(matchesCiHostPayloadSource("infra/ci-host/ci-marscode-cli.sh")).toBe(true);
    expect(matchesCiHostPayloadSource("apps/marketing/index.html")).toBe(false);
    expect(matchesCiHostPayloadSource("apps/web/src/App.tsx")).toBe(false);
    expect(matchesCiHostToolchainSource("infra/ci-host/ci-hosts.json")).toBe(true);
    expect(matchesCiHostToolchainSource("infra/ci-host/ci-fleet-tools.sh")).toBe(true);
    expect(matchesCiHostToolchainSource("packages/playbook/src/checks.ts")).toBe(false);

    const hosts = [
      { name: "worker-a", ssh: "worker-a-ssh" },
      { name: "worker-b", ssh: "worker-b-ssh" },
    ];
    const plan = planCiHostsSync({
      state: { ...emptySyncState(), ciHosts: { "worker-a": "sha-1" } },
      hosts,
      only: null,
      skipCiHosts: false,
      force: false,
      getChanged: () => ["apps/web/src/App.tsx"],
    });
    expect(
      plan.hosts.map((h) => [h.host.name, h.decision.action, h.decision.reason, h.reconcileTools]),
    ).toEqual([
      ["worker-a", "skip", "unchanged", undefined],
      ["worker-b", "build", "initial", true],
    ]);
    expect(plan.anyHostToSync).toBe(true);

    const toolPlan = planCiHostsSync({
      state: { ...emptySyncState(), ciHosts: { local: "sha-1", "worker-a": "sha-1" } },
      hosts: [
        { name: "local", ssh: null },
        { name: "worker-a", ssh: "worker-a-ssh" },
      ],
      only: null,
      skipCiHosts: false,
      force: false,
      getChanged: () => ["infra/ci-host/ci-hosts.json"],
    });
    expect(toolPlan.hosts.every((h) => h.decision.action === "build" && h.reconcileTools)).toBe(
      true,
    );
    const seenArgs: Array<ReadonlyArray<string>> = [];
    const seenTimeouts: number[] = [];
    runCiHostsSync({
      planned: toolPlan.hosts,
      shipQueueBin: "/bin/ship-queue",
      primary: "/repo",
      headSha: "abcdef1234567890",
      env: {},
      log: () => {},
      warn: () => {},
      onHostSynced: () => {},
      runCmd: (_cmd, args, opts) => {
        seenArgs.push(args);
        seenTimeouts.push(opts.timeoutMs);
        return { status: 0, stdout: "ok", stderr: "" };
      },
    });
    expect(seenArgs).toHaveLength(2);
    expect(seenTimeouts).toEqual([5 * 60_000, 5 * 60_000]);
    for (const args of seenArgs) {
      expect(args).toContain("--reconcile-tools");
      expect(args).toContain("--wait-idle-ms");
      expect(args[args.indexOf("--wait-idle-ms") + 1]).toBe("45000");
      expect(args).not.toContain("--reconcile-marscode");
    }
  });

  it("integrates with planSync and parseSyncState round-trip", () => {
    const parsed = parseSyncState(
      JSON.stringify({ version: 1, targets: {}, ciHosts: { "worker-a": "sha-1" } }),
    );
    expect(parsed.ciHosts).toEqual({ "worker-a": "sha-1" });

    const plan = planSync({
      headSha: "sha-2",
      state: parsed,
      existingBinaries: new Set([
        "ship-queue",
        "playbook",
        "runlog",
        "fleet",
        "surface",
        "marscode-guard",
        "marscode-host-guard",
      ]),
      appImageExists: true,
      hasNodeModules: true,
      jobsBehind: 0,
      force: false,
      skipApp: true,
      skipFleet: true,
      ciHosts: [{ name: "worker-a", ssh: "worker-a-ssh" }],
      only: new Set([CI_HOSTS_TARGET_ID]),
      desktopHost: { eligible: false, reason: "test" },
      listChangedFiles: () => ["packages/playbook/src/cli.ts"],
    });
    expect(plan.ciHosts.anyHostToSync).toBe(true);
    expect(plan.ciHosts.hosts[0]?.decision).toMatchObject({ action: "build", reason: "changed" });
  });

  it("isolates per-host failures and only persists synced hosts", () => {
    const synced: Array<[string, string]> = [];
    const logs: string[] = [];
    const warnings: string[] = [];
    const planned = [
      {
        host: { name: "local", ssh: null },
        decision: { action: "build" as const, reason: "initial" as const, sinceSha: null },
      },
      {
        host: { name: "worker-a", ssh: "worker-a-ssh" },
        decision: { action: "build" as const, reason: "changed" as const, sinceSha: "sha-1" },
      },
      {
        host: { name: "worker-b", ssh: "worker-b-ssh" },
        decision: { action: "build" as const, reason: "initial" as const, sinceSha: null },
      },
    ];
    const results = runCiHostsSync({
      planned,
      shipQueueBin: "/bin/ship-queue",
      primary: "/repo",
      headSha: "abcdef1234567890",
      env: {},
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
      onHostSynced: (h, s) => synced.push([h, s]),
      runCmd: (_cmd, args) => {
        if (args.includes("local")) {
          expect(args).not.toContain("--reconcile-marscode");
          return { status: 0, stdout: "synced local", stderr: "" };
        }
        expect(args).toContain("--reconcile-marscode");
        if (args.includes("worker-a")) {
          return { status: 1, stdout: "", stderr: "ssh timeout" };
        }
        return { status: 0, stdout: "synced worker-b", stderr: "" };
      },
    });
    expect(results).toEqual([
      { host: "local", ok: true },
      { host: "worker-a", ok: false, detail: "ssh timeout" },
      { host: "worker-b", ok: true },
    ]);
    expect(synced).toEqual([
      ["local", "abcdef1234567890"],
      ["worker-b", "abcdef1234567890"],
    ]);
    expect(warnings.join("\n")).toContain("worker-a");
    expect(logs.join("\n")).toContain("synced CI host local");
    expect(logs.join("\n")).toContain("synced CI host worker-b");
  });

  it("returns empty array when ci-hosts.json is missing and warns on malformed config", () => {
    const dir = mkTempDir();
    const warnings: string[] = [];
    expect(
      loadCiHostsForSync({
        configPath: NodePath.join(dir, "missing.json"),
        skipCiHosts: false,
        warn: (m) => warnings.push(m),
      }),
    ).toEqual([]);
    expect(warnings).toEqual([]);

    const bad = NodePath.join(dir, "bad.json");
    NodeFS.writeFileSync(bad, "{bad json", "utf8");
    expect(
      loadCiHostsForSync({
        configPath: bad,
        skipCiHosts: false,
        warn: (m) => warnings.push(m),
      }),
    ).toEqual([]);
    expect(warnings.length).toBe(1);
  });

  it("advances unchanged hosts to headSha while leaving failed hosts behind", () => {
    const hosts = [
      { name: "worker-a", ssh: "worker-a-ssh" },
      { name: "worker-b", ssh: "worker-b-ssh" },
    ];
    const plan = planCiHostsSync({
      state: { ...emptySyncState(), ciHosts: { "worker-a": "sha-1" } },
      hosts,
      only: null,
      skipCiHosts: false,
      force: false,
      getChanged: () => ["apps/marketing/index.html"],
    });
    const nextCiHosts: Record<string, string> = { "worker-a": "sha-1" };
    runCiHostsSync({
      planned: plan.hosts,
      shipQueueBin: "/bin/ship-queue",
      primary: "/repo",
      headSha: "sha-2",
      env: {},
      log: () => {},
      warn: () => {},
      onHostSynced: (h, s) => {
        nextCiHosts[h] = s;
      },
      runCmd: () => ({ status: 1, stdout: "", stderr: "unreachable" }),
    });
    for (const entry of plan.hosts) {
      if (entry.decision.action === "skip" && entry.decision.reason === "unchanged") {
        nextCiHosts[entry.host.name] = "sha-2";
      }
    }
    expect(nextCiHosts).toEqual({ "worker-a": "sha-2" });
  });
});
