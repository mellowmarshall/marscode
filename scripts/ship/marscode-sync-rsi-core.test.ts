// oxlint-disable effecttsgo/node-builtin-import -- Installs marscode_rsi into temp dirs and verifies real Python import.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  installRsiCore,
  RSI_CORE_MARKER,
  RSI_CORE_PKG,
  syncInstalledRsiCore,
} from "./marscode-sync-rsi-core.ts";

let tmp: string;
let srcDir: string;
let libRoot: string;
let logs: string[];
let warnings: string[];

beforeEach(() => {
  tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sync-rsi-core-")));
  srcDir = NodePath.join(tmp, "worktree", "packages", "rsi-core", RSI_CORE_PKG);
  libRoot = NodePath.join(tmp, "prefix", "lib", "marscode-rsi");
  NodeFS.mkdirSync(srcDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(srcDir, "__init__.py"), 'VERSION = "0.1.0"\n');
  NodeFS.writeFileSync(NodePath.join(srcDir, "helper.py"), "VALUE = 7\n");
  logs = [];
  warnings = [];
});

afterEach(() => {
  NodeFS.rmSync(tmp, { recursive: true, force: true });
});

describe("marscode-sync rsi-core install", () => {
  it("installs atomically, stays idempotent, upgrades on change, and imports in python3", () => {
    const first = installRsiCore(srcDir, {
      libRoot,
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
    });
    expect(first).toBe("installed");
    expect(NodeFS.lstatSync(NodePath.join(libRoot, RSI_CORE_PKG)).isSymbolicLink()).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(libRoot, RSI_CORE_PKG, RSI_CORE_MARKER))).toBe(true);
    expect(warnings).toEqual([]);

    const second = installRsiCore(srcDir, {
      libRoot,
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
    });
    expect(second).toBe("current");

    NodeFS.writeFileSync(NodePath.join(srcDir, "helper.py"), "VALUE = 9\n");
    const third = installRsiCore(srcDir, {
      libRoot,
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
    });
    expect(third).toBe("installed");

    const py = NodeChildProcess.spawnSync(
      "python3",
      ["-c", "import marscode_rsi.helper as h; print(h.VALUE)"],
      {
        encoding: "utf8",
        env: { ...process.env, PYTHONPATH: libRoot },
      },
    );
    expect(py.status, py.stderr).toBe(0);
    expect(py.stdout.trim()).toBe("9");
  });

  it("refuses to overwrite an unmanaged real directory", () => {
    const target = NodePath.join(libRoot, RSI_CORE_PKG);
    NodeFS.mkdirSync(target, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(target, "keep.txt"), "user-owned\n");
    const res = syncInstalledRsiCore({
      worktree: NodePath.join(tmp, "worktree"),
      primary: NodePath.join(tmp, "primary"),
      prefix: NodePath.join(tmp, "prefix"),
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
    });
    expect(res).toBe("kept");
    expect(warnings[0]).toContain("unmanaged entry");
    expect(NodeFS.readFileSync(NodePath.join(target, "keep.txt"), "utf8")).toBe("user-owned\n");
  });

  it("refuses to replace an unmanaged symlink pointing outside .releases", () => {
    const devCheckout = NodePath.join(tmp, "dev-checkout");
    NodeFS.mkdirSync(devCheckout, { recursive: true });
    NodeFS.mkdirSync(libRoot, { recursive: true });
    const target = NodePath.join(libRoot, RSI_CORE_PKG);
    NodeFS.symlinkSync(devCheckout, target);
    const res = installRsiCore(srcDir, {
      libRoot,
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
    });
    expect(res).toBe("kept");
    expect(NodeFS.readlinkSync(target)).toBe(devCheckout);
    expect(warnings[0]).toContain("unmanaged entry");
  });
});
