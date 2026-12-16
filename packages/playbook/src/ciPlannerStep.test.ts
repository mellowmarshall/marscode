// oxlint-disable effecttsgo/node-builtin-import -- Exercises runPlannerStep against real bash child processes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { runPlannerStep } from "./ciPlannerStep.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "playbook-planner-step-"));
  tempDirs.push(dir);
  return dir;
}

describe("runPlannerStep", () => {
  it("scrubs credential env vars while preserving ordinary env vars and stdin", async () => {
    const dir = makeTempDir();
    const res = await runPlannerStep(
      {
        PATH: process.env.PATH,
        HOME: dir,
        PLAN_FLAG: "keep-me",
        GITHUB_TOKEN: "ghp_secret",
        OPENAI_API_KEY: "sk-secret",
        MY_CUSTOM_SECRET: "nope",
      },
      dir,
      'printf "flag=%s gh=%s openai=%s custom=%s\\n" "$PLAN_FLAG" "${GITHUB_TOKEN:-}" "${OPENAI_API_KEY:-}" "${MY_CUSTOM_SECRET:-}"; cat',
      { input: "a.ts\nb.sh\n", limitSeconds: 10 },
    );
    expect(res).toMatchObject({
      code: 0,
      stdout: "flag=keep-me gh= openai= custom=\na.ts\nb.sh\n",
      why: null,
    });
  });

  it("reports exit 127 as did-not-start with diagnostic tail", async () => {
    const dir = makeTempDir();
    const res = await runPlannerStep(
      { PATH: process.env.PATH },
      dir,
      "definitely_missing_planner_binary_xyz",
      { limitSeconds: 10 },
    );
    expect(res.code).toBeNull();
    expect(res.why).toContain("it could not start:");
  });

  it("kills the entire detached process group on timeout", async () => {
    const dir = makeTempDir();
    const pidFile = NodePath.join(dir, "grandchild.pid");
    const res = await runPlannerStep(
      { PATH: process.env.PATH },
      dir,
      `sleep 30 & echo $! > "${pidFile}"; wait`,
      { limitSeconds: 1 },
    );
    expect(res.code).toBeNull();
    expect(res.why).toBe("it did not finish in 1 s");
    const grandchildPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    await expect
      .poll(() => {
        try {
          process.kill(grandchildPid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
  });
});
