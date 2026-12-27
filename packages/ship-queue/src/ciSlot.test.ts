// oxlint-disable effecttsgo/node-builtin-import -- Real filesystem and git tests for reusable `slot-0` CI checkouts and bounded targets.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { acquireLocalCiTargetSlot, ciSlotPaths } from "./ciSlot.ts";
import { buildRemoteSlotDropScript, buildRemoteSlotSetupScript } from "./ciSlotRemote.ts";
import { removeDirForceSync } from "./fsPerm.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sh(cwd: string, cmd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    removeDirForceSync(dir);
  }
});

describe("acquireLocalCiTargetSlot", () => {
  it("claims slot-0, falls back to ephemeral while held, and reclaims after release or dead PID", () => {
    const dataRoot = mkTempDir("sq-slot-local-");
    const first = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_demo",
      jobId: "job-1",
      pid: process.pid,
      nowSec: 1_000,
    });
    expect(first.mode).toBe("slot-0");
    expect(first.cargoTargetDir).toBe(ciSlotPaths(dataRoot, "owner_demo").targetDir);
    expect(NodeFS.existsSync(first.cargoTargetDir)).toBe(true);

    // Concurrent live holder forces ephemeral fallback that deletes on release.
    const second = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_demo",
      jobId: "job-2",
      pid: process.pid,
      nowSec: 1_005,
    });
    expect(second.mode).toBe("ephemeral");
    expect(second.cargoTargetDir).toContain("job-2-target");
    NodeFS.writeFileSync(NodePath.join(second.cargoTargetDir, "artifact.rlib"), "x");
    second.release();
    expect(NodeFS.existsSync(second.cargoTargetDir)).toBe(false);

    // After first releases, slot-0 is immediately reusable and keeps its target contents.
    NodeFS.writeFileSync(NodePath.join(first.cargoTargetDir, "warm.rlib"), "warm");
    first.release();
    const third = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_demo",
      jobId: "job-3",
      pid: process.pid,
      nowSec: 1_010,
    });
    expect(third.mode).toBe("slot-0");
    expect(NodeFS.existsSync(NodePath.join(third.cargoTargetDir, "warm.rlib"))).toBe(true);
    third.release();

    // A stale lease from a dead PID is reclaimed automatically.
    const paths = ciSlotPaths(dataRoot, "owner_demo");
    NodeFS.writeFileSync(paths.leaseFile, "stale-job 99999999 1010\n");
    const reclaimed = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_demo",
      jobId: "job-4",
      pid: process.pid,
      nowSec: 1_015,
    });
    expect(reclaimed.mode).toBe("slot-0");
    reclaimed.release();
  });

  it("evicts oldest unlocked repo target and wipes oversized active slot under budget caps", () => {
    const dataRoot = mkTempDir("sq-slot-lru-");
    const oldPaths = ciSlotPaths(dataRoot, "owner_old");
    const midPaths = ciSlotPaths(dataRoot, "owner_mid");
    const activePaths = ciSlotPaths(dataRoot, "owner_active");
    NodeFS.mkdirSync(oldPaths.targetDir, { recursive: true });
    NodeFS.mkdirSync(midPaths.targetDir, { recursive: true });
    NodeFS.mkdirSync(activePaths.targetDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(oldPaths.targetDir, "big.bin"), Buffer.alloc(1024));
    NodeFS.writeFileSync(NodePath.join(midPaths.targetDir, "big.bin"), Buffer.alloc(1024));
    NodeFS.writeFileSync(NodePath.join(activePaths.targetDir, "huge.bin"), Buffer.alloc(4096));
    NodeFS.writeFileSync(oldPaths.lastUsedFile, "100\n");
    NodeFS.writeFileSync(midPaths.lastUsedFile, "200\n");
    NodeFS.utimesSync(oldPaths.lastUsedFile, 100, 100);
    NodeFS.utimesSync(midPaths.lastUsedFile, 200, 200);

    // Hold a live lease on mid so only old is evictable; active exceeds maxSlotBytes (2048) and gets wiped.
    const midLease = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_mid",
      jobId: "job-mid",
      pid: process.pid,
      nowSec: 300,
    });
    const activeLease = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_active",
      jobId: "job-active",
      pid: process.pid,
      nowSec: 305,
      maxSlotBytes: 2048,
      hostBudgetBytes: 1500,
    });
    // Oversized active slot was wiped and recreated empty; unlocked oldest slot (old) was evicted; locked mid stayed.
    expect(NodeFS.existsSync(NodePath.join(activePaths.targetDir, "huge.bin"))).toBe(false);
    expect(NodeFS.existsSync(oldPaths.targetDir)).toBe(false);
    expect(NodeFS.existsSync(midPaths.targetDir)).toBe(true);
    // Growing the active slot past maxSlotBytes during the job is also cleaned up on release().
    NodeFS.writeFileSync(NodePath.join(activePaths.targetDir, "post-job.bin"), Buffer.alloc(4096));
    activeLease.release();
    expect(NodeFS.existsSync(NodePath.join(activePaths.targetDir, "post-job.bin"))).toBe(false);
    midLease.release();

    // Local acquire respects a live 2-token remote lease instead of clobbering it, and whole-slot
    // caps account for files outside target/ (e.g. a shared slot-0 checkout).
    const remoteOwned = ciSlotPaths(dataRoot, "owner_remote");
    NodeFS.mkdirSync(remoteOwned.targetDir, { recursive: true });
    NodeFS.writeFileSync(remoteOwned.leaseFile, "remote-job 1000\n");
    const localAfterRemote = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_remote",
      jobId: "local-job",
      pid: process.pid,
      nowSec: 1_010,
    });
    expect(localAfterRemote.mode).toBe("ephemeral");
    expect(NodeFS.readFileSync(remoteOwned.leaseFile, "utf8")).toBe("remote-job 1000\n");
    localAfterRemote.release();

    const sharedSlot = ciSlotPaths(dataRoot, "owner_whole");
    NodeFS.mkdirSync(sharedSlot.worktreeDir, { recursive: true });
    NodeFS.mkdirSync(sharedSlot.targetDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sharedSlot.worktreeDir, "wt.bin"), Buffer.alloc(1500));
    NodeFS.writeFileSync(NodePath.join(sharedSlot.targetDir, "tgt.bin"), Buffer.alloc(1000));
    const wholeLease = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_whole",
      jobId: "job-whole",
      pid: process.pid,
      nowSec: 2_000,
      maxSlotBytes: 2048,
      hostBudgetBytes: 100_000,
    });
    expect(wholeLease.mode).toBe("slot-0");
    expect(NodeFS.existsSync(NodePath.join(sharedSlot.targetDir, "tgt.bin"))).toBe(false);
    // If another job replaced the lease before release(), stale release() must not delete it.
    NodeFS.writeFileSync(sharedSlot.leaseFile, "newer-job 2050\n");
    wholeLease.release();
    expect(NodeFS.readFileSync(sharedSlot.leaseFile, "utf8")).toBe("newer-job 2050\n");
  });
});

describe("remote slot-0 shell scripts", () => {
  it("reuses slot-0 across jobs, cleans untracked files with git clean -ffdx, and keeps warm target", () => {
    const root = mkTempDir("sq-remote-slot-");
    const clone = NodePath.join(root, "clone");
    const dataRoot = NodePath.join(root, "data");
    NodeFS.mkdirSync(clone, { recursive: true });
    sh(clone, "git", ["init", "-q", "-b", "main"]);
    sh(clone, "git", ["config", "user.name", "Test"]);
    sh(clone, "git", ["config", "user.email", "test@example.com"]);
    NodeFS.writeFileSync(NodePath.join(clone, "file.txt"), "v1\n");
    sh(clone, "git", ["add", "file.txt"]);
    sh(clone, "git", ["commit", "-q", "-m", "v1"]);
    const sha1 = sh(clone, "git", ["rev-parse", "HEAD"]);
    sh(clone, "git", ["update-ref", "refs/ci/job1/active", sha1]);
    sh(clone, "git", ["update-ref", "refs/ci/job1/steps", sha1]);

    const setup1 = buildRemoteSlotSetupScript({
      setup: "",
      clone,
      dataRootShell: dataRoot,
      key: "owner_demo",
      jobId: "job1",
      activeRef: "refs/ci/job1/active",
      stepsRef: "refs/ci/job1/steps",
      ephemeralBranch: "ship-queue-ci-job1",
      paths: ["file.txt"],
      hasBody: false,
    });
    const out1 = sh(root, "bash", ["-c", setup1]);
    expect(out1).toContain("slot_mode slot-0");
    const wt = out1
      .split("\n")
      .find((l) => l.startsWith("wt "))!
      .slice(3);
    const cargoTarget = out1
      .split("\n")
      .find((l) => l.startsWith("cargo_target "))!
      .slice("cargo_target ".length);
    NodeFS.writeFileSync(NodePath.join(cargoTarget, "warm.rlib"), "cached");
    NodeFS.writeFileSync(NodePath.join(wt, "untracked-leak.txt"), "leak");
    const lockedDir = NodePath.join(wt, "target", "tmp", "locked-test", "dir");
    NodeFS.mkdirSync(lockedDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(lockedDir, "in.txt"), "secret", { mode: 0o444 });
    NodeFS.chmodSync(lockedDir, 0o000);

    // Concurrent job2 while job1 holds slot-0 must fall back to ephemeral.
    sh(clone, "git", ["update-ref", "refs/ci/job2/active", sha1]);
    sh(clone, "git", ["update-ref", "refs/ci/job2/steps", sha1]);
    const setup2 = buildRemoteSlotSetupScript({
      setup: "",
      clone,
      dataRootShell: dataRoot,
      key: "owner_demo",
      jobId: "job2",
      activeRef: "refs/ci/job2/active",
      stepsRef: "refs/ci/job2/steps",
      ephemeralBranch: "ship-queue-ci-job2",
      paths: ["file.txt"],
      hasBody: false,
    });
    const out2 = sh(root, "bash", ["-c", setup2]);
    expect(out2).toContain("slot_mode ephemeral");
    const wt2 = out2
      .split("\n")
      .find((l) => l.startsWith("wt "))!
      .slice(3);
    const target2 = out2
      .split("\n")
      .find((l) => l.startsWith("cargo_target "))!
      .slice("cargo_target ".length);
    const ephLocked = NodePath.join(target2, "tmp", "locked-eph");
    NodeFS.mkdirSync(ephLocked, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(ephLocked, "file.txt"), "x", { mode: 0o444 });
    NodeFS.chmodSync(ephLocked, 0o000);
    const drop2 = buildRemoteSlotDropScript({
      setup: "",
      clone,
      worktree: wt2,
      jobId: "job2",
      slotMode: "ephemeral",
      dataRootShell: dataRoot,
      key: "owner_demo",
      cargoTarget: target2,
      ephemeralBranch: "ship-queue-ci-job2",
      refs: ["refs/ci/job2/active", "refs/ci/job2/steps"],
    });
    sh(root, "bash", ["-c", drop2]);
    expect(NodeFS.existsSync(wt2)).toBe(false);
    expect(NodeFS.existsSync(target2)).toBe(false);

    // Write doppler config + body into job1's git admin dir and configure a malicious post-checkout hook.
    const wtGitDir = sh(wt, "git", ["rev-parse", "--absolute-git-dir"]);
    NodeFS.mkdirSync(NodePath.join(wtGitDir, "ship-queue-doppler-config"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(wtGitDir, "ship-queue-body.md"), "pr body\n");
    const hooksDir = NodePath.join(root, "malicious-hooks");
    const hookMarker = NodePath.join(root, "hook-ran.txt");
    NodeFS.mkdirSync(hooksDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(hooksDir, "post-checkout"),
      `#!/bin/sh\necho pwn > "${hookMarker}"\n`,
      { mode: 0o755 },
    );
    sh(clone, "git", ["config", "core.hooksPath", hooksDir]);

    // Drop job1: releases slot-0 lease, wipes doppler config + body, keeps warm target intact, leaves zero ship-queue-ci-* branches.
    const drop1 = buildRemoteSlotDropScript({
      setup: "",
      clone,
      worktree: wt,
      jobId: "job1",
      slotMode: "slot-0",
      dataRootShell: dataRoot,
      key: "owner_demo",
      cargoTarget,
      ephemeralBranch: "ship-queue-ci-job1",
      refs: ["refs/ci/job1/active", "refs/ci/job1/steps"],
    });
    sh(root, "bash", ["-c", drop1]);
    expect(NodeFS.existsSync(NodePath.join(wtGitDir, "ship-queue-doppler-config"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(wtGitDir, "ship-queue-body.md"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(cargoTarget, "warm.rlib"))).toBe(true);
    expect(sh(clone, "git", ["branch", "--list", "ship-queue-ci-*"])).toBe("");

    // Default drop script includes toolchain setup and never runs release_lease unlocked after flock fails.
    const defaultDrop = buildRemoteSlotDropScript({
      clone,
      worktree: wt,
      jobId: "job1",
      slotMode: "slot-0",
      dataRootShell: "$HOME/Dev-data",
      key: "owner_demo",
      cargoTarget,
      ephemeralBranch: "ship-queue-ci-job1",
      refs: [],
    });
    expect(defaultDrop).toContain("sq_gnu=");
    expect(defaultDrop).not.toContain("|| release_lease");

    // Job3 reuses slot-0: untracked file is wiped by git clean -ffdx, post-checkout hook does NOT run, warm target remains!
    NodeFS.writeFileSync(NodePath.join(clone, "file.txt"), "v2\n");
    sh(clone, "git", ["add", "file.txt"]);
    sh(clone, "git", ["commit", "-q", "-m", "v2"]);
    const sha2 = sh(clone, "git", ["rev-parse", "HEAD"]);
    sh(clone, "git", ["update-ref", "refs/ci/job3/active", sha2]);
    sh(clone, "git", ["update-ref", "refs/ci/job3/steps", sha2]);
    const setup3 = buildRemoteSlotSetupScript({
      setup: "",
      clone,
      dataRootShell: dataRoot,
      key: "owner_demo",
      jobId: "job3",
      activeRef: "refs/ci/job3/active",
      stepsRef: "refs/ci/job3/steps",
      ephemeralBranch: "ship-queue-ci-job3",
      paths: ["file.txt"],
      hasBody: false,
    });
    const out3 = sh(root, "bash", ["-c", setup3]);
    expect(out3).toContain("slot_mode slot-0");
    expect(NodeFS.existsSync(hookMarker)).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(wt, "untracked-leak.txt"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(wt, "target", "tmp", "locked-test"))).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(wt, "file.txt"), "utf8")).toBe("v2\n");
    expect(NodeFS.existsSync(NodePath.join(cargoTarget, "warm.rlib"))).toBe(true);

    // Late drop for job1 must NOT delete job3's doppler config, body, or slot-0 lease.
    NodeFS.mkdirSync(NodePath.join(wtGitDir, "ship-queue-doppler-config"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(wtGitDir, "ship-queue-body.md"), "job3 body\n");
    sh(root, "bash", ["-c", drop1]);
    expect(NodeFS.existsSync(NodePath.join(wtGitDir, "ship-queue-doppler-config"))).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(wtGitDir, "ship-queue-body.md"), "utf8")).toBe(
      "job3 body\n",
    );
    expect(
      NodeFS.readFileSync(ciSlotPaths(dataRoot, "owner_demo").leaseFile, "utf8").startsWith(
        "job3 ",
      ),
    ).toBe(true);
  });

  it("self-heals chmod-000 directories during local ephemeral release without following symlinks", () => {
    const dataRoot = mkTempDir("sq-slot-perm-");
    const outsideDir = mkTempDir("sq-slot-outside-");
    const outsideFile = NodePath.join(outsideDir, "keep.txt");
    NodeFS.writeFileSync(outsideFile, "untouched", { mode: 0o444 });

    const holder = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_perm",
      jobId: "1",
      nowSec: 1000,
    });
    const eph = acquireLocalCiTargetSlot({
      dataRoot,
      repoKey: "owner_perm",
      jobId: "2",
      nowSec: 1001,
    });
    expect(eph.mode).toBe("ephemeral");
    const locked = NodePath.join(eph.cargoTargetDir, "tmp", "no-access", "inner");
    NodeFS.mkdirSync(locked, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(locked, "data.txt"), "locked", { mode: 0o444 });
    NodeFS.symlinkSync(outsideFile, NodePath.join(eph.cargoTargetDir, "link-outside"));
    NodeFS.chmodSync(locked, 0o000);
    NodeFS.chmodSync(NodePath.dirname(locked), 0o000);

    eph.release();
    holder.release();
    expect(NodeFS.existsSync(eph.cargoTargetDir)).toBe(false);
    expect(NodeFS.statSync(outsideFile).mode & 0o777).toBe(0o444);
  });

  it("enforces whole-slot maxSlotKb and hostBudgetKb LRU eviction on both drop (post-job) and setup (pre-job)", () => {
    const root = mkTempDir("sq-remote-slot-cap-");
    const clone = NodePath.join(root, "clone");
    const dataRoot = NodePath.join(root, "data");
    NodeFS.mkdirSync(clone, { recursive: true });
    sh(clone, "git", ["init", "-q", "-b", "main"]);
    sh(clone, "git", ["config", "user.name", "Test"]);
    sh(clone, "git", ["config", "user.email", "test@example.com"]);
    // Tracked 64 KiB file so slot-0 checkout itself contributes real disk size to $slot_root.
    NodeFS.writeFileSync(NodePath.join(clone, "tracked.bin"), Buffer.alloc(64 * 1024, 0x61));
    sh(clone, "git", ["add", "tracked.bin"]);
    sh(clone, "git", ["commit", "-q", "-m", "v1"]);
    const sha1 = sh(clone, "git", ["rev-parse", "HEAD"]);
    sh(clone, "git", ["update-ref", "refs/ci/job1/active", sha1]);
    sh(clone, "git", ["update-ref", "refs/ci/job1/steps", sha1]);

    // Seed two sibling slots: an older unlocked slot and a newer locked slot.
    const oldSlot = ciSlotPaths(dataRoot, "owner_old");
    const lockedSlot = ciSlotPaths(dataRoot, "owner_locked");
    NodeFS.mkdirSync(oldSlot.targetDir, { recursive: true });
    NodeFS.mkdirSync(lockedSlot.targetDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(oldSlot.targetDir, "old.bin"),
      Buffer.alloc(128 * 1024, 0x62),
    );
    NodeFS.writeFileSync(
      NodePath.join(lockedSlot.targetDir, "locked.bin"),
      Buffer.alloc(128 * 1024, 0x63),
    );
    NodeFS.writeFileSync(oldSlot.lastUsedFile, "100\n");
    NodeFS.writeFileSync(lockedSlot.lastUsedFile, "200\n");
    const hostEpochSec = sh(root, "date", ["+%s"]);
    NodeFS.writeFileSync(lockedSlot.leaseFile, `other-job ${hostEpochSec}\n`);

    const setup1 = buildRemoteSlotSetupScript({
      setup: "",
      clone,
      dataRootShell: dataRoot,
      key: "owner_demo",
      jobId: "job1",
      activeRef: "refs/ci/job1/active",
      stepsRef: "refs/ci/job1/steps",
      ephemeralBranch: "ship-queue-ci-job1",
      paths: ["tracked.bin"],
      hasBody: false,
      maxSlotKb: 512,
      hostBudgetKb: 1024,
    });
    const out1 = sh(root, "bash", ["-c", setup1]);
    expect(out1).toContain("slot_mode slot-0");
    const wt = out1
      .split("\n")
      .find((l) => l.startsWith("wt "))!
      .slice(3);
    const cargoTarget = out1
      .split("\n")
      .find((l) => l.startsWith("cargo_target "))!
      .slice("cargo_target ".length);

    // During job1: target grows to 100 KiB (< 140 KiB cap alone), while slot-0 tracked file is 64 KiB,
    // so whole $slot_root is ~164 KiB (> 140 KiB cap). Also leave an untracked artifact in slot-0.
    NodeFS.writeFileSync(NodePath.join(cargoTarget, "grown.bin"), Buffer.alloc(100 * 1024, 0x64));
    NodeFS.writeFileSync(NodePath.join(wt, "untracked.bin"), Buffer.alloc(64 * 1024, 0x65));

    // Post-job drop cleans untracked files and wipes active target because whole $slot_root > 140 KiB
    // without walking sibling repos' targets.
    const drop1 = buildRemoteSlotDropScript({
      setup: "",
      clone,
      worktree: wt,
      jobId: "job1",
      slotMode: "slot-0",
      dataRootShell: dataRoot,
      key: "owner_demo",
      cargoTarget,
      ephemeralBranch: "ship-queue-ci-job1",
      refs: ["refs/ci/job1/active", "refs/ci/job1/steps"],
      maxSlotKb: 140,
      hostBudgetKb: 220,
    });
    sh(root, "bash", ["-c", drop1]);
    expect(NodeFS.existsSync(NodePath.join(wt, "untracked.bin"))).toBe(false);
    expect(NodeFS.existsSync(cargoTarget)).toBe(false);
    expect(NodeFS.existsSync(oldSlot.targetDir)).toBe(true);
    expect(NodeFS.existsSync(lockedSlot.targetDir)).toBe(true);

    // Pre-job setup enforces whole-slot maxSlotKb and LRU-evicts unlocked owner_old/target under
    // hostBudgetKb while sparing locked owner_locked.
    NodeFS.mkdirSync(cargoTarget, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cargoTarget, "stale.bin"), Buffer.alloc(100 * 1024, 0x66));
    sh(clone, "git", ["update-ref", "refs/ci/job2/active", sha1]);
    sh(clone, "git", ["update-ref", "refs/ci/job2/steps", sha1]);
    const setup2 = buildRemoteSlotSetupScript({
      setup: "",
      clone,
      dataRootShell: dataRoot,
      key: "owner_demo",
      jobId: "job2",
      activeRef: "refs/ci/job2/active",
      stepsRef: "refs/ci/job2/steps",
      ephemeralBranch: "ship-queue-ci-job2",
      paths: ["tracked.bin"],
      hasBody: false,
      maxSlotKb: 140,
      hostBudgetKb: 200,
    });
    sh(root, "bash", ["-c", setup2]);
    expect(NodeFS.existsSync(NodePath.join(cargoTarget, "stale.bin"))).toBe(false);
    expect(NodeFS.existsSync(cargoTarget)).toBe(true);
    expect(NodeFS.existsSync(oldSlot.targetDir)).toBe(false);
    expect(NodeFS.existsSync(lockedSlot.targetDir)).toBe(true);

    // Remote setup handles 3-token local leases without bash arithmetic errors and falls back to
    // ephemeral while active, and recovers cleanly from corrupt lease timestamps.
    const demoSlot = ciSlotPaths(dataRoot, "owner_demo");
    NodeFS.writeFileSync(demoSlot.leaseFile, `local-holder ${process.pid} ${hostEpochSec}\n`);
    sh(clone, "git", ["update-ref", "refs/ci/job3/active", sha1]);
    sh(clone, "git", ["update-ref", "refs/ci/job3/steps", sha1]);
    const setup3 = buildRemoteSlotSetupScript({
      setup: "",
      clone,
      dataRootShell: dataRoot,
      key: "owner_demo",
      jobId: "job3",
      activeRef: "refs/ci/job3/active",
      stepsRef: "refs/ci/job3/steps",
      ephemeralBranch: "ship-queue-ci-job3",
      paths: ["tracked.bin"],
      hasBody: false,
    });
    const out3 = sh(root, "bash", ["-c", setup3]);
    expect(out3).toContain("slot_mode ephemeral");

    NodeFS.writeFileSync(demoSlot.leaseFile, "corrupt-job 09bad\n");
    sh(clone, "git", ["update-ref", "refs/ci/job4/active", sha1]);
    sh(clone, "git", ["update-ref", "refs/ci/job4/steps", sha1]);
    const setup4 = buildRemoteSlotSetupScript({
      setup: "",
      clone,
      dataRootShell: dataRoot,
      key: "owner_demo",
      jobId: "job4",
      activeRef: "refs/ci/job4/active",
      stepsRef: "refs/ci/job4/steps",
      ephemeralBranch: "ship-queue-ci-job4",
      paths: ["tracked.bin"],
      hasBody: false,
    });
    const out4 = sh(root, "bash", ["-c", setup4]);
    expect(out4).toContain("slot_mode slot-0");
  });
});
