// oxlint-disable effecttsgo/node-builtin-import -- Unit tests for fail-closed process discovery and bounded head reads in worktreeInUse.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { processCwds } from "./worktreeInUse.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "wt-in-use-"));
  tempDirs.push(dir);
  return dir;
}

const CHUNK_BYTES = 64 * 1024;
const MAX_HEAD_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_FILE_BYTES = 4 * 1024 * 1024;

function okRunner(): Parameters<typeof processCwds>[0] {
  return async (cmd) =>
    cmd.command === "lsof"
      ? { exitCode: 0, stdout: "n/tmp/a\n", stderr: "" }
      : { exitCode: 0, stdout: "node\n", stderr: "" };
}

describe("processCwds", () => {
  it("fails closed when lsof or ps fails, times out, or returns empty output", async () => {
    const dir = makeDir();
    const src = {
      home: dir,
      runtimeDir: dir,
      procRoot: NodePath.join(dir, "missing-proc"),
      nowMs: 1_900_000_000_000,
    };

    expect(
      await processCwds(
        async (cmd) =>
          cmd.command === "lsof"
            ? { exitCode: 124, stdout: "n/tmp/a\n", stderr: "timed out" }
            : { exitCode: 0, stdout: "node server\n", stderr: "" },
        src,
      ),
    ).toBeNull();

    expect(
      await processCwds(
        async (cmd) =>
          cmd.command === "lsof"
            ? { exitCode: 0, stdout: "   \n", stderr: "" }
            : { exitCode: 0, stdout: "node server\n", stderr: "" },
        src,
      ),
    ).toBeNull();

    expect(
      await processCwds(
        async (cmd) =>
          cmd.command === "lsof"
            ? { exitCode: 0, stdout: "n/tmp/a\n", stderr: "" }
            : { exitCode: 124, stdout: "node server\n", stderr: "timed out" },
        src,
      ),
    ).toBeNull();

    expect(
      await processCwds(
        async (cmd) =>
          cmd.command === "lsof"
            ? { exitCode: 0, stdout: "n/tmp/a\n", stderr: "" }
            : { exitCode: 0, stdout: "", stderr: "" },
        src,
      ),
    ).toBeNull();

    const ok = await processCwds(
      async (cmd) =>
        cmd.command === "lsof"
          ? { exitCode: 0, stdout: "n/tmp/active-wt\n", stderr: "" }
          : { exitCode: 0, stdout: "node worker\n", stderr: "" },
      src,
    );
    expect(ok).toEqual(["/tmp/active-wt", "node worker", ""]);
  });

  it("extracts cwds across 64 KiB chunks, multi-byte UTF-8, and line 3 while ignoring lines past 30", async () => {
    const dir = makeDir();
    const brainDir = NodePath.join(dir, ".gemini", "antigravity-cli", "brain", "conv-1");
    NodeFS.mkdirSync(brainDir, { recursive: true });
    const transcript = NodePath.join(brainDir, "transcript.jsonl");

    const utf8ChunkPath = NodePath.join(dir, "café-🚀-wt");
    const utf8Entry = `{"cwd":"${utf8ChunkPath}"}`;
    const utf8CharOffset = Buffer.byteLength('{"cwd":"' + NodePath.join(dir, "café-"));
    const pad1Len = CHUNK_BYTES - utf8CharOffset - 2;
    const line1 = `${"a".repeat(pad1Len)}${utf8Entry}`;

    const prefixSplitPath = NodePath.join(dir, "prefix-split-wt");
    const line1Bytes = Buffer.byteLength(`${line1}\n`);
    const pad2Len = CHUNK_BYTES * 2 - line1Bytes - Buffer.byteLength('{"cwd":');
    const line2 = `${"b".repeat(pad2Len)}{"cwd":"${prefixSplitPath}"}`;

    const line3Path = NodePath.join(dir, "line-3-wt");
    const line30Path = NodePath.join(dir, "line-30-wt");
    const line31Path = NodePath.join(dir, "line-31-wt");
    const middleLines = Array.from({ length: 26 }, () => "{}");
    const hugeTrailingLine = `{"cwd":"${line31Path}","blob":"${"z".repeat(MAX_TRANSCRIPT_FILE_BYTES + 1024)}"}`;

    const content = [
      line1,
      line2,
      `{"cwd":"${line3Path}"}`,
      ...middleLines,
      `{"cwd":"${line30Path}"}`,
      hugeTrailingLine,
      "",
    ].join("\n");
    NodeFS.writeFileSync(transcript, content);

    const lines = await processCwds(okRunner(), {
      home: dir,
      runtimeDir: dir,
      procRoot: NodePath.join(dir, "missing-proc"),
      nowMs: NodeFS.statSync(transcript).mtimeMs,
    });
    expect(lines).not.toBeNull();
    expect(lines).toContain(utf8ChunkPath);
    expect(lines).toContain(prefixSplitPath);
    expect(lines).toContain(line3Path);
    expect(lines).toContain(line30Path);
    expect(lines).not.toContain(line31Path);
  });

  it("fails closed when a transcript exceeds the per-file byte cap before the required line count or EOF", async () => {
    const dir = makeDir();
    const brainDir = NodePath.join(dir, ".gemini", "antigravity-cli", "brain", "conv-oversized");
    NodeFS.mkdirSync(brainDir, { recursive: true });
    const transcript = NodePath.join(brainDir, "transcript.jsonl");
    const hiddenPath = NodePath.join(dir, "hidden-wt");
    const oversizedLine = "x".repeat(MAX_TRANSCRIPT_FILE_BYTES + 1024);
    NodeFS.writeFileSync(transcript, `${oversizedLine}\n{"cwd":"${hiddenPath}"}\n`);

    const lines = await processCwds(okRunner(), {
      home: dir,
      runtimeDir: dir,
      procRoot: NodePath.join(dir, "missing-proc"),
      nowMs: NodeFS.statSync(transcript).mtimeMs,
    });
    expect(lines).toBeNull();
  });

  it("fails closed when an agent marker or kitty recovery file exceeds MAX_HEAD_BYTES", async () => {
    const markerDir = makeDir();
    const stateDir = NodePath.join(markerDir, ".local", "state", "agent-worktrees");
    NodeFS.mkdirSync(stateDir, { recursive: true });
    const marker = NodePath.join(stateDir, "session-1");
    NodeFS.writeFileSync(marker, "x".repeat(MAX_HEAD_BYTES + 1));

    expect(
      await processCwds(okRunner(), {
        home: markerDir,
        runtimeDir: markerDir,
        procRoot: NodePath.join(markerDir, "missing-proc"),
        nowMs: NodeFS.statSync(marker).mtimeMs,
      }),
    ).toBeNull();

    const exactDir = makeDir();
    const exactStateDir = NodePath.join(exactDir, ".local", "state", "agent-worktrees");
    NodeFS.mkdirSync(exactStateDir, { recursive: true });
    const exactPath = NodePath.join(exactDir, "exact-wt");
    const exactMarker = NodePath.join(exactStateDir, "session-exact");
    const exactPrefix = `${exactPath}\n`;
    NodeFS.writeFileSync(
      exactMarker,
      `${exactPrefix}${"y".repeat(MAX_HEAD_BYTES - Buffer.byteLength(exactPrefix))}`,
    );

    const exactLines = await processCwds(okRunner(), {
      home: exactDir,
      runtimeDir: exactDir,
      procRoot: NodePath.join(exactDir, "missing-proc"),
      nowMs: NodeFS.statSync(exactMarker).mtimeMs,
    });
    expect(exactLines).not.toBeNull();
    expect(exactLines).toContain(exactPath);

    const kittyDir = makeDir();
    const instanceDir = NodePath.join(kittyDir, "kitty-recovery", "instance-1");
    NodeFS.mkdirSync(instanceDir, { recursive: true });
    const windowFile = NodePath.join(instanceDir, "window-1.json");
    const kittyPath = NodePath.join(kittyDir, "kitty-wt");
    const kittyPayload = JSON.stringify({
      pad: "k".repeat(MAX_HEAD_BYTES),
      cwd: kittyPath,
    });
    expect(Buffer.byteLength(kittyPayload)).toBeGreaterThan(MAX_HEAD_BYTES);
    NodeFS.writeFileSync(windowFile, kittyPayload);

    expect(
      await processCwds(okRunner(), {
        home: kittyDir,
        runtimeDir: kittyDir,
        procRoot: NodePath.join(kittyDir, "missing-proc"),
        nowMs: NodeFS.statSync(windowFile).mtimeMs,
      }),
    ).toBeNull();
  });

  it("fails closed when recursive scan depth exceeds MAX_SCAN_DEPTH", async () => {
    const dir = makeDir();
    const deepDir = NodePath.join(
      dir,
      ".codex",
      "sessions",
      "d1",
      "d2",
      "d3",
      "d4",
      "d5",
      "d6",
      "d7",
      "d8",
      "d9",
    );
    NodeFS.mkdirSync(deepDir, { recursive: true });
    const deepPath = NodePath.join(dir, "deep-wt");
    const rollout = NodePath.join(deepDir, "rollout-1.jsonl");
    NodeFS.writeFileSync(rollout, `{"cwd":"${deepPath}"}\n`);

    const lines = await processCwds(okRunner(), {
      home: dir,
      runtimeDir: dir,
      procRoot: NodePath.join(dir, "missing-proc"),
      nowMs: NodeFS.statSync(rollout).mtimeMs,
    });
    expect(lines).toBeNull();
  });
});
