// oxlint-disable effecttsgo/node-builtin-import -- Atomic Node CLI installation and removal execute direct filesystem swaps and smoke checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  DESIGN_SCAN_FILE,
  MARSCODE_JS_MARKER,
  MARSCODE_WRAPPER_MARKER,
  NODE_PLUGIN_CLI_SPECS,
  isLegacyDevtoolsNodeCli,
  isMarsCodeDesignScan,
  isMarsCodeNodeWrapper,
  isWrapperRuntimeExecutable,
  keepLegacyAside,
  nodeCliBundlePath,
  pathEntryExists,
  type NodePluginCliSpec,
  type PluginCliPaths,
} from "./PluginCliCatalog.ts";
import { resolveQueueRoot, type PluginNodeRuntime } from "./PluginCliRuntime.ts";

export interface PluginCliOpContext {
  readonly pluginClisDir: string;
  readonly paths: PluginCliPaths;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly execPath?: string;
  readonly isElectron?: boolean;
}

export interface ProcessExecResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly spawnError?: string;
}

export function execFileAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly timeoutMs: number;
  },
): Promise<ProcessExecResult> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        env: options.env as NodeJS.ProcessEnv | undefined,
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ status: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: string | number };
        if (typeof execErr.code === "number") {
          resolve({ status: execErr.code, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        resolve({
          status: 1,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          spawnError: err.message,
        });
      },
    );
  });
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function writeExecutableAtomic(filePath: string, content: string, mode = 0o755): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const tmpPath = NodePath.join(
    NodePath.dirname(filePath),
    `.${NodePath.basename(filePath)}.next.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  try {
    NodeFS.writeFileSync(tmpPath, content, { mode });
    NodeFS.chmodSync(tmpPath, mode);
    NodeFS.renameSync(tmpPath, filePath);
  } catch (err) {
    NodeFS.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function swapSymlinkAtomic(
  targetLink: string,
  destinationDir: string,
  legacyDir: string,
): void {
  if (pathEntryExists(targetLink) && !NodeFS.lstatSync(targetLink).isSymbolicLink()) {
    NodeFS.mkdirSync(legacyDir, { recursive: true });
    const base = `${NodePath.basename(targetLink)}.dir`;
    let legacyDest = NodePath.join(legacyDir, base);
    if (pathEntryExists(legacyDest)) {
      legacyDest = NodePath.join(
        legacyDir,
        `${base}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`,
      );
    }
    NodeFS.renameSync(targetLink, legacyDest);
  }
  const linkTmp = NodePath.join(
    NodePath.dirname(targetLink),
    `.${NodePath.basename(targetLink)}.next.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  try {
    NodeFS.symlinkSync(destinationDir, linkTmp);
    NodeFS.renameSync(linkTmp, targetLink);
  } catch (err) {
    NodeFS.rmSync(linkTmp, { force: true });
    throw err;
  }
}

export async function smokeTestBundle(
  runtime: PluginNodeRuntime,
  bundlePath: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  scrubbedHome?: string,
): Promise<void> {
  const execBin = runtime.kind === "node" ? runtime.nodeBin : runtime.execPath;
  const res =
    scrubbedHome !== undefined
      ? await execFileAsync(
          "/usr/bin/env",
          [
            "-i",
            "PATH=/usr/bin:/bin",
            `HOME=${scrubbedHome}`,
            ...(runtime.kind === "electron" ? ["ELECTRON_RUN_AS_NODE=1"] : []),
            execBin,
            bundlePath,
            "--help",
          ],
          { cwd, timeoutMs: 15_000 },
        )
      : await execFileAsync(execBin, [bundlePath, "--help"], {
          cwd,
          env: runtime.kind === "electron" ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
          timeoutMs: 15_000,
        });
  if (res.spawnError) {
    throw new Error(`smoke probe failed to spawn ${execBin}: ${res.spawnError}`);
  }
  if (res.status !== 0) {
    const detail = `${res.stderr}\n${res.stdout}`.trim();
    throw new Error(`smoke probe exited ${String(res.status)}${detail ? `: ${detail}` : ""}`);
  }
}

export function pruneOldReleases(releasesDir: string, prefix: string, keepDir: string): void {
  if (!NodeFS.existsSync(releasesDir)) return;
  for (const entry of NodeFS.readdirSync(releasesDir)) {
    if (!entry.startsWith(prefix)) continue;
    const full = NodePath.join(releasesDir, entry);
    if (full === keepDir) continue;
    NodeFS.rmSync(full, { recursive: true, force: true });
  }
}

function renderNodeCliWrapper(runtime: PluginNodeRuntime, bundlePath: string): string {
  if (runtime.kind === "electron") {
    return [
      "#!/usr/bin/env bash",
      MARSCODE_WRAPPER_MARKER,
      "set -euo pipefail",
      "export ELECTRON_RUN_AS_NODE=1",
      `exec ${shellQuote(runtime.execPath)} ${shellQuote(bundlePath)} "$@"`,
      "",
    ].join("\n");
  }
  return [
    "#!/usr/bin/env bash",
    MARSCODE_WRAPPER_MARKER,
    "set -euo pipefail",
    `node_bin=${shellQuote(runtime.nodeBin)}`,
    'if [ ! -x "$node_bin" ]; then',
    '  node_bin="$(command -v node)"',
    "fi",
    `exec "$node_bin" ${shellQuote(bundlePath)} "$@"`,
    "",
  ].join("\n");
}

async function stageShipQueueWorkerVersion(ctx: PluginCliOpContext): Promise<boolean> {
  const bundlePath = nodeCliBundlePath(ctx.paths, "ship-queue");
  const shipQueueBin = NodePath.join(ctx.paths.binDir, "ship-queue");
  if (!NodeFS.existsSync(bundlePath) || !NodeFS.existsSync(shipQueueBin)) return false;

  const binHash = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(bundlePath))
    .digest("hex")
    .slice(0, 12);
  const version = `v-app-${binHash}`;
  const queueRoot = resolveQueueRoot(ctx.homeDir, ctx.env);
  NodeFS.mkdirSync(queueRoot, { recursive: true });
  const env = {
    ...ctx.env,
    HOME: ctx.homeDir,
    SHIP_QUEUE_ROOT: queueRoot,
  };
  const stageRes = await execFileAsync(
    shipQueueBin,
    [
      "version",
      "stage",
      version,
      "--source-dir",
      NodePath.dirname(bundlePath),
      "--entry",
      "bin.mjs",
    ],
    { cwd: ctx.paths.toolsLibDir, env, timeoutMs: 15_000 },
  );
  if (stageRes.spawnError || stageRes.status !== 0) {
    ctx.warn(
      `plugin-cli-sync: ship-queue version stage exited ${String(stageRes.status)}: ${stageRes.spawnError ?? (stageRes.stderr || stageRes.stdout).trim()}`,
    );
    return false;
  }
  await execFileAsync(shipQueueBin, ["version", "prune"], {
    cwd: ctx.paths.toolsLibDir,
    env,
    timeoutMs: 15_000,
  });
  return true;
}

function installDesignScan(ctx: PluginCliOpContext, srcPath: string): void {
  if (!NodeFS.existsSync(srcPath)) return;
  const dest = NodePath.join(ctx.paths.playbookLibDir, DESIGN_SCAN_FILE);
  if (pathEntryExists(dest) && !isMarsCodeDesignScan(dest)) {
    const aside = NodePath.join(ctx.paths.legacyAsideDir, DESIGN_SCAN_FILE);
    if (keepLegacyAside(dest, aside)) {
      ctx.log(`plugin-cli-sync: kept legacy ${DESIGN_SCAN_FILE} at ${aside}`);
    }
  }
  const content = `${MARSCODE_JS_MARKER}\n${NodeFS.readFileSync(srcPath, "utf8")}`;
  if (NodeFS.existsSync(dest)) {
    try {
      if (NodeFS.readFileSync(dest, "utf8") === content) return;
    } catch {
      // Rewrite unreadable file.
    }
  }
  writeExecutableAtomic(dest, content, 0o644);
}

async function installSingleNodeCli(
  ctx: PluginCliOpContext,
  spec: NodePluginCliSpec,
  runtime: PluginNodeRuntime,
): Promise<boolean> {
  const srcRoot = NodePath.join(ctx.pluginClisDir, spec.id);
  const bundleSrc = NodePath.join(srcRoot, "dist", "bin.mjs");
  if (!NodeFS.existsSync(bundleSrc)) {
    ctx.warn(`plugin-cli-sync: missing bundled CLI ${bundleSrc}`);
    return false;
  }

  const binPath = NodePath.join(ctx.paths.binDir, spec.binName);
  const bundleTarget = nodeCliBundlePath(ctx.paths, spec.binName);
  let legacyToBackup: { readonly src: string; readonly aside: string } | null = null;
  if (pathEntryExists(binPath) && !isMarsCodeNodeWrapper(binPath, bundleTarget)) {
    if (isLegacyDevtoolsNodeCli(binPath, spec.binName)) {
      legacyToBackup = {
        src: binPath,
        aside: NodePath.join(ctx.paths.legacyAsideDir, spec.binName),
      };
    } else {
      ctx.warn(
        `plugin-cli-sync: skipped ${spec.binName}; non-MarsCode binary exists at ${binPath}`,
      );
      return true;
    }
  }

  NodeFS.mkdirSync(ctx.paths.binDir, { recursive: true });
  NodeFS.mkdirSync(ctx.paths.releasesDir, { recursive: true });
  const stageDir = NodeFS.mkdtempSync(NodePath.join(ctx.paths.releasesDir, `${spec.binName}.`));
  let committed = false;
  try {
    const distDir = NodePath.join(stageDir, "dist");
    NodeFS.mkdirSync(distDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(stageDir, "package.json"), '{"type":"module"}\n', {
      mode: 0o644,
    });
    const stagedBundle = NodePath.join(distDir, "bin.mjs");
    NodeFS.copyFileSync(bundleSrc, stagedBundle);
    NodeFS.chmodSync(stagedBundle, 0o755);

    if (spec.designScan) {
      const scanSrc = NodePath.join(srcRoot, "dist", spec.designScan);
      if (NodeFS.existsSync(scanSrc)) {
        NodeFS.copyFileSync(scanSrc, NodePath.join(distDir, spec.designScan));
      }
    }
    if (spec.templatesDir) {
      const templatesSrc = NodePath.join(srcRoot, spec.templatesDir);
      if (NodeFS.existsSync(templatesSrc)) {
        NodeFS.cpSync(templatesSrc, NodePath.join(stageDir, spec.templatesDir), {
          recursive: true,
        });
      }
    }

    await smokeTestBundle(runtime, stagedBundle, stageDir, ctx.env);

    if (legacyToBackup && keepLegacyAside(legacyToBackup.src, legacyToBackup.aside)) {
      ctx.log(`plugin-cli-sync: kept legacy devtools ${spec.binName} at ${legacyToBackup.aside}`);
    }

    const targetLink = NodePath.join(ctx.paths.toolsLibDir, spec.binName);
    swapSymlinkAtomic(targetLink, stageDir, ctx.paths.legacyAsideDir);
    writeExecutableAtomic(binPath, renderNodeCliWrapper(runtime, bundleTarget), 0o755);
    committed = true;

    pruneOldReleases(ctx.paths.releasesDir, `${spec.binName}.`, stageDir);

    if (spec.designScan) {
      installDesignScan(ctx, NodePath.join(srcRoot, "dist", spec.designScan));
    }
    if (spec.stageShipQueue && !(await stageShipQueueWorkerVersion(ctx))) {
      return false;
    }
    ctx.log(`plugin-cli-sync: installed ${binPath}`);
    return true;
  } finally {
    if (!committed) {
      NodeFS.rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

function uninstallSingleNodeCli(ctx: PluginCliOpContext, spec: NodePluginCliSpec): void {
  const binPath = NodePath.join(ctx.paths.binDir, spec.binName);
  const bundleTarget = nodeCliBundlePath(ctx.paths, spec.binName);
  if (isMarsCodeNodeWrapper(binPath, bundleTarget)) {
    NodeFS.rmSync(binPath, { force: true });
    ctx.log(`plugin-cli-sync: removed ${binPath}`);
  }
  const targetLink = NodePath.join(ctx.paths.toolsLibDir, spec.binName);
  if (pathEntryExists(targetLink)) {
    NodeFS.rmSync(targetLink, { recursive: true, force: true });
  }
  pruneOldReleases(ctx.paths.releasesDir, `${spec.binName}.`, "");
  if (spec.designScan) {
    const scanPath = NodePath.join(ctx.paths.playbookLibDir, spec.designScan);
    if (isMarsCodeDesignScan(scanPath)) {
      NodeFS.rmSync(scanPath, { force: true });
    }
  }
}

export async function installNodePluginClis(
  pluginId: "shipQueue" | "playbook",
  ctx: PluginCliOpContext,
  runtime: PluginNodeRuntime,
): Promise<boolean> {
  if (pluginId === "shipQueue" && runtime.kind !== "node") {
    ctx.warn(
      "plugin-cli-sync: shipQueue requires a real node binary (Electron runtime cannot pass ship-queue trust checks)",
    );
    return false;
  }
  const specs = NODE_PLUGIN_CLI_SPECS.filter((s) => s.pluginId === pluginId);
  let allOk = true;
  for (const spec of specs) {
    try {
      if (!(await installSingleNodeCli(ctx, spec, runtime))) {
        allOk = false;
      }
    } catch (err) {
      ctx.warn(
        `plugin-cli-sync: failed to install ${spec.binName}: ${err instanceof Error ? err.message : String(err)}`,
      );
      allOk = false;
    }
  }
  return allOk;
}

export function uninstallNodePluginClis(
  pluginId: "shipQueue" | "playbook",
  ctx: PluginCliOpContext,
): void {
  const specs = NODE_PLUGIN_CLI_SPECS.filter((s) => s.pluginId === pluginId);
  for (const spec of specs) {
    uninstallSingleNodeCli(ctx, spec);
  }
}

export function isNodePluginPresentOnDisk(
  pluginId: "shipQueue" | "playbook",
  paths: PluginCliPaths,
): boolean {
  const specs = NODE_PLUGIN_CLI_SPECS.filter((s) => s.pluginId === pluginId);
  return specs.every((spec) => {
    const binPath = NodePath.join(paths.binDir, spec.binName);
    const bundlePath = nodeCliBundlePath(paths, spec.binName);
    if (isMarsCodeNodeWrapper(binPath, bundlePath)) {
      return isWrapperRuntimeExecutable(binPath) && NodeFS.existsSync(bundlePath);
    }
    return pathEntryExists(binPath) && !isLegacyDevtoolsNodeCli(binPath, spec.binName);
  });
}

export function hasAnyNodePluginCliOnDisk(
  pluginId: "shipQueue" | "playbook",
  paths: PluginCliPaths,
): boolean {
  const specs = NODE_PLUGIN_CLI_SPECS.filter((s) => s.pluginId === pluginId);
  return specs.some((spec) => {
    const binPath = NodePath.join(paths.binDir, spec.binName);
    const bundlePath = nodeCliBundlePath(paths, spec.binName);
    if (isMarsCodeNodeWrapper(binPath, bundlePath)) return true;
    if (
      spec.designScan &&
      isMarsCodeDesignScan(NodePath.join(paths.playbookLibDir, spec.designScan))
    ) {
      return true;
    }
    return false;
  });
}
