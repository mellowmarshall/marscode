// oxlint-disable effecttsgo/node-builtin-import -- Source-built Cerno plugin reconciliation: clone/pull repo, compile, smoke-test, and atomically install or uninstall.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";

import { keepLegacyAside, pathEntryExists, type PluginCliPaths } from "./PluginCliCatalog.ts";
import { execFileAsync } from "./PluginCliNodeOps.ts";
import {
  CERNO_MANAGED_BIN_NAMES,
  CERNO_SYMLINKS,
  CERNO_TELEMETRY_TARGET,
  inspectManagedCheckoutDir,
  isCernoBinaryPresent,
  isCernoNativeArchSupported,
  isExecutableFile,
  isMarsCodeOwnedCernoEntry,
  readCernoReceipt,
  resolveCernoRepoBranch,
  resolveCernoRepoDir,
  resolveCernoRepoUrl,
  SAFE_SHA_RE,
  saveCernoReceipt,
  sha256File,
  type CernoInstallReceipt,
} from "./PluginCernoInspect.ts";

const CERNO_HELPER_SCRIPTS = [
  "cerno_telemetry_patterns.py",
  "cerno_telemetry_scrub.py",
  "cerno_telemetry_upload.py",
  "cerno_telemetry_pull.py",
  "cerno_mcp.py",
] as const;

const GIT_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 120_000;
const SMOKE_TIMEOUT_MS = 15_000;

export interface ReconcileCernoPluginInput {
  readonly enabled: boolean;
  readonly paths: PluginCliPaths;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly arch?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly repoUrl?: string | undefined;
  readonly branch?: string | undefined;
  readonly repoDir?: string | undefined;
  readonly skipNetworkFetch?: boolean | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
}

export interface ReconcileCernoPluginResult {
  readonly action: "installed" | "removed" | "skipped" | "unsupported" | "failed";
  readonly commitSha?: string | undefined;
  readonly commitTimestampMs?: number | undefined;
  readonly detail?: string | undefined;
}

function copyFileAtomic(srcPath: string, destPath: string, mode: number): void {
  NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true });
  const tmpPath = NodePath.join(
    NodePath.dirname(destPath),
    `.${NodePath.basename(destPath)}.next.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  try {
    NodeFS.copyFileSync(srcPath, tmpPath);
    NodeFS.chmodSync(tmpPath, mode);
    NodeFS.renameSync(tmpPath, destPath);
  } catch (err) {
    NodeFS.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function createSymlinkAtomic(target: string, linkPath: string): void {
  NodeFS.mkdirSync(NodePath.dirname(linkPath), { recursive: true });
  const tmpLink = NodePath.join(
    NodePath.dirname(linkPath),
    `.${NodePath.basename(linkPath)}.lnk.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  try {
    NodeFS.symlinkSync(target, tmpLink);
    NodeFS.renameSync(tmpLink, linkPath);
  } catch (err) {
    NodeFS.rmSync(tmpLink, { force: true });
    throw err;
  }
}

/**
 * Checks whether an entry in `binDir` is safe to overwrite:
 * - Returns `"replace"` when absent, MarsCode-owned, or first-time displaced (freshly backed up to `legacyAsideDir`).
 * - Returns `"skip"` when a non-MarsCode replacement already exists AND either a prior backup exists
 *   or MarsCode previously owned the slot (user explicitly replaced MarsCode's binary/link).
 */
function prepareManagedBinSlot(input: {
  readonly paths: PluginCliPaths;
  readonly name: string;
  readonly existingReceipt: CernoInstallReceipt | null;
  readonly displaced: Set<string>;
  readonly log: (msg: string) => void;
  readonly warn: (msg: string) => void;
}): "replace" | "skip" {
  const destPath = NodePath.join(input.paths.binDir, input.name);
  if (!pathEntryExists(destPath)) return "replace";
  if (isMarsCodeOwnedCernoEntry(input.paths, input.name, input.existingReceipt)) return "replace";
  const asidePath = NodePath.join(input.paths.legacyAsideDir, input.name);
  if (input.existingReceipt?.managedByMarsCode || pathEntryExists(asidePath)) {
    input.warn(
      `plugin-cli-sync: skipped ${input.name}; non-MarsCode entry exists at ${destPath} alongside an existing receipt or backup`,
    );
    return "skip";
  }
  if (keepLegacyAside(destPath, asidePath)) {
    input.log(`plugin-cli-sync: preserved displaced ${input.name} at ${asidePath}`);
    input.displaced.add(input.name);
    return "replace";
  }
  input.warn(`plugin-cli-sync: skipped ${input.name}; unable to preserve existing ${destPath}`);
  return "skip";
}

function uninstallManagedCerno(paths: PluginCliPaths, log: (msg: string) => void): boolean {
  const receipt = readCernoReceipt(paths.cernoReceiptPath);
  if (!receipt?.managedByMarsCode) return false;
  let removedAny = false;
  const cernoBin = NodePath.join(paths.binDir, "cerno");
  if (pathEntryExists(cernoBin) && isMarsCodeOwnedCernoEntry(paths, "cerno", receipt)) {
    NodeFS.rmSync(cernoBin, { force: true });
    removedAny = true;
  }
  for (const name of CERNO_SYMLINKS) {
    if (isMarsCodeOwnedCernoEntry(paths, name, receipt)) {
      NodeFS.rmSync(NodePath.join(paths.binDir, name), { force: true });
      removedAny = true;
    }
  }
  if (isMarsCodeOwnedCernoEntry(paths, "cerno-telemetry", receipt)) {
    NodeFS.rmSync(NodePath.join(paths.binDir, "cerno-telemetry"), { force: true });
    removedAny = true;
  }

  for (const name of receipt.displacedEntries ?? []) {
    if (!CERNO_MANAGED_BIN_NAMES.has(name)) continue;
    const destPath = NodePath.join(paths.binDir, name);
    const asidePath = NodePath.join(paths.legacyAsideDir, name);
    if (!pathEntryExists(destPath) && pathEntryExists(asidePath)) {
      try {
        NodeFS.renameSync(asidePath, destPath);
        log(`plugin-cli-sync: restored displaced ${name} to ${destPath}`);
        removedAny = true;
      } catch {
        // Leave aside backup intact if rename fails.
      }
    }
  }

  NodeFS.rmSync(paths.cernoReceiptPath, { force: true });
  if (removedAny) {
    log(`plugin-cli-sync: removed MarsCode-managed cerno binaries from ${paths.binDir}`);
  }
  return removedAny;
}

async function ensureCernoCheckout(input: {
  readonly repoDir: string;
  readonly managedReposRoot: string;
  readonly repoUrl: string;
  readonly branch: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly skipNetworkFetch: boolean;
  readonly warn: (msg: string) => void;
}): Promise<
  | { readonly ok: true; readonly commitSha: string; readonly commitTimestampMs: number }
  | { readonly ok: false; readonly detail: string }
> {
  const gitEnv = { ...input.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  const dirCheck = inspectManagedCheckoutDir(input.repoDir, input.managedReposRoot);
  if (dirCheck.isSymlink) {
    return {
      ok: false,
      detail: `refusing to operate on symlinked cerno repoDir: ${input.repoDir}`,
    };
  }
  const isManagedCheckout = dirCheck.isManaged;
  const hasGit = NodeFS.existsSync(NodePath.join(input.repoDir, ".git"));

  if (!hasGit) {
    if (NodeFS.existsSync(input.repoDir)) {
      if (isManagedCheckout) {
        NodeFS.rmSync(input.repoDir, { recursive: true, force: true });
      } else {
        try {
          if (NodeFS.readdirSync(input.repoDir).length > 0) {
            return {
              ok: false,
              detail: `refusing to overwrite non-empty custom cerno repoDir without .git: ${input.repoDir}`,
            };
          }
        } catch {
          return {
            ok: false,
            detail: `custom cerno repoDir is not a readable directory: ${input.repoDir}`,
          };
        }
      }
    }
    NodeFS.mkdirSync(NodePath.dirname(input.repoDir), { recursive: true });
    const cloneArgs = [
      "clone",
      "--depth",
      "1",
      "--branch",
      input.branch,
      "--",
      input.repoUrl,
      input.repoDir,
    ];
    const cloned = await execFileAsync("git", cloneArgs, {
      cwd: NodePath.dirname(input.repoDir),
      env: gitEnv,
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (cloned.spawnError || cloned.status !== 0) {
      return {
        ok: false,
        detail: `git clone failed: ${cloned.spawnError ?? (cloned.stderr || cloned.stdout).trim()}`,
      };
    }
  } else if (isManagedCheckout && !input.skipNetworkFetch) {
    const fetched = await execFileAsync("git", ["fetch", "--depth", "1", "origin", input.branch], {
      cwd: input.repoDir,
      env: gitEnv,
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (!fetched.spawnError && fetched.status === 0) {
      const checkedOut = await execFileAsync(
        "git",
        ["checkout", "-f", "-B", input.branch, "FETCH_HEAD"],
        {
          cwd: input.repoDir,
          env: gitEnv,
          timeoutMs: GIT_TIMEOUT_MS,
        },
      );
      if (checkedOut.spawnError || checkedOut.status !== 0) {
        return {
          ok: false,
          detail: `git checkout failed: ${checkedOut.spawnError ?? (checkedOut.stderr || checkedOut.stdout).trim()}`,
        };
      }
      await execFileAsync("git", ["clean", "-fdx"], {
        cwd: input.repoDir,
        env: gitEnv,
        timeoutMs: GIT_TIMEOUT_MS,
      });
    } else {
      input.warn(
        `plugin-cli-sync: cerno git fetch failed (continuing with local checkout): ${fetched.spawnError ?? fetched.stderr.trim()}`,
      );
    }
  }

  const headRes = await execFileAsync("git", ["show", "-s", "--format=%H%n%ct", "HEAD"], {
    cwd: input.repoDir,
    env: gitEnv,
    timeoutMs: SMOKE_TIMEOUT_MS,
  });
  if (headRes.spawnError || headRes.status !== 0) {
    return {
      ok: false,
      detail: `git show HEAD failed: ${headRes.spawnError ?? headRes.stderr.trim()}`,
    };
  }
  const [rawSha = "", rawEpoch = "0"] = headRes.stdout.trim().split(/\r?\n/);
  const commitSha = rawSha.trim().toLowerCase();
  const epochSec = Number.parseInt(rawEpoch.trim(), 10);
  if (!SAFE_SHA_RE.test(commitSha)) {
    return { ok: false, detail: `unexpected cerno HEAD sha: ${rawSha}` };
  }
  return {
    ok: true,
    commitSha,
    commitTimestampMs: Number.isFinite(epochSec) && epochSec > 0 ? epochSec * 1000 : 0,
  };
}

function resolveBuiltCernoBinary(repoDir: string): string | null {
  const candidates = [
    NodePath.join(repoDir, "native", "c", "cernibundus_o1_s4"),
    NodePath.join(repoDir, "cerno"),
  ];
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export async function reconcileCernoPlugin(
  input: ReconcileCernoPluginInput,
): Promise<ReconcileCernoPluginResult> {
  const env = input.env ?? process.env;
  const arch = input.arch ?? HostProcess.Architecture.defaultValue();
  const log = input.log ?? (() => undefined);
  const warn = input.warn ?? (() => undefined);

  if (!input.enabled) {
    const removed = uninstallManagedCerno(input.paths, log);
    return { action: removed ? "removed" : "skipped" };
  }

  if (!isCernoNativeArchSupported(input.platform, arch)) {
    return {
      action: "unsupported",
      detail: `cerno native C11 AVX2 binary requires linux-x64 (host is ${input.platform}-${arch})`,
    };
  }

  const repoUrl = resolveCernoRepoUrl(input.repoUrl);
  const branch = resolveCernoRepoBranch(input.branch);
  const repoDir = resolveCernoRepoDir(input.paths, input.repoDir);

  const checkout = await ensureCernoCheckout({
    repoDir,
    managedReposRoot: input.paths.pluginReposDir,
    repoUrl,
    branch,
    env,
    skipNetworkFetch: input.skipNetworkFetch === true,
    warn,
  });
  if (!checkout.ok) {
    warn(`plugin-cli-sync: cerno repo sync failed: ${checkout.detail}`);
    return { action: "failed", detail: checkout.detail };
  }

  const existingReceipt = readCernoReceipt(input.paths.cernoReceiptPath);
  if (existingReceipt?.commitSha === checkout.commitSha && isCernoBinaryPresent(input.paths)) {
    return {
      action: "skipped",
      commitSha: checkout.commitSha,
      commitTimestampMs: checkout.commitTimestampMs,
    };
  }

  const buildRes = await execFileAsync("make", [], {
    cwd: repoDir,
    env,
    timeoutMs: BUILD_TIMEOUT_MS,
  });
  if (buildRes.spawnError || buildRes.status !== 0) {
    const detail = `make failed: ${buildRes.spawnError ?? (buildRes.stderr || buildRes.stdout).trim()}`;
    warn(`plugin-cli-sync: cerno build failed: ${detail}`);
    return { action: "failed", detail };
  }

  const builtBin = resolveBuiltCernoBinary(repoDir);
  if (!builtBin) {
    const detail = "built cerno executable not found after make";
    warn(`plugin-cli-sync: ${detail}`);
    return { action: "failed", detail };
  }

  // `cernibundus_o1_s4` is a multi-call binary that dispatches CLI mode (`--version`) on
  // `basename(argv[0]) == "cerno"`. Invoke it through a temporary symlink named `cerno`.
  NodeFS.mkdirSync(input.paths.binDir, { recursive: true });
  const smokeDir = NodeFS.mkdtempSync(NodePath.join(input.paths.binDir, ".cerno-smoke-"));
  const smokeBin = NodePath.join(smokeDir, "cerno");
  let smokeRes: Awaited<ReturnType<typeof execFileAsync>>;
  try {
    NodeFS.symlinkSync(builtBin, smokeBin);
    smokeRes = await execFileAsync(smokeBin, ["--version"], {
      cwd: repoDir,
      env,
      timeoutMs: SMOKE_TIMEOUT_MS,
    });
  } finally {
    NodeFS.rmSync(smokeDir, { recursive: true, force: true });
  }
  if (smokeRes.spawnError || smokeRes.status !== 0) {
    const detail = `cerno --version smoke test failed: ${smokeRes.spawnError ?? (smokeRes.stderr || smokeRes.stdout).trim()}`;
    warn(`plugin-cli-sync: ${detail}`);
    return { action: "failed", detail };
  }

  const installedBinarySha256 = sha256File(builtBin);
  const displaced = new Set<string>(existingReceipt?.displacedEntries ?? []);

  const binSlot = prepareManagedBinSlot({
    paths: input.paths,
    name: "cerno",
    existingReceipt,
    displaced,
    log,
    warn,
  });
  if (binSlot === "skip") {
    return {
      action: "skipped",
      commitSha: checkout.commitSha,
      commitTimestampMs: checkout.commitTimestampMs,
    };
  }
  copyFileAtomic(builtBin, NodePath.join(input.paths.binDir, "cerno"), 0o755);
  for (const name of CERNO_SYMLINKS) {
    if (
      prepareManagedBinSlot({
        paths: input.paths,
        name,
        existingReceipt,
        displaced,
        log,
        warn,
      }) === "replace"
    ) {
      createSymlinkAtomic("cerno", NodePath.join(input.paths.binDir, name));
    }
  }

  const telemetrySrc = NodePath.join(repoDir, "code", "cerno_telemetry.py");
  if (NodeFS.existsSync(telemetrySrc)) {
    copyFileAtomic(
      telemetrySrc,
      NodePath.join(input.paths.cernoShareDir, "cerno_telemetry.py"),
      0o755,
    );
    if (
      prepareManagedBinSlot({
        paths: input.paths,
        name: "cerno-telemetry",
        existingReceipt,
        displaced,
        log,
        warn,
      }) === "replace"
    ) {
      createSymlinkAtomic(
        CERNO_TELEMETRY_TARGET,
        NodePath.join(input.paths.binDir, "cerno-telemetry"),
      );
    }
  }
  for (const script of CERNO_HELPER_SCRIPTS) {
    const src = NodePath.join(repoDir, "code", script);
    if (NodeFS.existsSync(src)) {
      copyFileAtomic(src, NodePath.join(input.paths.cernoShareDir, script), 0o644);
    }
  }

  const modelSrc = NodePath.join(repoDir, "models", "cernibundus_ssm.int8.cerno");
  if (NodeFS.existsSync(modelSrc)) {
    const modelsDir = NodePath.join(input.paths.cernoShareDir, "models");
    const cutoffsSrc = `${modelSrc}.cutoffs`;
    if (NodeFS.existsSync(cutoffsSrc)) {
      copyFileAtomic(
        cutoffsSrc,
        NodePath.join(modelsDir, "cernibundus_ssm.int8.cerno.cutoffs"),
        0o644,
      );
    }
    copyFileAtomic(modelSrc, NodePath.join(modelsDir, "cernibundus_ssm.int8.cerno"), 0o644);
  }

  saveCernoReceipt(input.paths.cernoReceiptPath, {
    schema: 1,
    repoUrl,
    branch,
    commitSha: checkout.commitSha,
    commitTimestampMs: checkout.commitTimestampMs,
    managedByMarsCode: true,
    ...(installedBinarySha256 ? { installedBinarySha256 } : {}),
    ...(displaced.size > 0 ? { displacedEntries: [...displaced].toSorted() } : {}),
  });

  log(
    `plugin-cli-sync: installed cerno ${checkout.commitSha.slice(0, 12)} to ${input.paths.binDir}`,
  );
  return {
    action: "installed",
    commitSha: checkout.commitSha,
    commitTimestampMs: checkout.commitTimestampMs,
  };
}
