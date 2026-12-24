// oxlint-disable effecttsgo/node-builtin-import -- Real lock files for the per-repo deploy lane.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { claimDeployLane, releaseDeployLane, waitForDeployLane } from "./deployLane.ts";
import { claimLock, lockHolder } from "./processLocks.ts";

const dirs: string[] = [];
const self = { pid: process.pid, startTicks: "1" };
const other = { pid: process.pid, startTicks: "2" };

afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function lockFile(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-lane-"));
  dirs.push(dir);
  return NodePath.join(dir, "deploy.lock");
}

describe("deploy lane", () => {
  it("refuses a second claim from the same process until the first is released", () => {
    const lockPath = lockFile();
    expect(claimDeployLane(lockPath, self, () => true)).toBe(true);
    expect(claimDeployLane(lockPath, self, () => true)).toBe(false);
    expect(lockHolder(lockPath)).toEqual(self);
    releaseDeployLane(lockPath, self);
    expect(claimDeployLane(lockPath, self, () => true)).toBe(true);
    releaseDeployLane(lockPath, self);
  });

  it("waits for a live holder in another process, up to its limit, and ignores a dead one", async () => {
    const lockPath = lockFile();
    claimLock(lockPath, other, () => true);
    let waits = 0;
    const wait = (isAlive: () => boolean) =>
      waitForDeployLane({
        lockPath,
        self,
        isAlive,
        onWait: () => {
          waits += 1;
        },
        pollMs: 5,
        timeoutMs: 30,
      });
    expect(await wait(() => true)).toBe("timeout");
    expect(waits).toBe(1);
    expect(await wait(() => false)).toBe("free");
    expect(waits).toBe(1);
  });
});
