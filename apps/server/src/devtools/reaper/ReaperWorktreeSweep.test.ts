// oxlint-disable effecttsgo/node-builtin-import -- Unit tests for ReaperWorktreeSweep structured capture, timeouts, persistence, and error handling.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  readLastWorktreeSweep,
  runReaperWorktreeSweep,
  summarizeWorktreeSweep,
} from "./ReaperWorktreeSweep.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "reaper-wt-sweep-"));
  tempDirs.push(dir);
  return dir;
}

describe("ReaperWorktreeSweep", () => {
  it("bounds stored items while preserving full counts", () => {
    const items = Array.from({ length: 205 }, (_, index) => ({
      action: index < 5 ? ("swept" as const) : ("kept" as const),
      repo: "owner/repo",
      branch: `b-${index}`,
      pr: "none",
    }));
    const summary = summarizeWorktreeSweep(items, false, "2026-12-27T10:00:00.000Z", null);
    expect(summary.swept).toBe(5);
    expect(summary.kept).toBe(200);
    expect(summary.truncated).toBe(true);
    expect(summary.items).toHaveLength(200);
  });

  it("preserves structured paths with spaces and parentheses, skips dry-run writes, and persists live summaries", async () => {
    const dir = await makeTempDir();
    const stampPath = NodePath.join(dir, "worktree-sweep-last.json");
    const specialPath = NodePath.join(dir, "My Repo (copy)", "wt");
    const dry = await runReaperWorktreeSweep({
      env: { SHIP_QUEUE_ROOT: dir },
      homeDir: dir,
      nowIso: "2026-12-27T10:00:00.000Z",
      dryRun: true,
      stampPath,
      runSweep: async (_root, args, _io, _deps, options) => {
        expect(args).toEqual(["--dry-run"]);
        options?.onEntry?.({
          action: "kept",
          repo: "owner/repo",
          branch: "feat/dirty",
          pr: "#9",
          worktree: specialPath,
          reason: "uncommitted",
          files: 3,
          detail: "kept safely",
        });
        return 0;
      },
    });
    expect(dry.ok).toBe(true);
    expect(dry.kept).toBe(1);
    expect(dry.items[0]?.worktree).toBe(specialPath);
    expect(
      (await readLastWorktreeSweep(stampPath, Date.parse("2026-12-27T10:01:00.000Z"))).last_run,
    ).toBeNull();

    const live = await runReaperWorktreeSweep({
      env: { SHIP_QUEUE_ROOT: dir },
      homeDir: dir,
      nowIso: "2026-12-27T10:02:00.000Z",
      dryRun: false,
      stampPath,
      runSweep: async (_root, args, _io, _deps, options) => {
        expect(args).toEqual([]);
        options?.onEntry?.({
          action: "swept",
          repo: "owner/repo",
          branch: "merged",
          pr: "#10",
          remote: "deleted",
        });
        return 0;
      },
    });
    expect(live.ok).toBe(true);
    expect(live.swept).toBe(1);
    expect(await readLastWorktreeSweep(stampPath, Date.parse("2026-12-27T10:02:30.000Z"))).toEqual({
      last_run: "2026-12-27T10:02:00.000Z",
      age_s: 30,
      ok: true,
      error: null,
      swept: 1,
      archived: 0,
      kept: 0,
    });
  });

  it("injects default per-command timeouts into the sweep runner", async () => {
    const dir = await makeTempDir();
    const seenTimeouts: Array<number | undefined> = [];
    const result = await runReaperWorktreeSweep({
      env: { SHIP_QUEUE_ROOT: dir },
      homeDir: dir,
      nowIso: "2026-12-27T10:03:00.000Z",
      dryRun: true,
      stampPath: NodePath.join(dir, "worktree-sweep-last.json"),
      commandTimeoutMs: 12_345,
      totalTimeoutMs: 60_000,
      run: async (cmd) => {
        seenTimeouts.push(cmd.timeoutMs);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      runSweep: async (_root, _args, _io, deps) => {
        await deps.run({ command: "gh", args: ["pr", "list"], cwd: dir });
        return 0;
      },
    });
    expect(result.ok).toBe(true);
    expect(seenTimeouts[0]).toBeGreaterThan(0);
    expect(seenTimeouts[0]).toBeLessThanOrEqual(12_345);
  });

  it("reports ok=false when totalTimeoutMs expires even if runSweep exits 0", async () => {
    const dir = await makeTempDir();
    const result = await runReaperWorktreeSweep({
      env: { SHIP_QUEUE_ROOT: dir },
      homeDir: dir,
      nowIso: "2026-12-27T10:03:30.000Z",
      dryRun: false,
      stampPath: NodePath.join(dir, "worktree-sweep-last.json"),
      commandTimeoutMs: 500,
      totalTimeoutMs: -1,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runSweep: async (_root, _args, _io, deps) => {
        const res = await deps.run({ command: "gh", args: ["pr", "list"], cwd: dir });
        expect(res.exitCode).toBe(124);
        return 0;
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("exceeded total timeout");
  });

  it("retains sweep items and counts when persisting the summary fails", async () => {
    const dir = await makeTempDir();
    const blockedPath = NodePath.join(dir, "blocker");
    await NodeFSP.writeFile(blockedPath, "not a dir\n", "utf8");
    const stampPath = NodePath.join(blockedPath, "worktree-sweep-last.json");
    const result = await runReaperWorktreeSweep({
      env: { SHIP_QUEUE_ROOT: dir },
      homeDir: dir,
      nowIso: "2026-12-27T10:04:00.000Z",
      dryRun: false,
      stampPath,
      runSweep: async (_root, _args, _io, _deps, options) => {
        options?.onEntry?.({
          action: "swept",
          repo: "owner/repo",
          branch: "done",
          pr: "#7",
        });
        return 0;
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("failed to persist sweep summary");
    expect(result.swept).toBe(1);
    expect(result.items).toHaveLength(1);
  });

  it("captures sweep errors without throwing", async () => {
    const dir = await makeTempDir();
    const stampPath = NodePath.join(dir, "worktree-sweep-last.json");
    const result = await runReaperWorktreeSweep({
      env: { SHIP_QUEUE_ROOT: dir },
      homeDir: dir,
      nowIso: "2026-12-27T10:05:00.000Z",
      dryRun: false,
      stampPath,
      runSweep: async (_root, _args, io) => {
        io.stderr("ship-queue: cannot read /proc\n");
        return 1;
      },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("ship-queue: cannot read /proc");
    expect(
      (await readLastWorktreeSweep(stampPath, Date.parse("2026-12-27T10:05:05.000Z"))).ok,
    ).toBe(false);
  });
});
