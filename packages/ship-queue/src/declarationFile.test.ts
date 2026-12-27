// oxlint-disable effecttsgo/node-builtin-import -- Verifies `.ship-queue.conf` resolution with legacy `.tree-guard.conf` fallback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  readShipConfAtCommit,
  readShipConfAtCommitStrict,
  resolveShipConfInDir,
} from "./declarationFile.ts";
import { createDeclarationReloader, loadRepoDeclarationFromDir } from "./policyReload.ts";
import type { ProcessRunner } from "./types.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const runProcess: ProcessRunner = async (req) => {
  const res = NodeChildProcess.spawnSync(req.command, [...req.args], {
    cwd: req.cwd,
    encoding: "utf8",
    env: { ...process.env, ...req.env },
  });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
};

function makeGitRepo(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-decl-file-"));
  tempDirs.push(dir);
  NodeChildProcess.execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  NodeChildProcess.execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  NodeChildProcess.execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

describe("declarationFile resolution", () => {
  it("prefers .ship-queue.conf over legacy .tree-guard.conf in commits and directories", async () => {
    const dir = makeGitRepo();
    NodeFS.writeFileSync(NodePath.join(dir, ".tree-guard.conf"), "ship_repo=legacy-repo\n");
    NodeChildProcess.execFileSync("git", ["add", ".tree-guard.conf"], { cwd: dir });
    NodeChildProcess.execFileSync("git", ["commit", "-q", "-m", "legacy"], { cwd: dir });

    expect(resolveShipConfInDir(dir).file).toBe(".tree-guard.conf");
    expect((await readShipConfAtCommit(runProcess, dir, "HEAD"))?.file).toBe(".tree-guard.conf");
    expect((await readShipConfAtCommitStrict(runProcess, dir, "HEAD"))?.text).toContain(
      "legacy-repo",
    );
    expect(loadRepoDeclarationFromDir(dir).declaration.repo).toBe("legacy-repo");

    const reloader = createDeclarationReloader(dir);
    expect(reloader.reload().declaration.repo).toBe("legacy-repo");

    NodeFS.writeFileSync(NodePath.join(dir, ".ship-queue.conf"), "ship_repo=new-repo\n");
    NodeChildProcess.execFileSync("git", ["add", ".ship-queue.conf"], { cwd: dir });
    NodeChildProcess.execFileSync("git", ["commit", "-q", "-m", "new"], { cwd: dir });

    expect(resolveShipConfInDir(dir).file).toBe(".ship-queue.conf");
    expect((await readShipConfAtCommit(runProcess, dir, "HEAD"))?.file).toBe(".ship-queue.conf");
    expect((await readShipConfAtCommitStrict(runProcess, dir, "HEAD"))?.text).toContain("new-repo");
    expect(loadRepoDeclarationFromDir(dir).declaration.repo).toBe("new-repo");

    const reloaded = reloader.reload();
    expect(reloaded.changed).toBe(true);
    expect(reloaded.declaration.repo).toBe("new-repo");
  });

  it("fails closed on dangling or escaping .ship-queue.conf symlinks instead of falling back to .tree-guard.conf", () => {
    const dir = makeGitRepo();
    NodeFS.writeFileSync(NodePath.join(dir, ".tree-guard.conf"), "ship_repo=legacy-repo\n");
    NodeFS.symlinkSync(
      NodePath.join(NodeOS.tmpdir(), "nonexistent-ship-queue-target"),
      NodePath.join(dir, ".ship-queue.conf"),
    );

    const matched = resolveShipConfInDir(dir);
    expect(matched.file).toBe(".ship-queue.conf");
    expect(matched.exists).toBe(true);
    const danglingLoaded = loadRepoDeclarationFromDir(dir);
    expect(danglingLoaded.declaration.repo).toBe("");
    expect(danglingLoaded.confPath).toBeNull();

    const outside = NodePath.join(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-decl-outside-")),
      "outside.conf",
    );
    tempDirs.push(NodePath.dirname(outside));
    NodeFS.writeFileSync(outside, "ship_repo=outside-repo\n");
    NodeFS.rmSync(NodePath.join(dir, ".ship-queue.conf"));
    NodeFS.symlinkSync(outside, NodePath.join(dir, ".ship-queue.conf"));

    const escapingLoaded = loadRepoDeclarationFromDir(dir);
    expect(escapingLoaded.declaration.repo).toBe("");
    expect(
      escapingLoaded.declaration.warnings.some((w) => w.includes(".ship-queue.conf ignored")),
    ).toBe(true);
  });

  it("readShipConfAtCommitStrict throws on unreadable commit or missing blob instead of returning null", async () => {
    const dir = makeGitRepo();
    NodeFS.writeFileSync(NodePath.join(dir, ".ship-queue.conf"), "ship_repo=new-repo\n");
    NodeChildProcess.execFileSync("git", ["add", ".ship-queue.conf"], { cwd: dir });
    NodeChildProcess.execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    await expect(
      readShipConfAtCommitStrict(runProcess, dir, "0000000000000000000000000000000000000000"),
    ).rejects.toThrow("cannot read");

    const corruptRunner: ProcessRunner = async (req) => {
      if (req.args.includes("cat-file")) return { exitCode: 1, stdout: "", stderr: "corrupt" };
      if (req.args.includes("ls-tree")) {
        return {
          exitCode: 0,
          stdout: `100644 blob ${"a".repeat(40)}\t.ship-queue.conf\n`,
          stderr: "",
        };
      }
      return runProcess(req);
    };
    await expect(readShipConfAtCommitStrict(corruptRunner, dir, "HEAD")).rejects.toThrow(
      "cannot read HEAD:.ship-queue.conf",
    );
  });

  it("rejects git trees and symlink blobs at .ship-queue.conf instead of hiding .tree-guard.conf", async () => {
    const treeDir = makeGitRepo();
    NodeFS.writeFileSync(NodePath.join(treeDir, ".tree-guard.conf"), "ship_repo=legacy-repo\n");
    NodeFS.mkdirSync(NodePath.join(treeDir, ".ship-queue.conf"));
    NodeFS.writeFileSync(NodePath.join(treeDir, ".ship-queue.conf", "nested"), "noop\n");
    NodeChildProcess.execFileSync("git", ["add", "-A"], { cwd: treeDir });
    NodeChildProcess.execFileSync("git", ["commit", "-q", "-m", "dir shadow"], { cwd: treeDir });

    await expect(readShipConfAtCommitStrict(runProcess, treeDir, "HEAD")).rejects.toThrow(
      "not a regular file",
    );
    expect(await readShipConfAtCommit(runProcess, treeDir, "HEAD")).toBeNull();

    const linkDir = makeGitRepo();
    NodeFS.writeFileSync(NodePath.join(linkDir, ".tree-guard.conf"), "ship_repo=legacy-repo\n");
    NodeFS.symlinkSync(".tree-guard.conf", NodePath.join(linkDir, ".ship-queue.conf"));
    NodeChildProcess.execFileSync("git", ["add", "-A"], { cwd: linkDir });
    NodeChildProcess.execFileSync("git", ["commit", "-q", "-m", "symlink shadow"], {
      cwd: linkDir,
    });

    await expect(readShipConfAtCommitStrict(runProcess, linkDir, "HEAD")).rejects.toThrow(
      "not a regular file",
    );
    expect(await readShipConfAtCommit(runProcess, linkDir, "HEAD")).toBeNull();
  });
});
