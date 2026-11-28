// @effect-diagnostics nodeBuiltinImport:off - runs the real typecheck against the checkout.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const marketingDir = NodePath.resolve(import.meta.dirname, "..");
const dotAstro = NodePath.join(marketingDir, ".astro");

// Every file under .astro/ with its size and mtime; empty when the folder is missing.
function dotAstroState() {
  if (!NodeFS.existsSync(dotAstro)) return [];
  return NodeFS.readdirSync(dotAstro, { recursive: true })
    .map(String)
    .sort()
    .map((file) => {
      const stat = NodeFS.statSync(NodePath.join(dotAstro, file));
      return `${file} ${stat.isDirectory() ? "dir" : `${stat.size} ${stat.mtimeMs}`}`;
    });
}

describe("marketing typecheck", () => {
  it("runs astro check without writing .astro/ into the checkout", () => {
    const before = dotAstroState();
    // A temp folder of its own, so a typecheck running beside this test can't show up in it.
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-marketing-check-test-"));
    try {
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(marketingDir, "scripts", "typecheck.mjs")],
        {
          cwd: marketingDir,
          encoding: "utf8",
          env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
        },
      );
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("0 errors");
      // Diagnostics name the real files, and the scratch copy is gone once the check ends.
      expect(result.stdout).toContain(marketingDir);
      expect(result.stdout).not.toContain(temp);
      // Node may keep its compile cache here too; only the copy matters.
      expect(
        NodeFS.readdirSync(temp).filter((name) => name.startsWith("t3-marketing-check-")),
      ).toEqual([]);
      expect(dotAstroState()).toEqual(before);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });
});
