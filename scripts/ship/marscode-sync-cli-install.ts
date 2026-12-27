// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge installer runs from extracted base tree without Effect/node_modules.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SyncBinaryTarget } from "./marscode-sync-catalog.ts";
import { DESIGN_SCAN, designScanBundle } from "./marscode-sync-design-scan.ts";
import { acquireSyncLock, runChecked, runCmd } from "./marscode-sync-install.ts";
import {
  assertMayReplace,
  CliParityRefusal,
  WRAPPER_MARKER,
  wrapperBundlePath,
} from "./marscode-sync-parity.ts";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function atomicInstallNodeCli(
  worktree: string,
  target: SyncBinaryTarget,
  opts: {
    readonly binDir: string;
    readonly libDir: string;
    readonly nodeBin: string;
    readonly log: (msg: string) => void;
    readonly probeTimeoutMs?: number | undefined;
  },
): void {
  const bundleSrc = NodePath.join(worktree, target.pkgRel, "dist", "bin.mjs");
  if (!NodeFS.existsSync(bundleSrc)) {
    throw new Error(`marscode-sync: missing built bundle ${bundleSrc}`);
  }
  const releasesDir = NodePath.join(opts.libDir, ".releases");
  NodeFS.mkdirSync(opts.binDir, { recursive: true, mode: 0o755 });
  NodeFS.mkdirSync(releasesDir, { recursive: true, mode: 0o755 });
  const releaseInstallLock = acquireSyncLock(NodePath.join(opts.libDir, ".install.lock"));

  const linkTmp = NodePath.join(opts.libDir, `.${target.binName}.next.${process.pid}`);
  const wrapperTmp = NodePath.join(opts.binDir, `.${target.binName}.next.${process.pid}`);
  let stageDir = "";
  let committed = false;
  try {
    stageDir = NodeFS.mkdtempSync(NodePath.join(releasesDir, `${target.binName}.`));
    const distDir = NodePath.join(stageDir, "dist");
    NodeFS.mkdirSync(distDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(stageDir, "package.json"), '{"type":"module"}\n', {
      mode: 0o644,
    });
    NodeFS.copyFileSync(bundleSrc, NodePath.join(distDir, "bin.mjs"));
    NodeFS.chmodSync(NodePath.join(distDir, "bin.mjs"), 0o755);

    if (target.id === "playbook" && NodeFS.existsSync(designScanBundle(worktree))) {
      NodeFS.copyFileSync(designScanBundle(worktree), NodePath.join(distDir, DESIGN_SCAN));
    }
    if (target.id === "surface") {
      const templatesSrc = NodePath.join(worktree, target.pkgRel, "templates");
      if (NodeFS.existsSync(templatesSrc)) {
        NodeFS.cpSync(templatesSrc, NodePath.join(stageDir, "templates"), { recursive: true });
      }
    }

    runChecked(opts.nodeBin, [NodePath.join(distDir, "bin.mjs"), "--help"], { cwd: stageDir });

    const targetLink = NodePath.join(opts.libDir, target.binName);
    assertMayReplace({
      binName: target.binName,
      binPath: NodePath.join(opts.binDir, target.binName),
      bundlePath: wrapperBundlePath(opts.libDir, target.binName),
      stagedBundle: NodePath.join(distDir, "bin.mjs"),
      nodeBin: opts.nodeBin,
      cwd: stageDir,
      probeTimeoutMs: opts.probeTimeoutMs,
    });
    if (NodeFS.existsSync(targetLink) && !NodeFS.lstatSync(targetLink).isSymbolicLink()) {
      NodeFS.renameSync(
        targetLink,
        NodePath.join(releasesDir, `${target.binName}.legacy.${process.pid}`),
      );
    }
    NodeFS.rmSync(linkTmp, { force: true });
    NodeFS.symlinkSync(stageDir, linkTmp);
    NodeFS.renameSync(linkTmp, targetLink);

    const wrapper = [
      "#!/usr/bin/env bash",
      WRAPPER_MARKER,
      "set -euo pipefail",
      `node_bin=${shellQuote(opts.nodeBin)}`,
      'if [ ! -x "$node_bin" ]; then',
      '  node_bin="$(command -v node)"',
      "fi",
      `exec "$node_bin" ${shellQuote(wrapperBundlePath(opts.libDir, target.binName))} "$@"`,
      "",
    ].join("\n");
    NodeFS.writeFileSync(wrapperTmp, wrapper, { mode: 0o755 });
    NodeFS.chmodSync(wrapperTmp, 0o755);
    NodeFS.renameSync(wrapperTmp, NodePath.join(opts.binDir, target.binName));
    committed = true;

    for (const entry of NodeFS.readdirSync(releasesDir)) {
      if (!entry.startsWith(`${target.binName}.`)) continue;
      const full = NodePath.join(releasesDir, entry);
      if (full === stageDir) continue;
      NodeFS.rmSync(full, { recursive: true, force: true });
    }
    opts.log(
      `marscode-sync: installed ${NodePath.join(opts.binDir, target.binName)} -> ${targetLink}/dist/bin.mjs`,
    );
  } finally {
    if (!committed) {
      if (stageDir) NodeFS.rmSync(stageDir, { recursive: true, force: true });
      NodeFS.rmSync(linkTmp, { force: true });
      NodeFS.rmSync(wrapperTmp, { force: true });
    }
    releaseInstallLock();
  }
}

export function installNodeClis(
  worktree: string,
  targets: ReadonlyArray<SyncBinaryTarget>,
  opts: {
    readonly binDir: string;
    readonly libDir: string;
    readonly nodeBin: string;
    readonly log: (msg: string) => void;
    readonly warn: (msg: string) => void;
    readonly probeTimeoutMs?: number | undefined;
    readonly onInstalled: (target: SyncBinaryTarget) => void;
  },
): Array<{ readonly target: SyncBinaryTarget; readonly retry: boolean }> {
  const skipped: Array<{ readonly target: SyncBinaryTarget; readonly retry: boolean }> = [];
  for (const target of targets) {
    try {
      atomicInstallNodeCli(worktree, target, opts);
    } catch (err) {
      if (!(err instanceof CliParityRefusal)) throw err;
      opts.warn(err.message);
      skipped.push({ target, retry: err.retry });
      continue;
    }
    opts.onInstalled(target);
  }
  return skipped;
}

export function stageShipQueueVersion(
  headSha: string,
  opts: { readonly binDir: string; readonly libDir: string; readonly queueRoot: string },
): void {
  const bundlePath = NodePath.join(opts.libDir, "ship-queue", "dist", "bin.mjs");
  const binHash = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(bundlePath))
    .digest("hex")
    .slice(0, 12);
  const version = `v-${headSha.slice(0, 8)}-${binHash}`;
  const shipQueueBin = NodePath.join(opts.binDir, "ship-queue");
  const env = { ...process.env, SHIP_QUEUE_ROOT: opts.queueRoot };
  runChecked(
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
    { cwd: opts.libDir, env, inheritStdio: true },
  );
  runCmd(shipQueueBin, ["version", "prune"], { cwd: opts.libDir, env, inheritStdio: true });
}

export function installGuardScriptBundle(input: {
  readonly worktree: string;
  readonly installerRel: string;
  readonly installerArgs: ReadonlyArray<string>;
  readonly libDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly buildFilter?: string | undefined;
  readonly skipBuild?: boolean | undefined;
}): void {
  if (input.buildFilter && !input.skipBuild) {
    runChecked("vp", ["run", "--filter", input.buildFilter, "build"], {
      cwd: input.worktree,
      env: input.env,
      inheritStdio: true,
    });
  }
  const installer = NodePath.join(input.worktree, input.installerRel);
  const releaseLock = acquireSyncLock(NodePath.join(input.libDir, ".install.lock"));
  try {
    runChecked("bash", [installer, ...input.installerArgs], {
      cwd: input.worktree,
      env: input.env,
      inheritStdio: true,
    });
  } finally {
    releaseLock();
  }
}
