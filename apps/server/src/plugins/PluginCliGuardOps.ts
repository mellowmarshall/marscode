// oxlint-disable effecttsgo/node-builtin-import -- Guard CLI and host-guards shim installation operate directly on local filesystem paths.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  HOST_GUARDS_BIN_SHIMS,
  HOST_GUARDS_GUARD_SHIMS,
  MARSCODE_WRAPPER_MARKER,
  isLegacyDevtoolsGuardShim,
  isLegacyDevtoolsNodeCli,
  isMarsCodeGuardShim,
  isMarsCodeGuardWrapper,
  isMarsCodeHostGuardWrapper,
  isWrapperRuntimeExecutable,
  keepLegacyAside,
  pathEntryExists,
  type PluginCliPaths,
} from "./PluginCliCatalog.ts";
import {
  execFileAsync,
  pruneOldReleases,
  shellQuote,
  smokeTestBundle,
  swapSymlinkAtomic,
  writeExecutableAtomic,
  type PluginCliOpContext,
} from "./PluginCliNodeOps.ts";
import {
  buildEnrichedToolPath,
  migrateLegacyHostGuardsConf,
  type PluginNodeRuntime,
} from "./PluginCliRuntime.ts";

const GUARD_ENV_ALLOWLIST = [
  "T3CODE_THREAD_ID",
  "T3_GUARD_REQUEST_TIMEOUT",
  "HOST_GUARD_OVERRIDE",
  "HOST_GUARDS_TEST",
  "T3_GUARD_GRANT_SOCKET",
  "SHIP_QUEUE_DEPLOY_APPROVAL_FILE",
  "SHIP_QUEUE_GH_REPO",
  "SHIP_QUEUE_REPO",
  "SHIP_QUEUE_DEPLOY_ENV",
  "SHIP_QUEUE_DEPLOY_SHA",
] as const;

function renderMarscodeGuardWrapper(runtime: PluginNodeRuntime, entryPath: string): string {
  const execBin = runtime.kind === "node" ? runtime.nodeBin : runtime.execPath;
  const electronArg = runtime.kind === "electron" ? " ELECTRON_RUN_AS_NODE=1" : "";
  return [
    "#!/bin/bash -p",
    MARSCODE_WRAPPER_MARKER,
    "set -euo pipefail",
    `env_args=(PATH=/usr/bin:/bin HOME="\${HOME:-}"${electronArg})`,
    `for k in ${GUARD_ENV_ALLOWLIST.join(" ")}; do`,
    '  if [ -n "${!k+x}" ]; then',
    '    env_args+=("${k}=${!k}")',
    "  fi",
    "done",
    `exec /usr/bin/env -i "\${env_args[@]}" ${shellQuote(execBin)} ${shellQuote(entryPath)} "$@"`,
    "",
  ].join("\n");
}

async function installMarscodeGuard(
  ctx: PluginCliOpContext,
  runtime: PluginNodeRuntime,
): Promise<boolean> {
  const srcRoot = NodePath.join(ctx.pluginClisDir, "marscode-guard");
  const bundleSrc = NodePath.join(srcRoot, "dist", "bin.mjs");
  if (!NodeFS.existsSync(bundleSrc)) {
    ctx.warn(`plugin-cli-sync: missing bundled marscode-guard at ${bundleSrc}`);
    return false;
  }

  const binPath = NodePath.join(ctx.paths.binDir, "marscode-guard");
  let legacyAside: string | null = null;
  if (pathEntryExists(binPath) && !isMarsCodeGuardWrapper(binPath)) {
    if (isLegacyDevtoolsNodeCli(binPath, "marscode-guard")) {
      legacyAside = NodePath.join(ctx.paths.legacyAsideDir, "marscode-guard");
    } else {
      ctx.warn(`plugin-cli-sync: skipped marscode-guard; non-MarsCode binary exists at ${binPath}`);
      return true;
    }
  }

  NodeFS.mkdirSync(ctx.paths.binDir, { recursive: true });
  NodeFS.mkdirSync(ctx.paths.guardReleasesDir, { recursive: true });
  const stageDir = NodeFS.mkdtempSync(NodePath.join(ctx.paths.guardReleasesDir, "app-rel."));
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

    const bridgeSrc = NodePath.join(srcRoot, "hg_t3_grant_bridge.py");
    if (NodeFS.existsSync(bridgeSrc)) {
      NodeFS.copyFileSync(bridgeSrc, NodePath.join(stageDir, "hg_t3_grant_bridge.py"));
      NodeFS.chmodSync(NodePath.join(stageDir, "hg_t3_grant_bridge.py"), 0o644);
    }

    await smokeTestBundle(runtime, stagedBundle, stageDir, ctx.env, ctx.homeDir);

    if (legacyAside && keepLegacyAside(binPath, legacyAside)) {
      ctx.log(`plugin-cli-sync: kept legacy marscode-guard at ${legacyAside}`);
    }

    swapSymlinkAtomic(ctx.paths.guardLibDir, stageDir, ctx.paths.legacyAsideDir);
    const entryPath = NodePath.join(ctx.paths.guardLibDir, "dist", "bin.mjs");
    writeExecutableAtomic(binPath, renderMarscodeGuardWrapper(runtime, entryPath), 0o755);
    committed = true;

    pruneOldReleases(ctx.paths.guardReleasesDir, "app-rel.", stageDir);
    ctx.log(`plugin-cli-sync: installed ${binPath}`);
    return true;
  } finally {
    if (!committed) {
      NodeFS.rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

function uninstallMarscodeGuard(ctx: PluginCliOpContext): void {
  const binPath = NodePath.join(ctx.paths.binDir, "marscode-guard");
  if (isMarsCodeGuardWrapper(binPath)) {
    NodeFS.rmSync(binPath, { force: true });
    ctx.log(`plugin-cli-sync: removed ${binPath}`);
  }
  if (pathEntryExists(ctx.paths.guardLibDir)) {
    NodeFS.rmSync(ctx.paths.guardLibDir, { recursive: true, force: true });
  }
  if (NodeFS.existsSync(ctx.paths.guardReleasesDir)) {
    NodeFS.rmSync(ctx.paths.guardReleasesDir, { recursive: true, force: true });
  }
}

function keepLegacyHostGuardShimsAside(ctx: PluginCliOpContext): void {
  const legacyDir = NodePath.join(ctx.paths.legacyAsideDir, "host-guards");
  for (const name of HOST_GUARDS_BIN_SHIMS) {
    const target = NodePath.join(ctx.paths.binDir, name);
    if (isLegacyDevtoolsGuardShim(target)) {
      const aside = NodePath.join(legacyDir, name);
      if (keepLegacyAside(target, aside)) {
        ctx.log(`plugin-cli-sync: kept legacy devtools guard shim ${name} at ${aside}`);
      }
    }
  }
  for (const name of HOST_GUARDS_GUARD_SHIMS) {
    const target = NodePath.join(ctx.paths.guardsDir, name);
    if (isLegacyDevtoolsGuardShim(target)) {
      const aside = NodePath.join(legacyDir, name);
      if (keepLegacyAside(target, aside)) {
        ctx.log(`plugin-cli-sync: kept legacy devtools guard shim ${name} at ${aside}`);
      }
    }
  }
}

async function installHostGuards(
  ctx: PluginCliOpContext,
  runtime: PluginNodeRuntime,
): Promise<boolean> {
  const srcRoot = NodePath.join(ctx.pluginClisDir, "host-guards");
  const installer = NodePath.join(srcRoot, "scripts", "install.sh");
  const bundleSrc = NodePath.join(srcRoot, "dist", "bin.mjs");
  if (!NodeFS.existsSync(installer) || !NodeFS.existsSync(bundleSrc)) {
    ctx.warn(`plugin-cli-sync: missing bundled host-guards under ${srcRoot}`);
    return false;
  }

  keepLegacyHostGuardShimsAside(ctx);
  if (migrateLegacyHostGuardsConf(ctx.paths, ctx.homeDir, ctx.env)) {
    ctx.log(
      `plugin-cli-sync: migrated legacy host-guards.conf to ${ctx.paths.hostGuardsConfigPath}`,
    );
  }

  const baseEnrichedPath = buildEnrichedToolPath(ctx.homeDir, ctx.env.PATH);
  const enrichedPath =
    runtime.kind === "node"
      ? `${baseEnrichedPath}:${NodePath.dirname(runtime.nodeBin)}`
      : baseEnrichedPath;
  const args = [installer, "--no-hooks", "--prefix", ctx.paths.prefix];
  const res = await execFileAsync("bash", args, {
    cwd: srcRoot,
    env: {
      ...ctx.env,
      HOME: ctx.homeDir,
      PATH: enrichedPath,
      HOST_GUARDS_BUNDLE: bundleSrc,
    },
    timeoutMs: 30_000,
  });
  if (res.spawnError) {
    ctx.warn(`plugin-cli-sync: host-guards install failed to spawn: ${res.spawnError}`);
    return false;
  }
  if (res.status !== 0) {
    const detail = `${res.stderr}\n${res.stdout}`.trim();
    ctx.warn(`plugin-cli-sync: host-guards install exited ${String(res.status)}: ${detail}`);
    return false;
  }
  ctx.log(`plugin-cli-sync: installed host-guards under ${ctx.paths.prefix}`);
  return true;
}

function findKeptRealCandidate(realDir: string, name: string): string | null {
  const primary = NodePath.join(realDir, name);
  if (
    pathEntryExists(primary) &&
    !isMarsCodeGuardShim(primary) &&
    !isLegacyDevtoolsGuardShim(primary)
  ) {
    return primary;
  }
  if (!NodeFS.existsSync(realDir)) return null;
  const prefix = `${name}.displaced.`;
  const displaced: Array<{
    readonly full: string;
    readonly name: string;
    readonly mtimeMs: number;
  }> = [];
  for (const entry of NodeFS.readdirSync(realDir)) {
    if (!entry.startsWith(prefix)) continue;
    const full = NodePath.join(realDir, entry);
    if (isMarsCodeGuardShim(full) || isLegacyDevtoolsGuardShim(full)) continue;
    try {
      const stat = NodeFS.lstatSync(full);
      displaced.push({ full, name: entry, mtimeMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  displaced.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return displaced[0]?.full ?? null;
}

function restoreOrRemoveGuardShim(targetPath: string, realDir: string, name: string): void {
  if (!isMarsCodeGuardShim(targetPath)) return;
  const keptRealPath = findKeptRealCandidate(realDir, name);
  if (keptRealPath !== null) {
    const stat = NodeFS.lstatSync(keptRealPath);
    const tmpPath = `${targetPath}.restore.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
    try {
      if (stat.isSymbolicLink()) {
        NodeFS.symlinkSync(NodeFS.readlinkSync(keptRealPath), tmpPath);
      } else if (stat.isFile()) {
        NodeFS.copyFileSync(keptRealPath, tmpPath);
        NodeFS.chmodSync(tmpPath, stat.mode & 0o777);
      } else {
        NodeFS.rmSync(targetPath, { force: true });
        return;
      }
      NodeFS.renameSync(tmpPath, targetPath);
      NodeFS.rmSync(keptRealPath, { force: true });
      return;
    } catch {
      NodeFS.rmSync(tmpPath, { force: true });
    }
  }
  NodeFS.rmSync(targetPath, { force: true });
}

function uninstallHostGuards(ctx: PluginCliOpContext): void {
  for (const name of HOST_GUARDS_BIN_SHIMS) {
    restoreOrRemoveGuardShim(
      NodePath.join(ctx.paths.binDir, name),
      ctx.paths.hostGuardsRealDir,
      name,
    );
  }
  for (const name of HOST_GUARDS_GUARD_SHIMS) {
    restoreOrRemoveGuardShim(
      NodePath.join(ctx.paths.guardsDir, name),
      ctx.paths.hostGuardsRealDir,
      name,
    );
  }
  const cliWrapper = NodePath.join(ctx.paths.binDir, "marscode-host-guard");
  if (isMarsCodeHostGuardWrapper(cliWrapper)) {
    NodeFS.rmSync(cliWrapper, { force: true });
    ctx.log(`plugin-cli-sync: removed ${cliWrapper}`);
  }
  for (const file of ["bin.mjs", "shim-depth.sh", "ports-env.sh"]) {
    NodeFS.rmSync(NodePath.join(ctx.paths.hostGuardsDir, file), { force: true });
  }
}

export async function installHostGuardsPluginClis(
  ctx: PluginCliOpContext,
  runtime: PluginNodeRuntime,
): Promise<boolean> {
  if (runtime.kind !== "node") {
    ctx.warn(
      "plugin-cli-sync: hostGuards requires a real node binary (Electron runtime is unsupported)",
    );
    return false;
  }
  const guardOk = await installMarscodeGuard(ctx, runtime);
  const hostOk = await installHostGuards(ctx, runtime);
  return guardOk && hostOk;
}

export function uninstallHostGuardsPluginClis(ctx: PluginCliOpContext): void {
  uninstallMarscodeGuard(ctx);
  uninstallHostGuards(ctx);
}

export function isHostGuardsPluginPresentOnDisk(paths: PluginCliPaths): boolean {
  const guardBin = NodePath.join(paths.binDir, "marscode-guard");
  const guardBundle = NodePath.join(paths.guardLibDir, "dist", "bin.mjs");
  const guardLegacyEntry = NodePath.join(paths.guardLibDir, "cli.ts");
  const hasGuard = isMarsCodeGuardWrapper(guardBin)
    ? isWrapperRuntimeExecutable(guardBin) &&
      (NodeFS.existsSync(guardBundle) || NodeFS.existsSync(guardLegacyEntry))
    : pathEntryExists(guardBin) && !isLegacyDevtoolsNodeCli(guardBin, "marscode-guard");
  const hostGuardBin = NodePath.join(paths.binDir, "marscode-host-guard");
  const hostGuardBundle = NodePath.join(paths.hostGuardsDir, "bin.mjs");
  const hasHostGuard =
    isMarsCodeHostGuardWrapper(hostGuardBin) &&
    isWrapperRuntimeExecutable(hostGuardBin) &&
    NodeFS.existsSync(hostGuardBundle);
  return hasGuard && hasHostGuard;
}

export function hasAnyHostGuardsCliOnDisk(paths: PluginCliPaths): boolean {
  if (isMarsCodeGuardWrapper(NodePath.join(paths.binDir, "marscode-guard"))) return true;
  if (isMarsCodeHostGuardWrapper(NodePath.join(paths.binDir, "marscode-host-guard"))) return true;
  if (
    HOST_GUARDS_BIN_SHIMS.some((name) => isMarsCodeGuardShim(NodePath.join(paths.binDir, name)))
  ) {
    return true;
  }
  return HOST_GUARDS_GUARD_SHIMS.some((name) =>
    isMarsCodeGuardShim(NodePath.join(paths.guardsDir, name)),
  );
}
