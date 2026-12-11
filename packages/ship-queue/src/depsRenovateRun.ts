// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeCrypto from "node:crypto";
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
import type { ExportPatchReceipt } from "./depsExportPatch.ts";
import { defaultRenovateBin, MINIMUM_RELEASE_AGE } from "./depsRenovate.ts";
import type { DepReportRecord, DepUpdateItem } from "./depsTypes.ts";
import type { ProcessRunner } from "./types.ts";

const RENOVATE_PREPARE_TIMEOUT_MS = 30 * 60_000;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function isExecutableFile(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveExporterCommand(
  shipQueueBin?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = shipQueueBin?.trim();
  if (explicit && isExecutableFile(explicit)) {
    return `${shellQuote(explicit)} deps export-patch`;
  }
  const localBin = NodePath.join(NodeOS.homedir(), ".local", "bin", "ship-queue");
  if (isExecutableFile(localBin)) {
    return `${shellQuote(localBin)} deps export-patch`;
  }
  for (const dir of (env.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, "ship-queue");
    if (isExecutableFile(candidate)) {
      return `${shellQuote(candidate)} deps export-patch`;
    }
  }
  const siblingCli = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "cli.ts",
  );
  if (NodeFS.existsSync(siblingCli)) {
    return `${shellQuote(process.execPath)} ${shellQuote(siblingCli)} deps export-patch`;
  }
  throw new Error(
    "ship-queue CLI binary not found for dependency patch export; install ship-queue on PATH or ~/.local/bin/ship-queue",
  );
}

function exactAllowedVersion(u: DepUpdateItem): string {
  const ver =
    u.manager === "dockerfile" || u.manager === "docker-compose"
      ? u.newValue
      : (u.newVersion ?? u.newValue);
  return `/^${escapeRegExp(ver)}$/`;
}

export function buildApprovedTargetRules(
  updates: ReadonlyArray<DepUpdateItem>,
): ReadonlyArray<Record<string, unknown>> {
  const rules: Array<Record<string, unknown>> = [
    ...renovateEcosystemPackageRules(),
    { matchPackageNames: ["*"], enabled: false },
  ];
  for (const u of updates) {
    const where = { matchDepNames: [u.depName], matchFileNames: [u.packageFile] };
    const securityAge = u.isVulnerabilityAlert ? { minimumReleaseAge: null } : {};
    if (u.updateType === "digest" || u.updateType === "pinDigest") {
      rules.push({ ...where, enabled: true, ...securityAge });
      rules.push({ ...where, matchUpdateTypes: ["major", "minor", "patch"], enabled: false });
    } else {
      rules.push({
        ...where,
        enabled: true,
        allowedVersions: exactAllowedVersion(u),
        ...securityAge,
      });
    }
  }
  return rules;
}

function summarizeNoBundleLog(logFile: string): string | null {
  if (!NodeFS.existsSync(logFile)) return null;
  let text: string;
  try {
    text = NodeFS.readFileSync(logFile, "utf8");
  } catch {
    return null;
  }
  const hints: string[] = [];
  let sawPendingCheck = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const rec = parsed as Record<string, unknown>;
    const msg = typeof rec.msg === "string" ? rec.msg.trim() : "";
    if (typeof rec.level === "number" && rec.level >= 50 && msg) {
      hints.push(msg);
      continue;
    }
    if (msg === "lock file error") {
      const stderr = typeof rec.stderr === "string" ? rec.stderr.trim().split("\n")[0] : "";
      hints.push(stderr ? `lock file error: ${stderr}` : "lock file error");
      continue;
    }
    if (msg === "packageFiles with updates" && rec.config && typeof rec.config === "object") {
      for (const files of Object.values(rec.config as Record<string, unknown>)) {
        if (!Array.isArray(files)) continue;
        for (const pkg of files) {
          const deps = (pkg as { readonly deps?: unknown })?.deps;
          if (!Array.isArray(deps)) continue;
          for (const dep of deps) {
            const updates = (dep as { readonly updates?: unknown })?.updates;
            if (!Array.isArray(updates)) continue;
            for (const u of updates) {
              const pc = (u as { readonly pendingChecks?: unknown })?.pendingChecks;
              if (pc === true || (Array.isArray(pc) && pc.length > 0)) {
                sawPendingCheck = true;
              }
            }
          }
        }
      }
    }
  }
  if (hints.length > 0) return [...new Set(hints)].slice(0, 3).join("; ").slice(0, 400);
  if (sawPendingCheck) return "updates are still waiting on minimumReleaseAge checks";
  return null;
}

export async function runRenovatePrepare(input: {
  readonly queueRoot: string;
  readonly primary: string;
  readonly repoSlug: string;
  readonly baseBranch: string;
  readonly report: DepReportRecord;
  readonly bundleDir: string;
  readonly renovateBin?: string | undefined;
  readonly shipQueueBin?: string | undefined;
  readonly run: ProcessRunner;
}): Promise<ExportPatchReceipt> {
  const renovateBin = input.renovateBin ?? defaultRenovateBin();
  if (!NodeFS.existsSync(renovateBin)) {
    throw new Error(
      `Renovate is not installed (${renovateBin}); run infra/ci-host/deps-install.sh`,
    );
  }
  const exportCmd = resolveExporterCommand(input.shipQueueBin);
  NodeFS.mkdirSync(input.bundleDir, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(input.bundleDir, "approved.json"),
    `${JSON.stringify(input.report, null, 2)}\n`,
    { mode: 0o600 },
  );
  const paths = Object.keys(input.report.files ?? {});
  const hasPins = paths.includes("infra/ci-host/sq_pins.json");
  const enabledManagers = detectActiveManagers(paths, hasPins);
  const cacheDir = ensureRenovateCacheDir(input.queueRoot, renovateBin, input.repoSlug);
  const work = NodeFS.mkdtempSync(NodePath.join(resolveSafeTmpDir(), "sq-renovate-prep-"));
  try {
    const template =
      '{ "errors": {{#if artifactErrors}}{{{toJSON artifactErrors}}}{{else}}[]{{/if}}, ' +
      '"updates": {{{toJSON upgrades}}}, "output": ' +
      JSON.stringify(input.bundleDir) +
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
      groupName: "approved dependency update",
      separateMajorMinor: false,
      baseDir: NodePath.join(work, "base"),
      ...(cacheDir ? { cacheDir } : {}),
      enabledManagers,
      packageRules: buildApprovedTargetRules(input.report.updates),
      allowedCommands: [`^${escapeRegExp(exportCmd)}$`],
      postUpgradeTasks: {
        commands: [exportCmd],
        executionMode: "branch",
        dataFileTemplate: template,
      },
    };
    const globalConfig = NodePath.join(work, "global.json");
    NodeFS.writeFileSync(globalConfig, "{}\n");
    const logFile = NodePath.join(work, "renovate.jsonl");
    const token = await input.run({
      command: "gh",
      args: ["auth", "token"],
      cwd: work,
      timeoutMs: 30_000,
    });
    if (token.exitCode !== 0 || !token.stdout.trim()) {
      throw new Error("gh auth token unavailable; cannot run Renovate preparation");
    }
    const env = buildSafeRenovateEnv({
      LOG_LEVEL: "debug",
      LOG_FORMAT: "json",
      RENOVATE_CONFIG: JSON.stringify(config),
      RENOVATE_CONFIG_FILE: globalConfig,
      RENOVATE_TOKEN: token.stdout.trim(),
      GITHUB_COM_TOKEN: token.stdout.trim(),
    });
    const res = await input.run({
      command: "bash",
      args: ["-c", 'exec "$0" > "$1" 2>&1', renovateBin, logFile],
      cwd: input.primary,
      env,
      replaceEnv: true,
      timeoutMs: RENOVATE_PREPARE_TIMEOUT_MS,
    });
    const completePath = NodePath.join(input.bundleDir, "complete.json");
    const errorPath = NodePath.join(input.bundleDir, "error.txt");
    if (!NodeFS.existsSync(completePath)) {
      let detail: string;
      if (NodeFS.existsSync(errorPath)) {
        detail = NodeFS.readFileSync(errorPath, "utf8").trim().slice(0, 1000);
      } else {
        const hint = summarizeNoBundleLog(logFile);
        detail =
          `Renovate exited ${res.exitCode} without producing an update bundle${hint ? ` (${hint})` : ""}`.slice(
            0,
            1000,
          );
      }
      throw new Error(detail);
    }
    const receipt = JSON.parse(NodeFS.readFileSync(completePath, "utf8")) as ExportPatchReceipt;
    const patchBytes = NodeFS.readFileSync(NodePath.join(input.bundleDir, "changes.patch"));
    const actualHash = NodeCrypto.createHash("sha256").update(patchBytes).digest("hex");
    if (actualHash !== receipt.patch) {
      throw new Error("exported patch hash differs from receipt");
    }
    return receipt;
  } finally {
    NodeFS.rmSync(work, { recursive: true, force: true });
  }
}
