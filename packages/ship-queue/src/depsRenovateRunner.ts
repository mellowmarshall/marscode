// oxlint-disable effecttsgo/node-builtin-import -- Single-pass Renovate runner producing an age-verified patch bundle in dryRun=full mode.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  buildSafeRenovateEnv,
  detectActiveManagers,
  ensureRenovateCacheDir,
  renovateEcosystemPackageRules,
  resolveSafeTmpDir,
} from "./depsEcosystems.ts";
import { MINIMUM_RELEASE_AGE, type ExportPatchReceipt } from "./depsExportPatch.ts";
import { buildPinPackageRules, buildRenovateCustomManagers, validatePinsSpec } from "./pins.ts";
import { isProcessAlive } from "./processIdentity.ts";
import type { ProcessRunner } from "./types.ts";
import { launchDetachedWorker, withoutAppImageRuntime } from "./workerLauncher.ts";
import { readCurrentWorkerVersion } from "./workerVersion.ts";

const RENOVATE_TIMEOUT_MS = 30 * 60_000;

export type SinglePassRenovateResult =
  | { readonly kind: "clean" }
  | { readonly kind: "patch"; readonly receipt: ExportPatchReceipt; readonly patchBytes: Buffer };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function defaultRenovateBin(): string {
  const fromEnv = process.env.SHIP_QUEUE_RENOVATE_BIN?.trim();
  if (fromEnv) return fromEnv;
  return NodePath.join(
    NodeOS.homedir(),
    ".local",
    "share",
    "ship-queue-ci",
    "renovate",
    "node_modules",
    ".bin",
    "renovate",
  );
}

function resolveExporterCommand(explicitBin?: string): string {
  if (explicitBin) return `${shellQuote(explicitBin)} deps export-patch`;
  const homeBin = NodePath.join(NodeOS.homedir(), ".local", "bin", "ship-queue");
  if (NodeFS.existsSync(homeBin)) return `${shellQuote(homeBin)} deps export-patch`;
  const siblingCli = NodePath.join(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "cli.ts",
  );
  if (NodeFS.existsSync(siblingCli)) {
    return `${shellQuote(process.execPath)} ${shellQuote(siblingCli)} deps export-patch`;
  }
  throw new Error("ship-queue CLI binary not found for dependency patch export");
}

function resolveNodeBinary(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const cleanEnv = withoutAppImageRuntime(env);
  if (
    process.execPath &&
    !process.execPath.startsWith("/tmp/.mount_") &&
    /(?:^|[/\\])node(?:\.exe)?$/i.test(process.execPath)
  ) {
    return process.execPath;
  }
  const ciNode = NodePath.join(
    NodeOS.homedir(),
    ".local",
    "share",
    "ship-queue-ci",
    "node",
    "bin",
    "node",
  );
  if (NodeFS.existsSync(ciNode)) return ciNode;
  for (const dir of (cleanEnv.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, "node");
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // next
    }
  }
  return undefined;
}

function resolveCliEntry(queueRoot: string): string {
  const staged = readCurrentWorkerVersion(queueRoot)?.entryPath;
  if (staged && NodeFS.existsSync(staged)) return staged;
  const installed = NodePath.join(
    NodeOS.homedir(),
    ".local",
    "lib",
    "marscode-tools",
    "ship-queue",
    "dist",
    "bin.mjs",
  );
  if (NodeFS.existsSync(installed)) return installed;
  const fallback = NodeURL.fileURLToPath(new URL("./cli.ts", import.meta.url));
  if (fallback.startsWith("/tmp/.mount_")) {
    throw new Error("cannot locate ship-queue worker entrypoint outside AppImage mount");
  }
  return fallback;
}

export function defaultLaunchAutoDepsWorker(queueRoot: string, jobId: string): void {
  const nodePath = resolveNodeBinary(process.env);
  launchDetachedWorker({
    root: queueRoot,
    cliPath: resolveCliEntry(queueRoot),
    env: process.env,
    isAlive: isProcessAlive,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone ship-queue runtime has no Effect runtime.
    platform: NodeOS.platform(),
    ...(nodePath ? { nodePath } : {}),
    jobId,
  });
}

export function cleanGitProcessEnv(): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(withoutAppImageRuntime(process.env))) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export async function runSinglePassRenovate(input: {
  readonly queueRoot: string;
  readonly repoKey: string;
  readonly repoSlug: string;
  readonly baseBranch: string;
  readonly paths: ReadonlyArray<string>;
  readonly pinsText?: string | undefined;
  readonly renovateBin?: string | undefined;
  readonly shipQueueBin?: string | undefined;
  readonly run: ProcessRunner;
}): Promise<SinglePassRenovateResult> {
  const renovateBin = input.renovateBin ?? defaultRenovateBin();
  if (!NodeFS.existsSync(renovateBin)) {
    throw new Error(`Renovate is not installed (${renovateBin})`);
  }
  const pins =
    input.pinsText !== undefined
      ? validatePinsSpec(JSON.parse(input.pinsText), "infra/ci-host/sq_pins.json")
      : undefined;
  const customManagers = pins ? buildRenovateCustomManagers(pins) : [];
  const enabledManagers = detectActiveManagers(input.paths, customManagers.length > 0).filter(
    (manager) => manager !== "github-actions",
  );
  if (enabledManagers.length === 0) return { kind: "clean" };

  const exportCmd = resolveExporterCommand(input.shipQueueBin);
  const cacheDir = ensureRenovateCacheDir(input.queueRoot, renovateBin, input.repoKey);
  const work = NodeFS.mkdtempSync(NodePath.join(resolveSafeTmpDir(), "sq-renovate-auto-"));
  const bundleDir = NodePath.join(work, "bundle");
  NodeFS.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
  try {
    const token = await input.run({
      command: "gh",
      args: ["auth", "token"],
      cwd: work,
      timeoutMs: 30_000,
    });
    if (token.exitCode !== 0 || !token.stdout.trim()) {
      throw new Error("gh auth token unavailable; cannot run Renovate");
    }
    const template =
      '{ "errors": {{#if artifactErrors}}{{{toJSON artifactErrors}}}{{else}}[]{{/if}}, ' +
      '"updates": {{{toJSON upgrades}}}, "output": ' +
      JSON.stringify(bundleDir) +
      " }";
    const config = {
      platform: "github",
      dryRun: "full",
      repositories: [input.repoSlug],
      baseBranchPatterns: [input.baseBranch],
      onboarding: false,
      requireConfig: "ignored",
      automerge: false,
      dependencyDashboard: false,
      binarySource: "global",
      executionTimeout: 25,
      minimumReleaseAge: MINIMUM_RELEASE_AGE,
      minimumReleaseAgeBehaviour: "timestamp-required",
      internalChecksFilter: "strict",
      osvVulnerabilityAlerts: true,
      vulnerabilityAlerts: { enabled: true, minimumReleaseAge: MINIMUM_RELEASE_AGE },
      groupName: "approved dependency update",
      separateMajorMinor: false,
      baseDir: NodePath.join(work, "base"),
      ...(cacheDir ? { cacheDir } : {}),
      enabledManagers,
      customManagers,
      packageRules: [
        ...renovateEcosystemPackageRules(),
        { matchUpdateTypes: ["major"], enabled: false },
        { matchCurrentVersion: "/^v?0\\./", matchUpdateTypes: ["minor"], enabled: false },
        { matchFileNames: ["**/pnpm-workspace.yaml"], enabled: false },
        ...(pins ? buildPinPackageRules(pins) : []),
      ],
      allowedCommands: [`^${escapeRegExp(exportCmd)}$`],
      postUpgradeTasks: {
        commands: [exportCmd],
        executionMode: "branch",
        dataFileTemplate: template,
      },
    };
    const globalConfig = NodePath.join(work, "global.json");
    NodeFS.writeFileSync(globalConfig, "{}\n");
    const env = buildSafeRenovateEnv({
      LOG_LEVEL: "info",
      LOG_FORMAT: "json",
      RENOVATE_TOKEN: token.stdout.trim(),
      RENOVATE_CONFIG: JSON.stringify(config),
      RENOVATE_CONFIG_FILE: globalConfig,
      RENOVATE_ALLOW_CUSTOM_CRATE_REGISTRIES: "true",
    });
    const res = await input.run({
      command: renovateBin,
      args: [],
      cwd: work,
      env,
      replaceEnv: true,
      timeoutMs: RENOVATE_TIMEOUT_MS,
    });
    if (res.exitCode !== 0) {
      throw new Error(res.stderr.trim() || res.stdout.trim() || `Renovate exited ${res.exitCode}`);
    }
    const completePath = NodePath.join(bundleDir, "complete.json");
    const patchPath = NodePath.join(bundleDir, "changes.patch");
    if (!NodeFS.existsSync(completePath) || !NodeFS.existsSync(patchPath)) {
      const errFile = NodePath.join(bundleDir, "error.txt");
      if (NodeFS.existsSync(errFile)) {
        const msg = NodeFS.readFileSync(errFile, "utf8").trim();
        if (msg.includes("younger than") || msg.includes("undated dependency update")) {
          return { kind: "clean" };
        }
        throw new Error(msg || "Renovate patch export failed");
      }
      return { kind: "clean" };
    }
    const receipt = JSON.parse(NodeFS.readFileSync(completePath, "utf8")) as ExportPatchReceipt;
    const patchBytes = NodeFS.readFileSync(patchPath);
    return { kind: "patch", receipt, patchBytes };
  } finally {
    NodeFS.rmSync(work, { recursive: true, force: true });
  }
}
