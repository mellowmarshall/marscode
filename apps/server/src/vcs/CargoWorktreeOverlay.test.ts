// oxlint-disable effecttsgo/node-builtin-import -- Real filesystem tests for CargoWorktreeOverlay lifecycle, mount fallback, and ownership-based orphan cleanup.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  cleanupOrphanWorktreeCargoTargets,
  cleanupWorktreeCargoTarget,
  ensureWorktreeCargoTargetEnv,
} from "./CargoWorktreeOverlay.ts";
import {
  detectRustWorktree,
  resolveCargoDataRoot,
  resolveWorktreeCargoPaths,
} from "./CargoWorktreePaths.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeLinkedRustWorktree(
  root: string,
  repoName: string,
  wtName: string,
  cargoSubdir?: string,
): string {
  const repoDir = NodePath.join(root, repoName);
  const gitAdmin = NodePath.join(repoDir, ".git", "worktrees", wtName);
  const wtDir = NodePath.join(root, "worktrees", wtName);
  NodeFS.mkdirSync(gitAdmin, { recursive: true });
  NodeFS.mkdirSync(wtDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(wtDir, ".git"), `gitdir: ${gitAdmin}\n`);
  const cargoDir = cargoSubdir ? NodePath.join(wtDir, cargoSubdir) : wtDir;
  NodeFS.mkdirSync(cargoDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(cargoDir, "Cargo.toml"), '[package]\nname = "demo"\n');
  return wtDir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CargoWorktreeOverlay", () => {
  it("detects root and depth-1 Rust worktrees and ignores main checkouts or non-Rust worktrees", () => {
    const root = mkTempDir("cargo-ov-detect-");
    const dataRoot = NodePath.join(root, "data");
    const runtimeDir = NodePath.join(root, "run");
    NodeFS.mkdirSync(runtimeDir, { recursive: true });

    // Main repo checkout (.git is a directory) must not receive a worktree target override.
    const mainRepo = NodePath.join(root, "main-rust");
    NodeFS.mkdirSync(NodePath.join(mainRepo, ".git"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(mainRepo, "Cargo.toml"), '[package]\nname = "main"\n');
    expect(detectRustWorktree(mainRepo)).toBe(true);
    expect(ensureWorktreeCargoTargetEnv(mainRepo, { dataRoot, runtimeDir })).toEqual({});

    // Linked non-Rust worktree gets no override.
    const jsWt = NodePath.join(root, "js-wt");
    NodeFS.mkdirSync(jsWt, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(jsWt, ".git"),
      "gitdir: /tmp/nonexistent/.git/worktrees/js\n",
    );
    expect(detectRustWorktree(jsWt)).toBe(false);
    expect(ensureWorktreeCargoTargetEnv(jsWt, { dataRoot, runtimeDir })).toEqual({});

    // Linked depth-1 Rust worktree (e.g. backend/Cargo.toml) gets isolated target off root.
    const nestedWt = createFakeLinkedRustWorktree(root, "sample-nested", "wt-nested", "backend");
    expect(detectRustWorktree(nestedWt)).toBe(true);
    const env = ensureWorktreeCargoTargetEnv(nestedWt, { dataRoot, runtimeDir });
    expect(env.CARGO_TARGET_DIR).toBeDefined();
    expect(
      env.CARGO_TARGET_DIR!.startsWith(NodePath.join(dataRoot, "sample-nested", "wt-targets")),
    ).toBe(true);
    expect(NodeFS.existsSync(env.CARGO_TARGET_DIR!)).toBe(true);
  });

  it("mounts fuse-overlayfs over base-target on Linux when available and cleans up deterministically", () => {
    const root = mkTempDir("cargo-ov-mount-");
    const dataRoot = NodePath.join(root, "data");
    const runtimeDir = NodePath.join(root, "run");
    NodeFS.mkdirSync(runtimeDir, { recursive: true });

    const wt = createFakeLinkedRustWorktree(root, "sample-workspace", "wt-1");
    const paths = resolveWorktreeCargoPaths(wt, { dataRoot, runtimeDir });
    NodeFS.mkdirSync(NodePath.join(paths.baseTargetDir, "debug"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(paths.baseTargetDir, "debug", "base.rlib"), "warm-base");

    const env = ensureWorktreeCargoTargetEnv(wt, { dataRoot, runtimeDir });
    expect(env.CARGO_TARGET_DIR).toBeDefined();

    const hostPlatform = HostProcess.Platform.defaultValue();
    if (hostPlatform === "linux" && env.CARGO_TARGET_DIR === paths.mountPath) {
      // Real fuse-overlayfs mount: reads lowerdir, writes delta only into upperdir.
      expect(
        NodeFS.readFileSync(NodePath.join(paths.mountPath, "debug", "base.rlib"), "utf8"),
      ).toBe("warm-base");
      NodeFS.writeFileSync(NodePath.join(paths.mountPath, "debug", "delta.rlib"), "wt-delta");
      expect(NodeFS.existsSync(NodePath.join(paths.upperDir, "debug", "delta.rlib"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(paths.baseTargetDir, "debug", "delta.rlib"))).toBe(
        false,
      );
    }

    // Delete worktree first (as git worktree remove does), then verify deterministic cleanup works even after .git is gone.
    NodeFS.rmSync(wt, { recursive: true, force: true });
    const cleaned = cleanupWorktreeCargoTarget(wt, {
      dataRoot,
      runtimeDir,
      repoHint: NodePath.join(root, "sample-workspace"),
    });
    expect(cleaned.status).toBe("removed");
    expect(NodeFS.existsSync(paths.wtDir)).toBe(false);
    expect(NodeFS.existsSync(paths.baseTargetDir)).toBe(true);
  });

  it("orphan sweep removes targets for deleted worktrees while preserving active worktrees", () => {
    const root = mkTempDir("cargo-ov-orphan-");
    const dataRoot = NodePath.join(root, "data");
    const runtimeDir = NodePath.join(root, "run");
    NodeFS.mkdirSync(runtimeDir, { recursive: true });

    const activeWt = createFakeLinkedRustWorktree(root, "acme-workspace", "wt-active");
    const deletedWt = createFakeLinkedRustWorktree(root, "acme-workspace", "wt-gone");
    const activeEnv = ensureWorktreeCargoTargetEnv(activeWt, { dataRoot, runtimeDir });
    const deletedEnv = ensureWorktreeCargoTargetEnv(deletedWt, { dataRoot, runtimeDir });
    expect(NodeFS.existsSync(activeEnv.CARGO_TARGET_DIR!)).toBe(true);
    expect(NodeFS.existsSync(deletedEnv.CARGO_TARGET_DIR!)).toBe(true);

    NodeFS.rmSync(deletedWt, { recursive: true, force: true });
    const swept = cleanupOrphanWorktreeCargoTargets({ dataRoot, runtimeDir });
    expect(swept).toEqual({ removed: 1, busy: 0 });
    expect(NodeFS.existsSync(activeEnv.CARGO_TARGET_DIR!)).toBe(true);
    expect(NodeFS.existsSync(deletedEnv.CARGO_TARGET_DIR!)).toBe(false);
  });

  it("ignores tampered meta.json paths during cleanup and resolves host-guards.json dataRoot", () => {
    const root = mkTempDir("cargo-ov-hardened-");
    const fakeHome = NodePath.join(root, "home");
    const guardDataRoot = NodePath.join(root, "guard-data");
    const runtimeDir = NodePath.join(root, "run");
    const decoyDir = NodePath.join(root, "decoy-keep");
    NodeFS.mkdirSync(NodePath.join(fakeHome, ".local", "lib", "marscode"), { recursive: true });
    NodeFS.mkdirSync(guardDataRoot, { recursive: true });
    NodeFS.mkdirSync(runtimeDir, { recursive: true });
    NodeFS.mkdirSync(decoyDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(fakeHome, ".local", "lib", "marscode", "host-guards.json"),
      JSON.stringify({ dataRoot: guardDataRoot }),
    );
    expect(resolveCargoDataRoot({ env: { HOME: fakeHome } })).toBe(guardDataRoot);

    const wt = createFakeLinkedRustWorktree(root, "sample-repo", "wt-tamper");
    const paths = resolveWorktreeCargoPaths(wt, { dataRoot: guardDataRoot, runtimeDir });
    ensureWorktreeCargoTargetEnv(wt, { dataRoot: guardDataRoot, runtimeDir });
    NodeFS.writeFileSync(
      paths.metaPath,
      JSON.stringify({
        worktreePath: paths.worktreePath,
        repoName: paths.repoName,
        mountPath: decoyDir,
        wtDir: decoyDir,
        mode: "isolated",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const cleaned = cleanupWorktreeCargoTarget(wt, { dataRoot: guardDataRoot, runtimeDir });
    expect(cleaned.status).toBe("removed");
    expect(NodeFS.existsSync(decoyDir)).toBe(true);
    expect(NodeFS.existsSync(paths.wtDir)).toBe(false);
  });
});
