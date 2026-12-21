// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone post-merge installer runs from extracted base tree without Effect/node_modules.
// Installs the shared Python stdlib package (packages/rsi-core/marscode_rsi)
// at <prefix>/lib/marscode-rsi/marscode_rsi via atomic release symlink swap.
// Refuses to overwrite an unmanaged real directory occupying the target path.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { syncInstalledDesignScan } from "./marscode-sync-design-scan.ts";

export const RSI_CORE_PKG = "marscode_rsi";
export const RSI_CORE_MARKER = ".marscode-rsi-managed";
const STALE_RELEASE_MS = 10 * 60_000;

/** The package source directory in a worktree or primary checkout, or null if absent. */
export function rsiCoreSource(worktree: string, primary: string): string | null {
  for (const root of [worktree, primary]) {
    const cand = NodePath.join(root, "packages", "rsi-core", RSI_CORE_PKG);
    if (NodeFS.existsSync(NodePath.join(cand, "__init__.py"))) return cand;
  }
  return null;
}

function listPythonFiles(dir: string): ReadonlyArray<string> {
  return NodeFS.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".py"))
    .map((entry) => entry.name)
    .sort();
}

function samePackageContents(srcDir: string, dstDir: string): boolean {
  let dstStat: NodeFS.Stats;
  try {
    dstStat = NodeFS.lstatSync(dstDir);
  } catch {
    return false;
  }
  if (!dstStat.isSymbolicLink() && !dstStat.isDirectory()) return false;
  if (!NodeFS.existsSync(NodePath.join(dstDir, RSI_CORE_MARKER))) return false;
  const srcFiles = listPythonFiles(srcDir);
  let dstFiles: ReadonlyArray<string>;
  try {
    dstFiles = listPythonFiles(dstDir);
  } catch {
    return false;
  }
  if (srcFiles.length !== dstFiles.length) return false;
  for (let i = 0; i < srcFiles.length; i++) {
    const name = srcFiles[i]!;
    if (name !== dstFiles[i]) return false;
    const srcText = NodeFS.readFileSync(NodePath.join(srcDir, name));
    const dstText = NodeFS.readFileSync(NodePath.join(dstDir, name));
    if (!srcText.equals(dstText)) return false;
  }
  return true;
}

function isManagedSymlink(target: string, releasesDir: string): boolean {
  let rawLink: string;
  try {
    rawLink = NodeFS.readlinkSync(target);
  } catch {
    return false;
  }
  const absLink = NodePath.resolve(NodePath.dirname(target), rawLink);
  let realReleases: string;
  try {
    realReleases = NodeFS.realpathSync(releasesDir);
  } catch {
    realReleases = NodePath.resolve(releasesDir);
  }
  let resolvedLink = absLink;
  try {
    resolvedLink = NodeFS.realpathSync(absLink);
  } catch {
    // Dangling link: compare resolved parent path against releasesDir.
    resolvedLink = absLink;
  }
  return (
    resolvedLink.startsWith(`${realReleases}${NodePath.sep}`) ||
    absLink.startsWith(`${NodePath.resolve(releasesDir)}${NodePath.sep}`)
  );
}

function isUnmanagedTarget(target: string, releasesDir: string): boolean {
  let st: NodeFS.Stats;
  try {
    st = NodeFS.lstatSync(target);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) return !isManagedSymlink(target, releasesDir);
  if (st.isDirectory()) {
    return !NodeFS.existsSync(NodePath.join(target, RSI_CORE_MARKER));
  }
  return true;
}

function pruneOldReleases(releasesDir: string, activeTarget: string): void {
  let activeReal = "";
  try {
    activeReal = NodeFS.realpathSync(activeTarget);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_RELEASE_MS;
  for (const entry of NodeFS.readdirSync(releasesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(`${RSI_CORE_PKG}.`)) continue;
    const full = NodePath.join(releasesDir, entry.name);
    let realFull = full;
    try {
      realFull = NodeFS.realpathSync(full);
    } catch {
      continue;
    }
    if (realFull === activeReal) continue;
    try {
      if (NodeFS.statSync(full).mtimeMs < cutoff) {
        NodeFS.rmSync(full, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup of stale staging releases.
    }
  }
}

/**
 * Install `srcDir` into `<libRoot>/marscode_rsi` atomically:
 * returns "installed", "current", or "kept" (when an unmanaged path occupies the target).
 */
export function installRsiCore(
  srcDir: string,
  opts: {
    readonly libRoot: string;
    readonly log: (msg: string) => void;
    readonly warn: (msg: string) => void;
  },
): "installed" | "current" | "kept" {
  if (!NodeFS.existsSync(NodePath.join(srcDir, "__init__.py"))) {
    throw new Error(`marscode-sync: missing ${RSI_CORE_PKG}/__init__.py in ${srcDir}`);
  }
  const target = NodePath.join(opts.libRoot, RSI_CORE_PKG);
  const releasesDir = NodePath.join(opts.libRoot, ".releases");
  if (isUnmanagedTarget(target, releasesDir)) {
    opts.warn(
      `marscode-sync: warning: skipped ${RSI_CORE_PKG}: kept ${target} (unmanaged entry, not installed by marscode-sync); remove it to let marscode-sync install ${RSI_CORE_PKG}.`,
    );
    return "kept";
  }
  if (samePackageContents(srcDir, target)) return "current";

  NodeFS.mkdirSync(releasesDir, { recursive: true });
  const stage = NodePath.join(releasesDir, `${RSI_CORE_PKG}.${process.pid}.${Date.now()}`);
  const linkTmp = NodePath.join(opts.libRoot, `.${RSI_CORE_PKG}.link.${process.pid}`);
  try {
    NodeFS.mkdirSync(stage, { recursive: true });
    for (const file of listPythonFiles(srcDir)) {
      NodeFS.copyFileSync(NodePath.join(srcDir, file), NodePath.join(stage, file));
      NodeFS.chmodSync(NodePath.join(stage, file), 0o644);
    }
    NodeFS.writeFileSync(NodePath.join(stage, RSI_CORE_MARKER), "installed-by-marscode\n");
    try {
      const existing = NodeFS.lstatSync(target);
      if (!existing.isSymbolicLink() && existing.isDirectory()) {
        NodeFS.renameSync(
          target,
          NodePath.join(releasesDir, `${RSI_CORE_PKG}.legacy.${process.pid}.${Date.now()}`),
        );
      }
    } catch {
      // Target does not exist yet.
    }
    NodeFS.rmSync(linkTmp, { force: true });
    NodeFS.symlinkSync(stage, linkTmp);
    NodeFS.renameSync(linkTmp, target);
  } catch (err) {
    NodeFS.rmSync(linkTmp, { force: true });
    NodeFS.rmSync(stage, { recursive: true, force: true });
    throw err;
  }
  pruneOldReleases(releasesDir, target);
  opts.log(`marscode-sync: installed ${target}`);
  return "installed";
}

/** Sync `<prefix>/lib/marscode-rsi/marscode_rsi` from `worktree` or `primary` when present. */
export function syncInstalledRsiCore(input: {
  readonly worktree: string;
  readonly primary: string;
  readonly prefix: string;
  readonly log: (msg: string) => void;
  readonly warn: (msg: string) => void;
}): "installed" | "current" | "kept" | "missing" {
  const src = rsiCoreSource(input.worktree, input.primary);
  if (src === null) return "missing";
  return installRsiCore(src, {
    libRoot: NodePath.join(input.prefix, "lib", "marscode-rsi"),
    log: input.log,
    warn: input.warn,
  });
}

/** Sync both the playbook design scan and `marscode_rsi` stdlib package after CLI installs. */
export function syncPlaybookSidecars(input: {
  readonly worktree: string;
  readonly primary: string;
  readonly dataRoot: string;
  readonly libDir: string;
  readonly prefix: string;
  readonly buildDesignScan: () => void;
  readonly log: (msg: string) => void;
  readonly warn: (msg: string) => void;
}): void {
  syncInstalledDesignScan({
    places: { worktree: input.worktree, dataRoot: input.dataRoot, libDir: input.libDir },
    prefix: input.prefix,
    build: input.buildDesignScan,
    log: input.log,
    warn: input.warn,
  });
  syncInstalledRsiCore({
    worktree: input.worktree,
    primary: input.primary,
    prefix: input.prefix,
    log: input.log,
    warn: input.warn,
  });
}
