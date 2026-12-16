// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { gitCannotAnswer, realGitTracksFiles } from "../ReaperRulePathChecks.testkit.ts";
import { buildStorageManifest } from "../StorageManifest.ts";
import {
  ephemeralRootsFromEntries,
  sweepApprovedPolicy,
  sweepEphemeralRoots,
} from "./ReaperEphemeralSweep.ts";
import {
  inside,
  manifestHistoryRoots,
  PathGuard,
  reapableEphemeralEntries,
  safeReapRoot,
} from "./ReaperPathGuard.ts";
import { scanProcessPaths } from "./ReaperProcPaths.ts";
import { sweepHost } from "./ReaperHostSweep.ts";
import {
  isMktempName,
  sweepDevExhaust,
  sweepTmpRoots,
  tmpCandidateRoots,
  type SweepContext,
} from "./ReaperTempSweep.ts";
import { diskBytes, gitDataIn, inspectTree } from "./ReaperTreeOps.ts";

const NOW_MS = Date.parse("2030-06-01T00:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const uid = process.getuid!();
const platform = HostProcess.Platform.defaultValue();
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function tempDir(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeAged(file: string, ageMs: number, contents = "x"): void {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, contents);
  age(file, ageMs);
}

function age(target: string, ageMs: number): void {
  const seconds = (NOW_MS - ageMs) / 1000;
  NodeFS.utimesSync(target, seconds, seconds);
}

function bareRepo(dir: string): void {
  for (const sub of ["objects/pack", "refs/heads"]) {
    NodeFS.mkdirSync(NodePath.join(dir, sub), { recursive: true });
  }
  NodeFS.writeFileSync(NodePath.join(dir, "HEAD"), "ref: refs/heads/main\n");
}

/** Every entry below dir aged, deepest first, so only git data can keep a folder. */
function ageTree(dir: string, ageMs: number): void {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const child = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) ageTree(child, ageMs);
    age(child, ageMs);
  }
}

const ctx = (guard: PathGuard, dryRun = false): SweepContext => ({
  uid,
  nowMs: NOW_MS,
  guard,
  dryRun,
  log: () => undefined,
});

describe.skipIf(platform !== "linux" && platform !== "darwin")("reaper sweeps", () => {
  it("sweeps stale ephemeral manifest roots and never touches history roots", async () => {
    const home = tempDir("t3-reaper-home-");
    const manifest = buildStorageManifest({
      baseDir: NodePath.join(home, ".t3"),
      stateDir: NodePath.join(home, ".t3", "userdata"),
      worktreesDir: NodePath.join(home, ".t3", "worktrees"),
      dbPath: NodePath.join(home, ".t3", "userdata", "statev2.sqlite"),
      attachmentsDir: NodePath.join(home, ".t3", "userdata", "attachments"),
      logsDir: NodePath.join(home, ".t3", "userdata", "logs"),
      browserArtifactsDir: NodePath.join(home, ".t3", "userdata", "browser-artifacts"),
      homeDir: home,
      env: {},
      now: "2030-06-01T00:00:00.000Z",
    });
    const staleTmp = NodePath.join(home, ".codex", "tmp", "git-old", "index");
    const freshTmp = NodePath.join(home, ".codex", "tmp", "git-new", "index");
    const staleSnapshot = NodePath.join(home, ".claude", "shell-snapshots", "snapshot-old.sh");
    const oldSession = NodePath.join(
      home,
      ".codex",
      "sessions",
      "2030",
      "01",
      "01",
      "rollout-a.jsonl",
    );
    const oldTranscript = NodePath.join(home, ".claude", "projects", "-slug", "a.jsonl");
    writeAged(staleTmp, 3 * DAY);
    age(NodePath.dirname(staleTmp), 3 * DAY);
    writeAged(freshTmp, HOUR);
    writeAged(staleSnapshot, 30 * DAY);
    writeAged(oldSession, 400 * DAY);
    writeAged(oldTranscript, 400 * DAY);
    const historyRoots = await manifestHistoryRoots(manifest);

    const totals = await sweepEphemeralRoots(
      ephemeralRootsFromEntries(reapableEphemeralEntries(manifest)),
      { ...ctx(new PathGuard(historyRoots)), homeDir: home, historyRoots },
    );

    expect(totals.removed).toBe(2);
    expect(NodeFS.existsSync(NodePath.dirname(staleTmp))).toBe(false);
    expect(NodeFS.existsSync(staleSnapshot)).toBe(false);
    expect(NodeFS.existsSync(freshTmp)).toBe(true);
    expect(NodeFS.readFileSync(oldSession, "utf8")).toBe("x");
    expect(NodeFS.readFileSync(oldTranscript, "utf8")).toBe("x");
  });

  it("skips an ephemeral root that lies inside a history root", async () => {
    const home = tempDir("t3-reaper-nested-");
    const history = NodePath.join(home, "agent", "sessions");
    const nested = NodePath.join(history, "cache");
    const victim = NodePath.join(nested, "transcript.jsonl");
    writeAged(victim, 30 * DAY);

    const totals = await sweepEphemeralRoots([{ path: nested, maxAgeHours: 1, label: "cache" }], {
      ...ctx(new PathGuard([history])),
      homeDir: home,
      historyRoots: [history],
    });

    expect(totals.removed).toBe(0);
    expect(NodeFS.existsSync(victim)).toBe(true);
  });

  it("refuses a stale temp folder while a live process holds a unix socket in it", async () => {
    const root = tempDir("t3-reaper-tmp-");
    const socketDir = NodePath.join(root, "com.example.App.abc123");
    const staleDir = NodePath.join(root, "playwright-old");
    NodeFS.mkdirSync(socketDir);
    writeAged(NodePath.join(staleDir, "trace.zip"), 3 * DAY);
    age(staleDir, 3 * DAY);
    const socketPath = NodePath.join(socketDir, "SingletonSocket");
    const server = NodeNet.createServer();
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    age(socketPath, 3 * DAY);
    age(socketDir, 3 * DAY);

    // Other processes on this host may sit in /tmp itself; keep only what this test holds.
    const liveUnder = async () =>
      [...((await scanProcessPaths({ uid, platform }))?.paths ?? [])].filter((p) =>
        inside(p, root),
      );
    const live = await liveUnder();
    expect(live).toContain(socketPath);
    const held = await sweepTmpRoots([root], ctx(new PathGuard(live)));

    expect(held.skippedActive).toBe(1);
    expect(held.dirs).toBe(1);
    expect(NodeFS.existsSync(socketPath)).toBe(true);
    expect(NodeFS.existsSync(staleDir)).toBe(false);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    NodeFS.rmSync(socketPath, { force: true });
    age(socketDir, 3 * DAY);
    const released = await sweepTmpRoots([root], ctx(new PathGuard(await liveUnder())));
    expect(released.dirs).toBe(1);
    expect(NodeFS.existsSync(socketDir)).toBe(false);
  });

  it("removes only stale no-git exhaust under /data/Dev-style repo folders", async () => {
    const devRoot = tempDir("t3-reaper-dev-");
    const repo = NodePath.join(devRoot, "app");
    const stale = NodePath.join(repo, "scratch-run");
    const withGit = NodePath.join(repo, "audit-wt");
    const recent = NodePath.join(repo, "bench-today");
    const shared = NodePath.join(repo, "tools");
    const evidenceRun = NodePath.join(repo, "evidence", "run-1");
    const mktemp = NodePath.join(repo, "tmp.Ab12Cd");
    const golden = NodePath.join(repo, "fixtures.golden");
    writeAged(NodePath.join(stale, "out.log"), 10 * DAY);
    writeAged(NodePath.join(withGit, ".git", "HEAD"), 10 * DAY);
    writeAged(NodePath.join(recent, "out.log"), HOUR);
    writeAged(NodePath.join(shared, "bin"), 30 * DAY);
    writeAged(NodePath.join(evidenceRun, "shot.png"), 10 * DAY);
    writeAged(NodePath.join(mktemp, "f"), 2 * DAY);
    writeAged(NodePath.join(golden, "f"), 30 * DAY);
    for (const dir of [
      stale,
      withGit,
      NodePath.join(withGit, ".git"),
      shared,
      evidenceRun,
      mktemp,
      golden,
    ]) {
      age(dir, 10 * DAY);
    }

    const removed = await sweepDevExhaust(devRoot, ctx(new PathGuard([])));

    expect(removed).toBe(3);
    expect(NodeFS.existsSync(stale)).toBe(false);
    expect(NodeFS.existsSync(evidenceRun)).toBe(false);
    expect(NodeFS.existsSync(mktemp)).toBe(false);
    expect(NodeFS.existsSync(withGit)).toBe(true);
    expect(NodeFS.existsSync(recent)).toBe(true);
    expect(NodeFS.existsSync(shared)).toBe(true);
    expect(NodeFS.existsSync(golden)).toBe(true);
  });

  it("keeps stale clones and bare mirrors in temp roots and exhaust dirs", async () => {
    const root = tempDir("t3-reaper-tmpgit-");
    writeAged(NodePath.join(root, "clone-old", ".git", "HEAD"), DAY, "ref: refs/heads/main\n");
    writeAged(NodePath.join(root, "clone-old", "src", "main.c"), DAY);
    bareRepo(NodePath.join(root, "mirror-old"));
    writeAged(NodePath.join(root, "build-old", "out.o"), DAY);
    writeAged(NodePath.join(root, "stale.log"), DAY);
    ageTree(root, 3 * DAY);
    const devRoot = tempDir("t3-reaper-devgit-");
    const repo = NodePath.join(devRoot, "app");
    bareRepo(NodePath.join(repo, "scratch-mirror"));
    NodeFS.mkdirSync(NodePath.join(repo, "audit.git", "objects"), { recursive: true });
    writeAged(NodePath.join(repo, "bench-old", "out.log"), DAY);
    ageTree(devRoot, 10 * DAY);
    const logs: string[] = [];
    const sweep = { ...ctx(new PathGuard([])), log: (line: string) => void logs.push(line) };

    const tmp = await sweepTmpRoots([root], sweep);
    const exhaust = await sweepDevExhaust(devRoot, sweep);

    expect(NodeFS.readdirSync(root).toSorted()).toEqual(["clone-old", "mirror-old"]);
    expect([tmp.dirs, tmp.files]).toEqual([1, 1]);
    expect(NodeFS.existsSync(NodePath.join(root, "mirror-old", "objects", "pack"))).toBe(true);
    expect(exhaust).toBe(1);
    expect(NodeFS.readdirSync(repo).toSorted()).toEqual(["audit.git", "scratch-mirror"]);
    expect(logs.filter((line) => line.includes("Kept stale"))).toHaveLength(4);
  });

  it("skips a temp root that is itself a bare repository and still sweeps a plain one", async () => {
    const devRoot = tempDir("t3-reaper-baretmp-");
    const bareTmp = NodePath.join(devRoot, "mirrors", "tmp");
    NodeChildProcess.execFileSync("git", ["init", "--bare", "-q", bareTmp]);
    const plainTmp = NodePath.join(devRoot, "app", "tmp");
    writeAged(NodePath.join(plainTmp, "stale.log"), 3 * DAY);
    ageTree(devRoot, 3 * DAY);
    const before = NodeFS.readdirSync(bareTmp).toSorted();
    expect(before).toEqual(expect.arrayContaining(["HEAD", "objects", "refs"]));
    const logs: string[] = [];
    const sweep = { ...ctx(new PathGuard([])), log: (line: string) => void logs.push(line) };
    const roots = (await tmpCandidateRoots(platform, {}, devRoot)).filter((r) =>
      inside(r, devRoot),
    );
    expect(roots).toEqual([plainTmp, bareTmp]);

    const result = await sweepTmpRoots(roots, sweep);

    expect(NodeFS.readdirSync(bareTmp).toSorted()).toEqual(before);
    expect(NodeFS.existsSync(NodePath.join(plainTmp, "stale.log"))).toBe(false);
    expect(result.roots).toEqual([plainTmp]);
    expect([result.dirs, result.files]).toEqual([0, 1]);
    expect(logs).toContain(
      `  Skipped temp root ${bareTmp}: it holds bare git repository ${bareTmp}`,
    );
  });

  it("treats a bare repository with linked objects or refs as git data", async () => {
    const devRoot = tempDir("t3-reaper-barelinks-");
    const store = NodePath.join(devRoot, "store");
    NodeChildProcess.execFileSync("git", ["init", "--bare", "-q", store]);
    const linkedTmp = NodePath.join(devRoot, "mirrors", "tmp");
    NodeFS.mkdirSync(linkedTmp, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(linkedTmp, "HEAD"), "ref: refs/heads/main\n");
    NodeFS.symlinkSync(NodePath.join(store, "refs"), NodePath.join(linkedTmp, "refs"));
    NodeFS.symlinkSync(NodePath.join(store, "objects"), NodePath.join(linkedTmp, "objects"));
    ageTree(devRoot, 3 * DAY);
    const before = NodeFS.readdirSync(linkedTmp).toSorted();
    const sweep = { ...ctx(new PathGuard([])), log: () => undefined };

    await sweepTmpRoots([linkedTmp], sweep);

    expect(NodeFS.readdirSync(linkedTmp).toSorted()).toEqual(before);
    expect(await gitDataIn(linkedTmp)).not.toBeNull();
  });

  it("skips exhaust roots that are themselves bare repositories", async () => {
    const devRoot = tempDir("t3-reaper-bareexhaust-");
    const bareRepoDir = NodePath.join(devRoot, "mirror");
    NodeChildProcess.execFileSync("git", ["init", "--bare", "-q", bareRepoDir]);
    writeAged(NodePath.join(bareRepoDir, "scratch-run", "out.log"), 10 * DAY);
    const app = NodePath.join(devRoot, "app");
    const bareEvidence = NodePath.join(app, "evidence");
    NodeChildProcess.execFileSync("git", ["init", "--bare", "-q", bareEvidence]);
    writeAged(NodePath.join(app, "scratch-old", "out.log"), 10 * DAY);
    ageTree(devRoot, 10 * DAY);
    const before = {
      mirror: NodeFS.readdirSync(bareRepoDir).toSorted(),
      evidence: NodeFS.readdirSync(bareEvidence).toSorted(),
    };
    const logs: string[] = [];
    const sweep = { ...ctx(new PathGuard([])), log: (line: string) => void logs.push(line) };

    const removed = await sweepDevExhaust(devRoot, sweep);

    expect(removed).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(app, "scratch-old"))).toBe(false);
    expect(NodeFS.readdirSync(bareRepoDir).toSorted()).toEqual(before.mirror);
    expect(NodeFS.readdirSync(bareEvidence).toSorted()).toEqual(before.evidence);
    expect(before.evidence).toEqual(expect.arrayContaining(["HEAD", "objects", "refs"]));
    expect(logs.filter((line) => line.includes("Skipped exhaust root"))).toEqual([
      `  Skipped exhaust root ${bareEvidence}: it holds bare git repository ${bareEvidence}`,
      `  Skipped exhaust root ${bareRepoDir}: it holds bare git repository ${bareRepoDir}`,
    ]);
  });

  it("counts without removing in a dry run", async () => {
    const root = tempDir("t3-reaper-dry-");
    const stale = NodePath.join(root, "old.txt");
    writeAged(stale, 3 * DAY);

    const counted = await sweepTmpRoots([root], ctx(new PathGuard([]), true));

    expect(counted.files).toBe(1);
    expect(NodeFS.existsSync(stale)).toBe(true);
  });
  it("never walks or removes across a mount point", async () => {
    const root = tempDir("t3-reaper-mount-");
    const mounted = NodePath.join(root, "share-mount");
    const holder = NodePath.join(root, "holds-mount");
    const plain = NodePath.join(root, "plain-old");
    writeAged(NodePath.join(mounted, "data.bin"), 3 * DAY);
    writeAged(NodePath.join(holder, "inner", "data.bin"), 3 * DAY);
    writeAged(NodePath.join(plain, "data.bin"), 3 * DAY);
    for (const dir of [mounted, holder, NodePath.join(holder, "inner"), plain]) age(dir, 3 * DAY);
    // Stand in two mounts: the folder itself, and a folder one level inside another.
    const foreign = new Set([mounted, NodePath.join(holder, "inner")]);
    const deviceOf = async (target: string) => {
      const dev = NodeFS.lstatSync(target, { throwIfNoEntry: false })?.dev;
      return dev === undefined ? null : foreign.has(target) ? dev + 1 : dev;
    };

    const swept = await sweepTmpRoots([root], { ...ctx(new PathGuard([])), deviceOf });

    expect(swept.dirs).toBe(1);
    expect(NodeFS.existsSync(plain)).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(mounted, "data.bin"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(holder, "inner", "data.bin"))).toBe(true);

    const ephemeral = await sweepEphemeralRoots([{ path: root, maxAgeHours: 1, label: "tmp" }], {
      ...ctx(new PathGuard([])),
      deviceOf,
      homeDir: tempDir("t3-reaper-mount-home-"),
      historyRoots: [],
    });
    expect(ephemeral.removed).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(holder, "inner", "data.bin"))).toBe(true);
  });

  it("refuses every file sweep when the live-process scan failed or saw nothing", async () => {
    const home = tempDir("t3-reaper-host-");
    const tmpRoot = NodePath.join(home, "tmp");
    const devRoot = NodePath.join(home, "dev");
    const staleTmp = NodePath.join(tmpRoot, "old.txt");
    const exhaust = NodePath.join(devRoot, "app", "scratch-run");
    writeAged(staleTmp, 3 * DAY);
    writeAged(NodePath.join(exhaust, "out.log"), 10 * DAY);
    age(exhaust, 10 * DAY);
    const manifest = buildStorageManifest({
      baseDir: NodePath.join(home, ".t3"),
      stateDir: NodePath.join(home, ".t3", "userdata"),
      worktreesDir: NodePath.join(home, ".t3", "worktrees"),
      dbPath: NodePath.join(home, ".t3", "userdata", "statev2.sqlite"),
      attachmentsDir: NodePath.join(home, ".t3", "userdata", "attachments"),
      logsDir: NodePath.join(home, ".t3", "userdata", "logs"),
      browserArtifactsDir: NodePath.join(home, ".t3", "userdata", "browser-artifacts"),
      homeDir: home,
      env: {},
      now: "2030-06-01T00:00:00.000Z",
    });
    const run = (scan: Parameters<typeof sweepHost>[0]["scan"]) =>
      sweepHost({
        scan,
        historyRoots: [],
        manifest,
        policyRules: [],
        tmpRoots: [tmpRoot],
        devRoots: [devRoot],
        uid,
        nowMs: NOW_MS,
        homeDir: home,
        tracksFiles: gitCannotAnswer,
        log: () => undefined,
      });

    expect((await run(null)).refused).toBe("the live-process scan failed");
    expect((await run({ paths: new Set(), otherProcesses: 0 })).refused).toBe(
      "read no process but this one",
    );
    expect(NodeFS.existsSync(staleTmp)).toBe(true);
    expect(NodeFS.existsSync(exhaust)).toBe(true);

    const trusted = await run({ paths: new Set(["/proc/1/fake"]), otherProcesses: 4 });
    expect(trusted.refused).toBeNull();
    expect(trusted.tmp.removed).toBe(1);
    expect(trusted.exhaust).toBe(1);
    expect(NodeFS.existsSync(staleTmp)).toBe(false);
  });

  it("keeps stale git data below an approved rule and removes ordinary stale output", async () => {
    const home = tempDir("t3-reaper-approved-");
    const cache = NodePath.join(home, ".cache", "acme");
    bareRepo(NodePath.join(cache, "mirror"));
    bareRepo(NodePath.join(cache, "vendor", "deps", "lib"));
    NodeFS.mkdirSync(NodePath.join(cache, "suffixed", "pkg", "upstream.git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(cache, "checkout", "src", ".GIT"), { recursive: true });
    writeAged(NodePath.join(cache, "worktree-file", ".git"), 30 * DAY, "gitdir: /x\n");
    writeAged(NodePath.join(cache, "build-old", "obj", "main.o"), 30 * DAY);
    ageTree(cache, 30 * DAY);
    const logs: string[] = [];
    const totals = await sweepApprovedPolicy(
      [{ path: cache, maxAgeDays: 7, keepLatest: 0, enabled: true }],
      {
        ...ctx(new PathGuard([])),
        log: (line: string) => void logs.push(line),
        homeDir: home,
        historyRoots: [],
      },
      await realGitTracksFiles(),
    );

    expect(totals.removed).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(cache, "build-old"))).toBe(false);
    for (const kept of ["mirror", "vendor", "suffixed", "checkout", "worktree-file"]) {
      expect(NodeFS.existsSync(NodePath.join(cache, kept))).toBe(true);
    }
    expect(NodeFS.existsSync(NodePath.join(cache, "mirror", "objects", "pack"))).toBe(true);
    expect(logs.filter((line) => line.includes("Kept stale"))).toHaveLength(5);
    expect(logs.join("\n")).toContain(`bare git repository ${NodePath.join(cache, "mirror")}`);
  });

  it("treats only random mktemp suffixes as mktemp, never words in any case", () => {
    for (const name of ["tmp.Ab12Cd", "tmp.x7k2qp", "tmp.aBcDeF"])
      expect(isMktempName(name)).toBe(true);
    for (const name of [
      "fixtures.golden",
      "fixtures.Golden",
      "db.Backup",
      "ui.ASSETS",
      "a.backup",
    ]) {
      expect(isMktempName(name)).toBe(false);
    }
  });

  it("inspectTree matches diskBytes with hardlink dedup and aborts on mounts, recent entries, and git data", async () => {
    const root = tempDir("t3-reaper-inspect-");
    const target = NodePath.join(root, "stale-tree");
    const fileA = NodePath.join(target, "sub", "a.bin");
    const fileB = NodePath.join(target, "sub", "b.bin");
    writeAged(fileA, 5 * DAY, "x".repeat(16_384));
    NodeFS.linkSync(fileA, fileB);
    ageTree(root, 5 * DAY);

    const cutoff = NOW_MS - DAY;
    const okRes = await inspectTree(target, root, { cutoffMs: cutoff });
    expect(okRes.kind).toBe("ok");
    if (okRes.kind === "ok") {
      expect(okRes.bytes).toBe(await diskBytes(target));
    }

    // Recent nested file aborts with kind "recent".
    writeAged(NodePath.join(target, "sub", "fresh.txt"), HOUR, "fresh");
    expect((await inspectTree(target, root, { cutoffMs: cutoff })).kind).toBe("recent");
    NodeFS.rmSync(NodePath.join(target, "sub", "fresh.txt"));
    ageTree(root, 5 * DAY);

    // Mount point aborts with kind "other-device".
    const mountSub = NodePath.join(target, "sub");
    const foreignDevice = async (p: string) => {
      const dev = NodeFS.lstatSync(p, { throwIfNoEntry: false })?.dev;
      return dev === undefined ? null : p === mountSub ? dev + 1 : dev;
    };
    expect(
      (await inspectTree(target, root, { cutoffMs: cutoff, deviceOf: foreignDevice })).kind,
    ).toBe("other-device");

    // Nested .git aborts with kind "git".
    writeAged(NodePath.join(target, "sub", ".git", "HEAD"), 5 * DAY, "ref: refs/heads/main\n");
    ageTree(root, 5 * DAY);
    const gitRes = await inspectTree(target, root, { cutoffMs: cutoff });
    expect(gitRes.kind).toBe("git");
  });

  it("refuses to delete a stale tree containing an unreadable mode 0400 folder hiding nested .git", async () => {
    if (process.getuid?.() === 0) return;
    const root = tempDir("t3-reaper-locked-");
    const cand = NodePath.join(root, "cand");
    const locked = NodePath.join(cand, "locked");
    const nestedGitHead = NodePath.join(locked, "sub", ".git", "HEAD");
    writeAged(nestedGitHead, 10 * DAY, "ref: refs/heads/main\n");
    ageTree(root, 10 * DAY);

    NodeFS.chmodSync(locked, 0o400);
    try {
      const inspected = await inspectTree(cand, root, { cutoffMs: NOW_MS - DAY });
      expect(inspected.kind).toBe("git");
      if (inspected.kind === "git") {
        expect(inspected.reason).toContain("unreadable");
      }

      const logs: string[] = [];
      const sweep = {
        ...ctx(new PathGuard([])),
        dryRun: false,
        log: (line: string) => void logs.push(line),
      };
      const result = await sweepTmpRoots([root], sweep);
      expect(result.dirs).toBe(0);
      expect(NodeFS.existsSync(cand)).toBe(true);
      expect(logs.some((line) => line.includes("Kept stale temp"))).toBe(true);
    } finally {
      NodeFS.chmodSync(locked, 0o700);
    }
    expect(NodeFS.existsSync(nestedGitHead)).toBe(true);
  });

  it("allows 2-segment /tmp/<dir> roots while refusing bare /tmp", async () => {
    const tmpRoot = tempDir("t3-reaper-tmp2-");
    const homeDir = NodePath.join(tmpRoot, "fake-home");
    NodeFS.mkdirSync(homeDir, { recursive: true });
    expect(await safeReapRoot(tmpRoot, homeDir)).toBe(tmpRoot);
    expect(await safeReapRoot("/tmp", homeDir)).toBeNull();
  });
});
