// oxlint-disable effecttsgo/node-builtin-import -- Unit and real-process tests for transient systemd worker scope ownership and reaping.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { claimLock, liveVersionedWorkers, versionWorkerLockPath } from "./processLocks.ts";
import {
  collectCgroupPids,
  isOwnedWorkerScopeUnit,
  isTransientScopeUnitName,
  parseTransientScopeFromCgroup,
  reapOwnWorkerScopeChildren,
  resolveOwnWorkerScope,
  stopDeadWorkerScopeUnit,
  workerScopeDescription,
} from "./workerScope.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function makeTmpDir(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTransientUnit(runtimeDir: string, unitName: string, body: string): void {
  const dir = NodePath.join(runtimeDir, "systemd", "transient");
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, unitName), body);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function spawnDisposableChild(script: string): NodeChildProcess.ChildProcess {
  const child = NodeChildProcess.spawn("bash", ["-c", script], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  cleanups.push(() => {
    if (child.pid && isPidAlive(child.pid)) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  });
  return child;
}

function waitForOutput(child: NodeChildProcess.ChildProcess, needle: string): Promise<void> {
  return new Promise((resolve) => {
    let text = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (text.includes(needle)) resolve();
    });
    child.once("exit", () => resolve());
  });
}

function waitForExit(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
}

describe("workerScope parsing and ownership", () => {
  it("formats sanitized worker scope descriptions", () => {
    expect(workerScopeDescription("1.2.3-abc")).toBe("ship-queue-worker:1.2.3-abc");
    expect(workerScopeDescription("bad/version with spaces")).toBe(
      "ship-queue-worker:bad_version_with_spaces",
    );
    expect(workerScopeDescription("")).toBe("ship-queue-worker:unknown");
  });

  it("matches only systemd transient run-*.scope unit names", () => {
    expect(isTransientScopeUnitName("run-p1234-i5678.scope")).toBe(true);
    expect(isTransientScopeUnitName("run-r0123abcd.scope")).toBe(true);
    expect(isTransientScopeUnitName("run-u42.scope")).toBe(true);
    expect(isTransientScopeUnitName("run-u42.service")).toBe(false);
    expect(isTransientScopeUnitName("t3code-terminal-720b8dff.scope")).toBe(false);
    expect(isTransientScopeUnitName("session-2.scope")).toBe(false);
    expect(isTransientScopeUnitName("../run-p1-i2.scope")).toBe(false);
  });

  it("parses valid cgroup v2 transient scopes and rejects services, terminals, and traversal", () => {
    expect(
      parseTransientScopeFromCgroup(
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/run-p100-i200.scope\n",
      ),
    ).toEqual({
      unitName: "run-p100-i200.scope",
      cgroupRelPath: "user.slice/user-1000.slice/user@1000.service/app.slice/run-p100-i200.scope",
    });

    expect(
      parseTransientScopeFromCgroup(
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/run-u99.service\n",
      ),
    ).toBeNull();
    expect(
      parseTransientScopeFromCgroup(
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/t3code-acp-abc.scope\n",
      ),
    ).toBeNull();
    expect(
      parseTransientScopeFromCgroup("0::/user.slice/../app.slice/run-p100-i200.scope\n"),
    ).toBeNull();
    expect(parseTransientScopeFromCgroup("1:name=systemd:/run-p100-i200.scope\n")).toBeNull();
  });

  it("verifies ownership strictly from the transient unit Description", () => {
    const runtimeDir = makeTmpDir("sq-runtime-");
    writeTransientUnit(
      runtimeDir,
      "run-p100-i200.scope",
      "[Unit]\nDescription=ship-queue-worker:v1\nCollectMode=inactive-or-failed\n",
    );
    writeTransientUnit(
      runtimeDir,
      "run-p100-i201.scope",
      "[Unit]\nDescription=browse relay\nCollectMode=inactive-or-failed\n",
    );
    writeTransientUnit(
      runtimeDir,
      "run-p100-i202.scope",
      "[Unit]\nDescription=/usr/bin/node worker.mjs\n",
    );

    expect(isOwnedWorkerScopeUnit("run-p100-i200.scope", runtimeDir)).toBe(true);
    expect(isOwnedWorkerScopeUnit("run-p100-i201.scope", runtimeDir)).toBe(false);
    expect(isOwnedWorkerScopeUnit("run-p100-i202.scope", runtimeDir)).toBe(false);
    expect(isOwnedWorkerScopeUnit("run-p100-i999.scope", runtimeDir)).toBe(false);
    expect(isOwnedWorkerScopeUnit("session-2.scope", runtimeDir)).toBe(false);
  });

  it("resolves own scope only when both cgroup and transient description match", () => {
    const tmp = makeTmpDir("sq-resolve-");
    const procCgroup = NodePath.join(tmp, "cgroup");
    NodeFS.writeFileSync(
      procCgroup,
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/run-p10-i20.scope\n",
    );
    expect(resolveOwnWorkerScope({ procCgroupPath: procCgroup, runtimeDir: tmp })).toBeNull();

    writeTransientUnit(tmp, "run-p10-i20.scope", "[Unit]\nDescription=ship-queue-worker:v2\n");
    expect(resolveOwnWorkerScope({ procCgroupPath: procCgroup, runtimeDir: tmp })).toEqual({
      unitName: "run-p10-i20.scope",
      cgroupRelPath: "user.slice/user-1000.slice/user@1000.service/app.slice/run-p10-i20.scope",
    });
  });

  it("collects unique PIDs recursively across nested cgroup directories and skips symlinks", () => {
    const root = makeTmpDir("sq-cg-");
    NodeFS.writeFileSync(NodePath.join(root, "cgroup.procs"), "1\n0\n42\n99\n42\n");
    const nested = NodePath.join(root, "sub");
    NodeFS.mkdirSync(nested);
    NodeFS.writeFileSync(NodePath.join(nested, "cgroup.procs"), "101\n99\n");
    const external = makeTmpDir("sq-cg-ext-");
    NodeFS.writeFileSync(NodePath.join(external, "cgroup.procs"), "777\n");
    NodeFS.symlinkSync(external, NodePath.join(root, "link-sub"));

    expect(collectCgroupPids(root).toSorted((a, b) => a - b)).toEqual([42, 99, 101]);
  });
});

describe("reapOwnWorkerScopeChildren", () => {
  it("sends SIGTERM to responsive children and escalates to SIGKILL for SIGTERM-ignoring children without touching selfPid", async () => {
    const tmp = makeTmpDir("sq-reap-");
    const unit = "run-p500-i600.scope";
    const relPath = `user.slice/app.slice/${unit}`;
    const cgroupRoot = NodePath.join(tmp, "cgroup-fs");
    const cgroupDir = NodePath.join(cgroupRoot, relPath);
    NodeFS.mkdirSync(cgroupDir, { recursive: true });
    writeTransientUnit(tmp, unit, "[Unit]\nDescription=ship-queue-worker:test\n");
    const procCgroup = NodePath.join(tmp, "proc-cgroup");
    NodeFS.writeFileSync(procCgroup, `0::/${relPath}\n`);

    const politeChild = spawnDisposableChild("printf READY\\n; exec sleep 60");
    const stubbornChild = spawnDisposableChild(
      "trap '' TERM; printf READY\\n; while true; do sleep 60; done",
    );
    const selfPid = process.pid;
    expect(politeChild.pid).toBeTypeOf("number");
    expect(stubbornChild.pid).toBeTypeOf("number");

    await Promise.all([waitForOutput(politeChild, "READY"), waitForOutput(stubbornChild, "READY")]);

    const politeExited = waitForExit(politeChild);
    const stubbornExited = waitForExit(stubbornChild);

    const writeProcs = () => {
      const live = [selfPid, politeChild.pid!, stubbornChild.pid!].filter(isPidAlive);
      NodeFS.writeFileSync(NodePath.join(cgroupDir, "cgroup.procs"), `${live.join("\n")}\n`);
    };
    writeProcs();
    politeChild.once("exit", writeProcs);
    stubbornChild.once("exit", writeProcs);

    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let sigkillSent = false;
    const result = await reapOwnWorkerScopeChildren({
      selfPid,
      cgroupRoot,
      procCgroupPath: procCgroup,
      runtimeDir: tmp,
      graceMs: 100,
      pollMs: 50,
      kill: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGKILL") sigkillSent = true;
        process.kill(pid, signal);
      },
      sleep: async () => {
        await politeExited;
        if (sigkillSent) await stubbornExited;
        writeProcs();
      },
    });

    await politeExited;
    await stubbornExited;

    expect(result.unitName).toBe(unit);
    expect(result.termed).toBe(2);
    expect(result.killed).toBeGreaterThanOrEqual(1);
    expect(result.remaining).toBe(0);
    expect(signals.some((s) => s.pid === selfPid)).toBe(false);
    expect(signals).toContainEqual({ pid: politeChild.pid!, signal: "SIGTERM" });
    expect(signals).toContainEqual({ pid: stubbornChild.pid!, signal: "SIGTERM" });
    expect(signals).toContainEqual({ pid: stubbornChild.pid!, signal: "SIGKILL" });
    expect(isPidAlive(politeChild.pid!)).toBe(false);
    expect(isPidAlive(stubbornChild.pid!)).toBe(false);
  });

  it("refuses to signal any PID when the scope is unowned or selfPid is absent from cgroup.procs", async () => {
    const tmp = makeTmpDir("sq-reap-guard-");
    const unit = "run-p501-i601.scope";
    const relPath = `user.slice/app.slice/${unit}`;
    const cgroupRoot = NodePath.join(tmp, "cgroup-fs");
    const cgroupDir = NodePath.join(cgroupRoot, relPath);
    NodeFS.mkdirSync(cgroupDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cgroupDir, "cgroup.procs"), "12345\n");
    const procCgroup = NodePath.join(tmp, "proc-cgroup");
    NodeFS.writeFileSync(procCgroup, `0::/${relPath}\n`);

    const signalled: number[] = [];
    const kill = (pid: number) => {
      signalled.push(pid);
    };

    // Unowned scope (browse relay)
    writeTransientUnit(tmp, unit, "[Unit]\nDescription=browse relay\n");
    const unowned = await reapOwnWorkerScopeChildren({
      selfPid: 12345,
      cgroupRoot,
      procCgroupPath: procCgroup,
      runtimeDir: tmp,
      kill,
    });
    expect(unowned).toEqual({ unitName: null, termed: 0, killed: 0, remaining: 0 });
    expect(signalled).toEqual([]);

    // Owned scope, but selfPid is not in cgroup.procs
    writeTransientUnit(tmp, unit, "[Unit]\nDescription=ship-queue-worker:v1\n");
    const foreign = await reapOwnWorkerScopeChildren({
      selfPid: 99999,
      cgroupRoot,
      procCgroupPath: procCgroup,
      runtimeDir: tmp,
      kill,
    });
    expect(foreign).toEqual({ unitName: unit, termed: 0, killed: 0, remaining: 0 });
    expect(signalled).toEqual([]);
  });
});

describe("stopDeadWorkerScopeUnit and lock persistence", () => {
  it("stops only verified owned dead worker scopes and never stops ownUnitName or unrelated scopes", () => {
    const runtimeDir = makeTmpDir("sq-stop-");
    writeTransientUnit(
      runtimeDir,
      "run-p700-i800.scope",
      "[Unit]\nDescription=ship-queue-worker:v3\n",
    );
    writeTransientUnit(runtimeDir, "run-p700-i801.scope", "[Unit]\nDescription=browse relay\n");

    const calls: Array<{
      bin: string;
      args: readonly string[];
      runtimeEnv: string | undefined;
    }> = [];
    const fakeSpawn = ((
      bin: string,
      args: readonly string[],
      opts?: { env?: NodeJS.ProcessEnv },
    ) => {
      calls.push({ bin, args, runtimeEnv: opts?.env?.XDG_RUNTIME_DIR });
      return { status: 0 };
    }) as unknown as typeof NodeChildProcess.spawnSync;

    expect(
      stopDeadWorkerScopeUnit("run-p700-i800.scope", {
        runtimeDir,
        ownUnitName: "run-p700-i800.scope",
        systemctlBin: "/usr/bin/systemctl",
        spawnSync: fakeSpawn,
      }),
    ).toBe(false);
    expect(
      stopDeadWorkerScopeUnit("run-p700-i801.scope", {
        runtimeDir,
        ownUnitName: null,
        systemctlBin: "/usr/bin/systemctl",
        spawnSync: fakeSpawn,
      }),
    ).toBe(false);
    expect(calls).toEqual([]);

    expect(
      stopDeadWorkerScopeUnit("run-p700-i800.scope", {
        runtimeDir,
        ownUnitName: "run-p999-i999.scope",
        env: {},
        systemctlBin: "/usr/bin/systemctl",
        spawnSync: fakeSpawn,
      }),
    ).toBe(true);
    expect(calls).toEqual([
      {
        bin: "/usr/bin/systemctl",
        args: ["--user", "stop", "--no-block", "run-p700-i800.scope"],
        runtimeEnv: runtimeDir,
      },
    ]);

    // Refuses to stop when holderPid is still listed in the unit's cgroup.procs (false-negative isAlive guard).
    const cgroupRoot = makeTmpDir("sq-stop-cg-");
    const unitDir = NodePath.join(
      cgroupRoot,
      "user.slice",
      "user-1000.slice",
      "user@1000.service",
      "app.slice",
      "run-p700-i800.scope",
    );
    NodeFS.mkdirSync(unitDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(unitDir, "cgroup.procs"), "55555\n66666\n");
    calls.length = 0;

    expect(
      stopDeadWorkerScopeUnit("run-p700-i800.scope", {
        holderPid: 55555,
        cgroupRoot,
        uid: 1000,
        runtimeDir,
        ownUnitName: null,
        env: {},
        systemctlBin: "/usr/bin/systemctl",
        spawnSync: fakeSpawn,
      }),
    ).toBe(false);
    expect(calls).toEqual([]);

    // Once holderPid exits cgroup.procs (leaving only an orphan PID), stopping proceeds.
    NodeFS.writeFileSync(NodePath.join(unitDir, "cgroup.procs"), "66666\n");
    expect(
      stopDeadWorkerScopeUnit("run-p700-i800.scope", {
        holderPid: 55555,
        cgroupRoot,
        uid: 1000,
        runtimeDir,
        ownUnitName: null,
        env: {},
        systemctlBin: "/usr/bin/systemctl",
        spawnSync: fakeSpawn,
      }),
    ).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("persists validated scopeUnit in worker lock JSON and prunes stale dead worker locks", () => {
    const root = makeTmpDir("sq-lock-scope-");
    const lockPath = versionWorkerLockPath(root, "v1");
    const holder = { pid: 44444, startTicks: "12345" };
    expect(claimLock(lockPath, holder, () => false, { scopeUnit: "run-p444-i555.scope" })).toBe(
      true,
    );
    const saved = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    expect(saved.pid).toBe(44444);
    expect(saved.startTicks).toBe("12345");
    expect(saved.scopeUnit).toBe("run-p444-i555.scope");

    // Invalid scopeUnit names are ignored on write.
    const invalidPath = versionWorkerLockPath(root, "v2");
    expect(
      claimLock(invalidPath, { pid: 44445, startTicks: "12346" }, () => false, {
        scopeUnit: "session-2.scope",
      }),
    ).toBe(true);
    const savedInvalid = JSON.parse(NodeFS.readFileSync(invalidPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(savedInvalid.scopeUnit).toBeUndefined();

    // Dead locks are pruned on read.
    expect(liveVersionedWorkers(root, () => false)).toEqual([]);
    expect(NodeFS.existsSync(lockPath)).toBe(false);
    expect(NodeFS.existsSync(invalidPath)).toBe(false);
  });
});
