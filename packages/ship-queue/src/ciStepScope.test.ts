// oxlint-disable effecttsgo/node-builtin-import -- Real bash and systemd-run tests for remote CI step scope teardown.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { shellSingleQuote } from "@t3tools/ssh/command";
import { describe, expect, it } from "vite-plus/test";

import { buildRemoteSlotDropScript } from "./ciSlotRemote.ts";
import {
  buildRemoteDropJobScopesScript,
  buildRemoteStepScopeExecScript,
  remoteStepScopePrefix,
} from "./ciStepScope.ts";

function hasWorkingUserSystemd(): boolean {
  if (!NodeFS.existsSync("/usr/bin/systemd-run") || !NodeFS.existsSync("/usr/bin/systemctl")) {
    return false;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const xdg = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const res = NodeChildProcess.spawnSync("/usr/bin/systemctl", ["--user", "show-environment"], {
    env: { ...process.env, XDG_RUNTIME_DIR: xdg },
    stdio: "ignore",
  });
  return res.status === 0;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const userSystemdAvailable = hasWorkingUserSystemd();

describe("ciStepScope", () => {
  it("keeps numeric job IDs exact and hashes non-plain IDs to prevent prefix collisions", () => {
    expect(remoteStepScopePrefix("40")).toBe("sq-ci-40-");
    expect(remoteStepScopePrefix("405")).toBe("sq-ci-405-");
    expect(remoteStepScopePrefix("40-sub").startsWith("sq-ci-40-")).toBe(false);
    expect(remoteStepScopePrefix("40-sub")).not.toBe(remoteStepScopePrefix("40_sub"));
    expect(remoteStepScopePrefix("a".repeat(80)).length).toBeLessThanOrEqual(56);
    expect(remoteStepScopePrefix("40.beta")).toMatch(/^sq-ci-[A-Za-z0-9_]+-$/);
  });

  it("falls back cleanly and preserves exit code when user systemd is unavailable", () => {
    const script = [
      `sq_cmd=(bash -c 'echo hello; exit 17')`,
      buildRemoteStepScopeExecScript("fallback-job"),
    ].join("\n");
    const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", XDG_RUNTIME_DIR: "/nonexistent-xdg-dir" },
    });
    expect(res.status).toBe(17);
    expect(res.stdout).toContain("hello");
  });

  it.skipIf(!userSystemdAvailable)(
    "stops a setsid background descendant when the remote step exits",
    () => {
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-scope-test-"));
      const pidFile = NodePath.join(tmp, "child.pid");
      let childPid = 0;
      try {
        const inner = `setsid sleep 120 </dev/null >/dev/null 2>&1 & echo $! > ${shellSingleQuote(pidFile)}; exit 9`;
        const script = [
          `sq_cmd=(bash -c ${shellSingleQuote(inner)})`,
          buildRemoteStepScopeExecScript(`scope_${process.pid}`),
        ].join("\n");
        const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
          encoding: "utf8",
        });
        expect(res.status).toBe(9);
        childPid = Number.parseInt(NodeFS.readFileSync(pidFile, "utf8").trim(), 10);
        expect(childPid).toBeGreaterThan(1);
        expect(isPidAlive(childPid)).toBe(false);
      } finally {
        if (childPid > 1 && isPidAlive(childPid)) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {
            // already exited
          }
        }
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!userSystemdAvailable)(
    "stops only the matching job scope during drop and ignores other jobs",
    () => {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const xdg = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
      const env = { ...process.env, XDG_RUNTIME_DIR: xdg };
      const jobA = `${process.pid}01`;
      const jobB = `${process.pid}010`;
      const unitA = `${remoteStepScopePrefix(jobA)}1-1`;
      const unitB = `${remoteStepScopePrefix(jobB)}1-1`;
      const procA = NodeChildProcess.spawn(
        "/usr/bin/systemd-run",
        ["--user", "--scope", "--quiet", "--collect", `--unit=${unitA}`, "--", "sleep", "120"],
        { env, stdio: "ignore" },
      );
      const procB = NodeChildProcess.spawn(
        "/usr/bin/systemd-run",
        ["--user", "--scope", "--quiet", "--collect", `--unit=${unitB}`, "--", "sleep", "120"],
        { env, stdio: "ignore" },
      );
      try {
        const waitUnit = (unit: string) => {
          for (let i = 0; i < 40; i += 1) {
            const check = NodeChildProcess.spawnSync(
              "/usr/bin/systemctl",
              ["--user", "is-active", "--quiet", `${unit}.scope`],
              { env },
            );
            if (check.status === 0) return;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          }
          throw new Error(`unit ${unit}.scope did not become active`);
        };
        waitUnit(unitA);
        waitUnit(unitB);
        const drop = NodeChildProcess.spawnSync(
          "bash",
          ["-c", buildRemoteDropJobScopesScript(jobA)],
          {
            env,
            encoding: "utf8",
          },
        );
        expect(drop.status, drop.stderr).toBe(0);
        const stateA = NodeChildProcess.spawnSync(
          "/usr/bin/systemctl",
          ["--user", "is-active", `${unitA}.scope`],
          { env, encoding: "utf8" },
        );
        const stateB = NodeChildProcess.spawnSync(
          "/usr/bin/systemctl",
          ["--user", "is-active", `${unitB}.scope`],
          { env, encoding: "utf8" },
        );
        expect(stateA.status).not.toBe(0);
        expect(stateB.stdout.trim()).toBe("active");
      } finally {
        NodeChildProcess.spawnSync(
          "/usr/bin/systemctl",
          ["--user", "stop", `${unitA}.scope`, `${unitB}.scope`],
          {
            env,
            stdio: "ignore",
          },
        );
        procA.kill("SIGKILL");
        procB.kill("SIGKILL");
      }
    },
  );

  it.skipIf(!userSystemdAvailable)(
    "uses bash UID under an empty PATH without XDG_RUNTIME_DIR",
    () => {
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-scope-uid-"));
      const pidFile = NodePath.join(tmp, "child.pid");
      let childPid = 0;
      try {
        const inner = `/usr/bin/setsid /bin/sleep 120 </dev/null >/dev/null 2>&1 & echo $! > ${shellSingleQuote(pidFile)}; exit 5`;
        const script = [
          `sq_cmd=(/bin/bash -c ${shellSingleQuote(inner)})`,
          buildRemoteStepScopeExecScript(`uid_${process.pid}`),
        ].join("\n");
        const res = NodeChildProcess.spawnSync("/bin/bash", ["-c", script], {
          encoding: "utf8",
          env: { PATH: "" },
        });
        expect(res.status).toBe(5);
        childPid = Number.parseInt(NodeFS.readFileSync(pidFile, "utf8").trim(), 10);
        expect(childPid).toBeGreaterThan(1);
        expect(isPidAlive(childPid)).toBe(false);
      } finally {
        if (childPid > 1 && isPidAlive(childPid)) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {
            // already exited
          }
        }
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it("stops job scopes before releasing slot-0 lease or deleting ephemeral worktrees", () => {
    const slotDrop = buildRemoteSlotDropScript({
      setup: "",
      clone: "/tmp/clone",
      worktree: "/tmp/wt",
      jobId: "42",
      slotMode: "slot-0",
      dataRootShell: "/tmp/data",
      key: "org_repo",
      ephemeralBranch: "ship-queue-ci-42",
      refs: [],
    });
    expect(slotDrop.indexOf("sq_drop_job_scopes")).toBeGreaterThanOrEqual(0);
    expect(slotDrop.indexOf("sq_drop_job_scopes")).toBeLessThan(slotDrop.indexOf("release_lease"));

    const ephDrop = buildRemoteSlotDropScript({
      setup: "",
      clone: "/tmp/clone",
      worktree: "/tmp/wt",
      jobId: "42",
      slotMode: "ephemeral",
      dataRootShell: "/tmp/data",
      key: "org_repo",
      ephemeralBranch: "ship-queue-ci-42",
      refs: [],
    });
    expect(ephDrop.indexOf("sq_drop_job_scopes")).toBeGreaterThanOrEqual(0);
    expect(ephDrop.indexOf("sq_drop_job_scopes")).toBeLessThan(
      ephDrop.indexOf("git worktree remove"),
    );
  });
});
