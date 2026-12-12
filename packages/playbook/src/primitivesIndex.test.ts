// oxlint-disable effecttsgo/node-builtin-import -- Real git worktree tests for Playbook Primitives Index (PLAYBOOK §4.3 & §12).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { runPlaybookCli } from "./cli.ts";
import { runChallenge } from "./challenger.ts";
import { verifyPrimitivesIndex } from "./primitivesIndex.ts";
import {
  formatPrimitivesIndex,
  parsePrimitivesIndex,
  searchPrimitivesIndex,
} from "./primitivesSchema.ts";

const tempDirs: string[] = [];

function mkRepo(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pb-primitives-"));
  tempDirs.push(dir);
  const runGit = (args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
  runGit(["init", "-q", "-b", "main"]);
  runGit(["config", "user.email", "test@example.com"]);
  runGit(["config", "user.name", "Test"]);
  return dir;
}

function commitAll(dir: string, message: string): string {
  const runGit = (args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      stdio: "pipe",
    });
  runGit(["add", "-A"]);
  runGit(["commit", "-q", "-m", message]);
  return runGit(["rev-parse", "HEAD"]).trim();
}

function writeFile(dir: string, rel: string, content: string): void {
  const full = NodePath.join(dir, rel);
  NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
  NodeFS.writeFileSync(full, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("primitivesIndex", () => {
  it("verifies valid primitives.json paths and exports, and rejects missing files, missing exports, and symlink escapes", () => {
    const dir = mkRepo();
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pb-primitives-out-"));
    tempDirs.push(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "escape.ts"), "export function leak() {}\n");

    writeFile(
      dir,
      "src/formatBytes.ts",
      [
        "export function formatBytes(n: number): string {",
        "  if (n < 1024) return `${n} B`;",
        "  return `${(n / 1024).toFixed(1)} KB`;",
        "}",
        "const helper = (n: number) => n * 2;",
        "export { helper as formatDouble };",
      ].join("\n"),
    );
    NodeFS.symlinkSync(NodePath.join(outside, "escape.ts"), NodePath.join(dir, "src/escape.ts"));

    writeFile(
      dir,
      "primitives.json",
      JSON.stringify(
        {
          schema: 1,
          groups: [
            {
              id: "formatting",
              title: "Formatting",
              entries: [
                {
                  path: "src/formatBytes.ts",
                  exports: ["formatBytes", "formatDouble"],
                  useFor: "Human-readable byte labels",
                  replaces: ["ad-hoc byte division"],
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
    );

    const ok = verifyPrimitivesIndex(dir);
    expect(ok).toMatchObject({ ok: true, fileCount: 1, exportCount: 2, findings: [] });

    // Missing export + symlink file both fail closed.
    writeFile(
      dir,
      "primitives.json",
      JSON.stringify({
        schema: 1,
        groups: [
          {
            id: "formatting",
            title: "Formatting",
            entries: [
              {
                path: "src/formatBytes.ts",
                exports: ["formatBytes", "missingSymbol"],
                useFor: "Byte formatting",
              },
              {
                path: "src/escape.ts",
                exports: ["leak"],
                useFor: "Symlink escape",
              },
            ],
          },
        ],
      }),
    );
    const bad = verifyPrimitivesIndex(dir);
    expect(bad.ok).toBe(false);
    expect(bad.findings.map((f) => f.kind)).toEqual(["missing_export", "missing_file"]);
  });

  it("rejects schema errors including duplicate keys and path traversal", () => {
    const dup = parsePrimitivesIndex('{"schema": 1, "schema": 1, "groups": []}');
    expect(dup.index).toBeNull();
    expect(dup.findings[0]?.detail).toContain("duplicate key");

    const traversal = parsePrimitivesIndex(
      JSON.stringify({
        schema: 1,
        groups: [
          {
            id: "bad",
            title: "Bad",
            entries: [{ path: "../outside.ts", exports: ["foo"], useFor: "escape" }],
          },
        ],
      }),
    );
    expect(traversal.index).toBeNull();
    expect(traversal.findings[0]?.detail).toContain("clean relative path");
  });

  it("flags helper name collisions and copy-pasted primitive bodies in changed non-test files", () => {
    const dir = mkRepo();
    const primitiveBody = [
      "export function formatClockLabel(raw: string): string {",
      "  const parsedTimestamp = Date.parse(raw);",
      "  if (!Number.isFinite(parsedTimestamp)) return raw;",
      "  const targetDate = new Date(parsedTimestamp);",
      "  const formattedHours = String(targetDate.getHours()).padStart(2, '0');",
      "  const formattedMinutes = String(targetDate.getMinutes()).padStart(2, '0');",
      "  const formattedMonth = String(targetDate.getMonth() + 1).padStart(2, '0');",
      "  const formattedDay = String(targetDate.getDate()).padStart(2, '0');",
      "  const combinedLabel = `${formattedMonth}/${formattedDay} ${formattedHours}:${formattedMinutes}`;",
      "  return combinedLabel.trim();",
      "}",
    ].join("\n");
    writeFile(dir, "src/time.ts", primitiveBody);
    writeFile(
      dir,
      "primitives.json",
      JSON.stringify({
        schema: 1,
        groups: [
          {
            id: "time",
            title: "Time",
            entries: [
              {
                path: "src/time.ts",
                exports: ["formatClockLabel"],
                useFor: "Localized clock display",
              },
            ],
          },
        ],
      }),
    );
    const baseSha = commitAll(dir, "base");

    // 1. Exact name collision in a changed feature file.
    writeFile(
      dir,
      "src/featureA.ts",
      "function formatClockLabel(x: string): string {\n  return x;\n}\nexport const out = formatClockLabel('now');\n",
    );
    // 2. Copy-pasted body under a different function name in another changed file.
    writeFile(
      dir,
      "src/featureB.ts",
      primitiveBody.replace("export function formatClockLabel", "function formatLocalStamp"),
    );
    // 3. Test file defining the same name is ignored.
    writeFile(dir, "src/featureA.test.ts", "function formatClockLabel(x: string) { return x; }\n");

    const res = verifyPrimitivesIndex(dir, { baseRef: baseSha });
    expect(res.ok).toBe(false);
    expect(res.checkedChangedFiles).toBe(2);
    expect(res.findings).toEqual([
      expect.objectContaining({ kind: "name_collision", path: "src/featureA.ts" }),
      expect.objectContaining({ kind: "duplicate_body", path: "src/featureB.ts" }),
    ]);
  });

  it("supports CLI search, --check, and injects primitives.json into playbook challenge surfaces", async () => {
    const dir = mkRepo();
    writeFile(dir, "src/clock.ts", "export function useNowSecond(): number { return 0; }\n");
    writeFile(
      dir,
      "primitives.json",
      JSON.stringify({
        schema: 1,
        groups: [
          {
            id: "time-and-clocks",
            title: "Time & Clocks",
            entries: [
              {
                path: "src/clock.ts",
                exports: ["useNowSecond"],
                useFor: "Shared 1s live clock",
                replaces: ["setInterval(1000)"],
              },
            ],
          },
        ],
      }),
    );
    const baseSha = commitAll(dir, "init");
    writeFile(dir, "src/app.ts", "export const v = 1;\n");
    const tipSha = commitAll(dir, "feat");

    const out: string[] = [];
    const err: string[] = [];
    const io = {
      out: (t: string) => void out.push(t),
      err: (t: string) => void err.push(t),
      env: process.env,
      cwd: dir,
    };

    expect(await runPlaybookCli(["primitives", "--check", "--base", baseSha], io)).toBe(0);
    expect(out.at(-1)).toContain(
      "primitives: ok (1 modules, 1 exports verified, 1 changed files clean)",
    );

    out.length = 0;
    expect(await runPlaybookCli(["primitives", "setInterval"], io)).toBe(0);
    expect(out.join("\n")).toContain("useNowSecond");

    const parsed = parsePrimitivesIndex(
      NodeFS.readFileSync(NodePath.join(dir, "primitives.json"), "utf8"),
    );
    expect(formatPrimitivesIndex(searchPrimitivesIndex(parsed.index!, "clock"))).toContain(
      "src/clock.ts",
    );

    const challenge = await runChallenge({
      root: dir,
      repo: "sample",
      bypasses: {},
      model: null,
      now: "2026-11-30T00:00:00Z",
      stateDir: dir,
      base: baseSha,
      tip: tipSha,
    });
    expect(challenge.prompt).toContain("Canonical Primitives (primitives.json):");
    expect(challenge.prompt).toContain("src/clock.ts [useNowSecond]");
  });
});
