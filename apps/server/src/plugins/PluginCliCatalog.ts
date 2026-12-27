// oxlint-disable effecttsgo/node-builtin-import -- Plugin CLI ownership detection operates on local filesystem entries.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  MANAGED_CLI_PLUGIN_IDS,
  type ManagedCliPluginId,
  type PluginCliManifest,
} from "@t3tools/contracts/plugins";

export const MARSCODE_WRAPPER_MARKER = "# Installed by MarsCode; reinstalls replace this file.";
export const MARSCODE_JS_MARKER = "// Installed by MarsCode; reinstalls replace this file.";
export const DESIGN_SCAN_FILE = "pb_design_scan.mjs";

export const HOST_GUARDS_BIN_SHIMS: ReadonlyArray<string> = [
  "node",
  "git",
  "gh",
  "pnpm",
  "npm",
  "yarn",
  "bun",
  "pip",
  "pip3",
  "vp",
  "docker",
  "python3",
  "uv",
];

export const HOST_GUARDS_GUARD_SHIMS: ReadonlyArray<string> = ["fly", "flyctl", "doppler"];

export interface NodePluginCliSpec {
  readonly pluginId: Exclude<ManagedCliPluginId, "hostGuards">;
  readonly id: string;
  readonly binName: string;
  readonly stageShipQueue?: boolean;
  readonly designScan?: string;
  readonly templatesDir?: string;
}

export const NODE_PLUGIN_CLI_SPECS: ReadonlyArray<NodePluginCliSpec> = [
  {
    pluginId: "shipQueue",
    id: "ship-queue",
    binName: "ship-queue",
    stageShipQueue: true,
  },
  {
    pluginId: "playbook",
    id: "playbook",
    binName: "playbook",
    designScan: DESIGN_SCAN_FILE,
  },
  {
    pluginId: "playbook",
    id: "runlog",
    binName: "runlog",
  },
  {
    pluginId: "playbook",
    id: "fleet",
    binName: "fleet",
  },
  {
    pluginId: "playbook",
    id: "surface",
    binName: "surface",
    templatesDir: "templates",
  },
];

export interface PluginCliPaths {
  readonly prefix: string;
  readonly binDir: string;
  readonly guardsDir: string;
  readonly toolsLibDir: string;
  readonly releasesDir: string;
  readonly lockPath: string;
  readonly legacyAsideDir: string;
  readonly playbookLibDir: string;
  readonly guardLibDir: string;
  readonly guardReleasesDir: string;
  readonly hostGuardsLibDir: string;
  readonly hostGuardsDir: string;
  readonly hostGuardsRealDir: string;
  readonly hostGuardsConfigPath: string;
  readonly legacyHostGuardsConfPath: string;
  readonly receiptPath: string;
  readonly pluginReposDir: string;
  readonly cernoShareDir: string;
  readonly cernoReceiptPath: string;
  readonly cernoLockPath: string;
}

export function resolvePluginCliPaths(prefix: string): PluginCliPaths {
  const libDir = NodePath.join(prefix, "lib");
  const toolsLibDir = NodePath.join(libDir, "marscode-tools");
  const hostGuardsLibDir = NodePath.join(libDir, "marscode");
  const hostGuardsDir = NodePath.join(hostGuardsLibDir, "host-guards");
  return {
    prefix,
    binDir: NodePath.join(prefix, "bin"),
    guardsDir: NodePath.join(prefix, "guards"),
    toolsLibDir,
    releasesDir: NodePath.join(toolsLibDir, ".app-releases"),
    lockPath: NodePath.join(toolsLibDir, ".install.lock"),
    legacyAsideDir: NodePath.join(toolsLibDir, ".legacy-devtools"),
    playbookLibDir: NodePath.join(libDir, "playbook"),
    guardLibDir: NodePath.join(libDir, "marscode-guard"),
    guardReleasesDir: NodePath.join(libDir, "marscode-guard.d"),
    hostGuardsLibDir,
    hostGuardsDir,
    hostGuardsRealDir: NodePath.join(hostGuardsDir, "real"),
    hostGuardsConfigPath: NodePath.join(hostGuardsLibDir, "host-guards.json"),
    legacyHostGuardsConfPath: NodePath.join(libDir, "host-guards.conf"),
    receiptPath: NodePath.join(toolsLibDir, ".app-plugin-clis.json"),
    pluginReposDir: NodePath.join(hostGuardsLibDir, "plugin-repos"),
    cernoShareDir: NodePath.join(prefix, "share", "cerno"),
    cernoReceiptPath: NodePath.join(hostGuardsLibDir, "plugin-repos", ".cerno-install.json"),
    cernoLockPath: NodePath.join(hostGuardsLibDir, "plugin-repos", ".cerno-install.lock"),
  };
}

export function nodeCliBundlePath(paths: PluginCliPaths, binName: string): string {
  return NodePath.join(paths.toolsLibDir, binName, "dist", "bin.mjs");
}

function readHeadUtf8(filePath: string, maxBytes: number, followSymlink: boolean): string | null {
  let target = filePath;
  try {
    const stat = followSymlink ? NodeFS.statSync(filePath) : NodeFS.lstatSync(filePath);
    if (!stat.isFile()) return null;
    if (followSymlink) {
      target = NodeFS.realpathSync(filePath);
    }
    const fd = NodeFS.openSync(target, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const read = NodeFS.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, read).toString("utf8").replaceAll("\0", "");
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function pathEntryExists(targetPath: string): boolean {
  try {
    NodeFS.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function parseFirstShellWord(input: string): string | null {
  const trimmed = input.trimStart();
  if (!trimmed) return null;
  if (trimmed.startsWith("'")) {
    let out = "";
    let i = 1;
    while (i < trimmed.length) {
      if (trimmed[i] === "'") {
        if (trimmed.slice(i, i + 4) === "'\\''") {
          out += "'";
          i += 4;
          continue;
        }
        return out;
      }
      out += trimmed[i]!;
      i += 1;
    }
    return null;
  }
  let out = "";
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      out += trimmed[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === " " || ch === "\t") break;
    out += ch;
    i += 1;
  }
  return out || null;
}

export function isWrapperRuntimeExecutable(binPath: string): boolean {
  const head = readHeadUtf8(binPath, 4096, false);
  if (head === null) return false;
  const nodeBinLine = /^node_bin=(.+)$/m.exec(head)?.[1];
  const execRest =
    nodeBinLine ??
    /^exec (?:\/usr\/bin\/env -i "\$\{env_args\[@\]\}" )?(.+) "\$@"$/m.exec(head)?.[1];
  const runtimePath = execRest ? parseFirstShellWord(execRest) : null;
  if (!runtimePath || !NodePath.isAbsolute(runtimePath)) return false;
  try {
    if (!NodeFS.statSync(runtimePath).isFile()) return false;
    NodeFS.accessSync(runtimePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isMarsCodeNodeWrapper(binPath: string, expectedBundlePath: string): boolean {
  const head = readHeadUtf8(binPath, 4096, false);
  if (head === null) return false;
  return head.split("\n").includes(MARSCODE_WRAPPER_MARKER) || head.includes(expectedBundlePath);
}

export function isMarsCodeGuardWrapper(binPath: string): boolean {
  const head = readHeadUtf8(binPath, 4096, false);
  if (head === null) return false;
  return (
    head.split("\n").includes(MARSCODE_WRAPPER_MARKER) ||
    head.includes("/marscode-guard/cli.ts") ||
    head.includes("/marscode-guard/dist/bin.mjs")
  );
}

export function isMarsCodeHostGuardWrapper(binPath: string): boolean {
  const head = readHeadUtf8(binPath, 4096, false);
  if (head === null) return false;
  return (
    head.split("\n").includes(MARSCODE_WRAPPER_MARKER) || head.includes("/host-guards/bin.mjs")
  );
}

export function isMarsCodeDesignScan(filePath: string): boolean {
  const head = readHeadUtf8(filePath, 512, false);
  if (head === null) return false;
  return head.split("\n", 1)[0] === MARSCODE_JS_MARKER;
}

const LEGACY_DEVTOOLS_MARKER_RE = /managed by devtools\//i;

export function isLegacyDevtoolsNodeCli(binPath: string, binName: string): boolean {
  try {
    const stat = NodeFS.lstatSync(binPath);
    if (stat.isSymbolicLink()) {
      const target = NodeFS.readlinkSync(binPath);
      if (
        /devtools\//i.test(target) ||
        target.includes(`/lib/${binName}/`) ||
        target.endsWith(`/${binName}.sh`) ||
        target.includes(`/lib/${binName}-`)
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  const head = readHeadUtf8(binPath, 2048, true);
  if (head === null) return false;
  if (LEGACY_DEVTOOLS_MARKER_RE.test(head)) return true;
  if (
    head.includes(`/.local/lib/${binName}/`) ||
    head.includes(`/lib/${binName}/${binName}`) ||
    head.includes(`devtools/${binName}`)
  ) {
    return true;
  }
  return false;
}

export function isMarsCodeGuardShim(filePath: string): boolean {
  const head = readHeadUtf8(filePath, 4096, false);
  if (head === null) return false;
  const [line1 = "", line2 = ""] = head.split("\n", 2);
  if (line1 !== "#!/bin/bash -p") return false;
  if (!line2.startsWith("# MarsCode host ") || !line2.includes("shim")) return false;
  return /^REAL[A-Z_]*='/m.test(head);
}

export function isLegacyDevtoolsGuardShim(filePath: string): boolean {
  try {
    const stat = NodeFS.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      const target = NodeFS.readlinkSync(filePath);
      return (
        target === "home-dev-install-guard.py" || target.endsWith("/home-dev-install-guard.py")
      );
    }
  } catch {
    return false;
  }
  const head = readHeadUtf8(filePath, 4096, false);
  if (head === null) return false;
  const [line1 = "", line2 = "", line3 = ""] = head.split("\n", 3);
  if (line1 === "#!/usr/bin/env bash") {
    return (
      line2.startsWith("# managed by devtools/host-guards: ") && line3.includes("-cli-guard.py")
    );
  }
  if (line1 !== "#!/bin/bash -p") return false;
  if (!line2.startsWith("# Host ") || !line2.includes("shim")) return false;
  return /^REAL[A-Z_]*='/m.test(head);
}

export function keepLegacyAside(srcPath: string, asidePath: string): boolean {
  if (!pathEntryExists(srcPath) || pathEntryExists(asidePath)) return false;
  NodeFS.mkdirSync(NodePath.dirname(asidePath), { recursive: true });
  const stat = NodeFS.lstatSync(srcPath);
  if (stat.isSymbolicLink()) {
    NodeFS.symlinkSync(NodeFS.readlinkSync(srcPath), asidePath);
    return true;
  }
  if (stat.isFile()) {
    NodeFS.copyFileSync(srcPath, asidePath);
    NodeFS.chmodSync(asidePath, stat.mode & 0o777);
    return true;
  }
  return false;
}

export function readPluginCliManifest(pluginClisDir: string): PluginCliManifest | null {
  const manifestPath = NodePath.join(pluginClisDir, "manifest.json");
  try {
    const raw = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as Partial<PluginCliManifest>;
    if (!raw || raw.schema !== 1 || !raw.plugins || typeof raw.plugins !== "object") {
      return null;
    }
    for (const id of MANAGED_CLI_PLUGIN_IDS) {
      const entry = raw.plugins[id];
      if (!entry || typeof entry.digest !== "string" || entry.digest.trim().length === 0) {
        return null;
      }
    }
    return raw as PluginCliManifest;
  } catch {
    return null;
  }
}
