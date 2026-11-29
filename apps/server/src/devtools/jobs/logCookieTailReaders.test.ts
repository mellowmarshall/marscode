// @effect-diagnostics nodeBuiltinImport:off - Temp log files for tail reader tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";

import { ingestCommandOutputFrame } from "./BackgroundJobOutput.ts";
import { resolveCernoTailLines } from "./cernoSnapshotReader.ts";
import { openValidatedLogFile } from "./logFileGuard.ts";
import { AdaptiveLogTailer } from "./LogTailer.ts";
import { createManagedJobRecord } from "./managedJobHelpers.ts";

// Neutral synthetic cookie value, built at run time.
const SID = `sid0${"x1".repeat(10)}`;
const dirs: string[] = [];

function tempLog(content: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cookie-tail-"));
  dirs.push(dir);
  const file = NodePath.join(dir, "job.log");
  NodeFS.writeFileSync(file, content);
  return file;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe("tail readers keep cookie context", () => {
  it("redacts a long line before the tailer clips it", async () => {
    // The value comes first and the record name sits past the 512-character clip.
    const record = JSON.stringify({ value: `sid=${SID}`, pad: "p".repeat(600), name: "Cookie" });
    const file = tempLog(`${record}\n`);
    const opened = await openValidatedLogFile({
      explicitPath: file,
      isWorkspaceAllowed: async () => false,
      scopedRoots: [NodePath.dirname(file)],
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const tailer = new AdaptiveLogTailer({
      file: opened.file,
      config: { format: "kv" },
      isWorkspaceAllowed: async () => false,
      scopedRoots: [NodePath.dirname(file)],
      onBatch: () => undefined,
    });
    await tailer.flushNow();
    await tailer.close();
    const lines = tailer.getTailLines().join("\n");
    expect(lines).not.toContain(SID);
    expect(lines).toContain("[REDACTED]");
  });

  it("drops the partial first line of a cerno log read that starts mid-file", async () => {
    // The 8 KiB read window starts inside this line, after its Cookie header name.
    const first = `Cookie: ${"y".repeat(9000)}; sid=${SID}`;
    const file = tempLog(`${first}\nlast line\n`);
    const lines = await resolveCernoTailLines(
      { tail: "" } as Parameters<typeof resolveCernoTailLines>[0],
      file,
      async () => true,
    );
    expect(lines.join("\n")).not.toContain(SID);
    expect(lines).toContain("last line");
  });

  it("keeps the discard state of an oversized line across a replace frame", () => {
    const record = createManagedJobRecord({
      id: "bg:cookie-discard",
      threadId: "t-cookie",
      backing: "command-item",
      command: "run",
      kind: "test",
      title: "Run",
      host: "host-a",
      startedAtIso: "2026-11-22T15:00:00Z",
    });
    const now = 1_700_000_000_000;
    ingestCommandOutputFrame(record, { kind: "replace", text: `Cookie: ${"y".repeat(9000)}` }, now);
    ingestCommandOutputFrame(record, { kind: "append", text: `; sid=${SID}\nnext line\n` }, now);
    const shown = record.streamTailLines.join("\n");
    expect(shown).not.toContain(SID);
    expect(shown).toContain("next line");
  });

  it("redacts a curl cookie value continued onto the next streamed line", () => {
    const record = createManagedJobRecord({
      id: "bg:cookie-continued",
      threadId: "t-cookie",
      backing: "command-item",
      command: "run",
      kind: "test",
      title: "Run",
      host: "host-a",
      startedAtIso: "2026-11-22T15:00:00Z",
    });
    const text = `curl -b sid=\\\n${SID} https://example.test\n`;
    ingestCommandOutputFrame(record, { kind: "append", text }, 1_700_000_000_000);
    const shown = record.streamTailLines.join("\n");
    expect(shown).not.toContain(SID);
    expect(shown).toContain("https://example.test");
  });
});
