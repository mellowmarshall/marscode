// oxlint-disable effecttsgo/node-builtin-import -- The test setup guard refuses to spawn playbook or ship-queue with the real HOME.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  cleanupTempHomes,
  REAL_HOME_DIR,
  realHomeCliSpawnProblem,
  tempHomeEnv,
} from "./cliHome.ts";

const dirs: string[] = [];
afterEach(() => {
  cleanupTempHomes();
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** Empty stand-ins at the CLI entry paths: running one does nothing. */
function standIns(): { readonly scripts: string[]; readonly binary: string } {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cli-home-guard-"));
  dirs.push(dir);
  const scripts = [
    "packages/playbook/src/bin.ts",
    "packages/ship-queue/src/cli.ts",
    "packages/playbook/dist/bin.mjs",
  ].map((rel) => {
    const file = NodePath.join(dir, rel);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, "");
    return file;
  });
  const binary = NodePath.join(dir, "bin", "ship-queue");
  NodeFS.mkdirSync(NodePath.dirname(binary), { recursive: true });
  NodeFS.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return { scripts, binary };
}

describe("spawned CLI home guard (test setup)", () => {
  it("throws at the spawn when a MarsCode CLI gets the real HOME: explicit, missing, or inherited", () => {
    const { scripts, binary } = standIns();
    for (const script of scripts) {
      for (const env of [{ ...process.env, HOME: REAL_HOME_DIR }, { PATH: "/usr/bin:/bin" }]) {
        expect(() => NodeChildProcess.spawnSync(process.execPath, [script], { env })).toThrow(
          /real HOME/,
        );
      }
    }
    expect(() => NodeChildProcess.execFileSync(binary, [], { env: {} })).toThrow(/real HOME/);
    expect(() => NodeChildProcess.spawn(binary, [], { env: { HOME: REAL_HOME_DIR } })).toThrow(
      /real HOME/,
    );
    if (NodePath.resolve(process.env.HOME ?? REAL_HOME_DIR) === REAL_HOME_DIR) {
      expect(() => NodeChildProcess.spawnSync(process.execPath, [scripts[0]!])).toThrow(
        /real HOME/,
      );
    }
  });

  it("runs the spawn with a temporary HOME and XDG dirs, and ignores data words and other commands", () => {
    const { scripts, binary } = standIns();
    const env = tempHomeEnv();
    expect(env.HOME).not.toBe(REAL_HOME_DIR);
    expect(env.XDG_STATE_HOME?.startsWith(env.HOME!)).toBe(true);
    for (const script of scripts) {
      expect(NodeChildProcess.spawnSync(process.execPath, [script], { env }).status).toBe(0);
    }
    expect(NodeChildProcess.spawnSync(binary, [], { env }).status).toBe(0);
    const realEnv = { HOME: REAL_HOME_DIR };
    expect(realHomeCliSpawnProblem("git", ["diff", "--", "config/playbook"], realEnv)).toBeNull();
    expect(
      realHomeCliSpawnProblem("bash", ["-c", 'printf %q "$1"', "_", scripts[2]!], realEnv),
    ).toBeNull();
  });

  it("preserves util.promisify.custom on execFile while still enforcing the real HOME guard", async () => {
    const { binary } = standIns();
    const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
    await expect(execFileAsync(binary, [], { env: { HOME: REAL_HOME_DIR } })).rejects.toThrow(
      /real HOME/,
    );
    const result = await execFileAsync(process.execPath, ["-e", 'process.stdout.write("ok")']);
    expect(result).toEqual({ stdout: "ok", stderr: "" });
  });
});
