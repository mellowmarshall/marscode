// oxlint-disable effecttsgo/node-builtin-import -- Runs the pure-stdlib Python unittest suite for packages/rsi-core.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);
const RSI_CORE_DIR = NodePath.join(REPO_ROOT, "packages", "rsi-core");

describe("marscode_rsi Python stdlib core", () => {
  it("passes its unittest suite under system python3", () => {
    const res = NodeChildProcess.spawnSync(
      "python3",
      ["-B", "-m", "unittest", "discover", "-s", NodePath.join(RSI_CORE_DIR, "tests"), "-v"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, PYTHONPATH: RSI_CORE_DIR },
      },
    );
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    expect(res.stderr).toMatch(/\bRan \d+ tests?\b/);
  });
});
