// oxlint-disable effecttsgo/node-builtin-import -- Runs Python unittest, Ruff, ty, and static audit for packages/rsi-core.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);
const RSI_CORE_DIR = NodePath.join(REPO_ROOT, "packages", "rsi-core");
const TOOL_TIMEOUT_MS = 60_000;

const hasUv = () =>
  NodeChildProcess.spawnSync("uv", ["--version"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 10_000,
  }).status === 0;

const runPythonTool = (tool: string, uvPackage: string, args: ReadonlyArray<string>) => {
  const viaUv = hasUv();
  const cmd = viaUv ? "uv" : tool;
  const fullArgs = viaUv ? ["--no-config", "tool", "run", uvPackage, ...args] : [...args];
  const res = NodeChildProcess.spawnSync(cmd, fullArgs, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: TOOL_TIMEOUT_MS,
    env: { ...process.env, PYTHONPATH: RSI_CORE_DIR },
  });
  expect(
    res.error,
    `failed to run ${tool} (uv=${String(viaUv)}): ${String(res.error?.message ?? res.error)}`,
  ).toBeUndefined();
  expect(res.status, `${cmd} ${fullArgs.join(" ")}\n${res.stdout}\n${res.stderr}`).toBe(0);
};

describe("marscode_rsi Python stdlib core", () => {
  it("passes its unittest suite under system python3", () => {
    const res = NodeChildProcess.spawnSync(
      "python3",
      ["-B", "-m", "unittest", "discover", "-s", NodePath.join(RSI_CORE_DIR, "tests"), "-v"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: TOOL_TIMEOUT_MS,
        env: { ...process.env, PYTHONPATH: RSI_CORE_DIR },
      },
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stderr).toMatch(/\bRan \d+ tests?\b/);
  });

  it(
    "passes Ruff lint and routine unused-code checks (F,E9,W,B,UP)",
    () => {
      runPythonTool("ruff", "ruff@0.15.12", [
        "check",
        "--no-cache",
        "--select",
        "F,E9,W,B,UP",
        "packages/rsi-core",
      ]);
    },
    TOOL_TIMEOUT_MS,
  );

  it(
    "passes ty static typecheck against Python 3.12",
    () => {
      runPythonTool("ty", "ty@0.0.1-alpha.14", [
        "check",
        "--python-version",
        "3.12",
        "--extra-search-path",
        "packages/rsi-core",
        "packages/rsi-core",
      ]);
    },
    TOOL_TIMEOUT_MS,
  );

  it("passes pure-stdlib dependency and dead-code static audit", () => {
    const res = NodeChildProcess.spawnSync(
      "python3",
      ["-B", NodePath.join(RSI_CORE_DIR, "tests", "check_static.py")],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: TOOL_TIMEOUT_MS,
        env: { ...process.env, PYTHONPATH: RSI_CORE_DIR },
      },
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stdout).toMatch(/check_static: ok/);
  });
});
