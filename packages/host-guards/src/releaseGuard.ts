// oxlint-disable effecttsgo/node-builtin-import -- EAS release guard gating OTA and store writes behind default-branch fleet-shape.json drills.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { hasVerifiedDrillAncestor, resolveDefaultBaseRef } from "./drillTrust.ts";
import { safeRealpath, type HostGuardsConfig } from "./hostConfig.ts";
import { defaultProcFs, type ProcFsReader } from "./procFs.ts";
import { ALLOW_VERDICT, type GuardVerdict } from "./pushGuard.ts";
import { inspectRepo, runHardenedGit, type RepoInfo } from "./repoScope.ts";

export type ReleaseDrillKind = "store" | "ota";

const EAS_READS: ReadonlyArray<string> = [
  "help",
  "--help",
  "-h",
  "--version",
  "-v",
  "version",
  "whoami",
  "config",
  "diagnostics",
  "build:list",
  "build:view",
  "build:version:get",
  "project:info",
  "update:list",
  "update:view",
  "env:list",
  "env:get",
  "channel:list",
  "channel:view",
  "branch:list",
  "branch:view",
  "device:list",
  "device:view",
  "webhook:list",
  "webhook:view",
  "metadata:pull",
  "fingerprint:",
  "account:view",
];

const EAS_VALUE_FLAGS = new Set([
  "-p",
  "--profile",
  "--platform",
  "-b",
  "--branch",
  "--channel",
  "-m",
  "--message",
  "--cwd",
  "--runtime-version",
  "--limit",
  "--offset",
  "--status",
  "--distribution",
  "--build-profile",
  "-e",
  "--environment",
]);

const EAS_OTA_WRITES: ReadonlyArray<string> = ["update", "update:", "env:exec"];
const EAS_APP_CONFIG_FILES: ReadonlyArray<string> = [
  "app.json",
  "app.config.ts",
  "app.config.js",
  "app.config.cjs",
  "app.config.mjs",
];
const EAS_PROJECT_CONFIG_COMMANDS: ReadonlySet<string> = new Set([
  "init",
  "project:init",
  "build",
  "submit",
  "update",
]);
const EAS_JSON_REQUIRED_COMMANDS: ReadonlySet<string> = new Set(["build"]);

function parseEasInvocation(args: ReadonlyArray<string>): {
  readonly subcommand: string | null;
  readonly cwdFlag: string;
} {
  let subcommand: string | null = null;
  let cwdFlag = "";
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      if (subcommand === null) subcommand = args[i + 1] ?? null;
      break;
    }
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const flag = eq === -1 ? a : a.slice(0, eq);
      if (flag === "--cwd") {
        if (eq !== -1) {
          cwdFlag = a.slice(eq + 1).trim();
        } else if (i + 1 < args.length) {
          cwdFlag = args[i + 1]!.trim();
          i += 1;
        }
        continue;
      }
      if (eq === -1 && EAS_VALUE_FLAGS.has(flag)) {
        i += 1;
      }
      continue;
    }
    if (subcommand === null) subcommand = a;
  }
  if (
    subcommand === null &&
    args.length > 0 &&
    (args[0] === "--version" || args[0] === "-v" || args[0] === "--help" || args[0] === "-h")
  ) {
    subcommand = args[0];
  }
  return { subcommand, cwdFlag };
}

function walkProjectDirs(
  startDir: string,
  stopDir: string | undefined,
  predicate: (dir: string) => boolean,
): boolean {
  const homeDir = safeRealpath(NodeOS.homedir());
  const resolvedStop = stopDir ? safeRealpath(stopDir) : "";
  let cur = safeRealpath(startDir);
  for (let depth = 0; depth < 16; depth += 1) {
    if (!cur || cur === NodePath.parse(cur).root || (homeDir && cur === homeDir)) return false;
    if (predicate(cur)) return true;
    if (!resolvedStop || cur === resolvedStop) return false;
    const parent = NodePath.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

function hasAnyProjectFile(
  startDir: string,
  names: ReadonlyArray<string>,
  stopDir: string | undefined,
): boolean {
  return walkProjectDirs(startDir, stopDir, (dir) =>
    names.some((name) => NodeFS.existsSync(NodePath.join(dir, name))),
  );
}

function hasExpoAppConfig(startDir: string, stopDir: string | undefined): boolean {
  return walkProjectDirs(startDir, stopDir, (dir) => {
    if (EAS_APP_CONFIG_FILES.some((name) => NodeFS.existsSync(NodePath.join(dir, name)))) {
      return true;
    }
    const pkgPath = NodePath.join(dir, "package.json");
    if (!NodeFS.existsSync(pkgPath)) return false;
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as {
        readonly expo?: unknown;
      };
      return typeof parsed.expo === "object" && parsed.expo !== null && !Array.isArray(parsed.expo);
    } catch {
      return false;
    }
  });
}

function checkEasLocalPreflight(
  command: string | null,
  cwdFlag: string,
  cwd: string,
  repoTop: string | undefined,
): string | null {
  if (!command) return null;
  const easCwd = cwdFlag ? NodePath.resolve(cwd, cwdFlag) : cwd;
  try {
    if (!NodeFS.statSync(easCwd).isDirectory()) {
      return `working directory ${easCwd} is not a directory`;
    }
  } catch {
    return `working directory ${easCwd} does not exist`;
  }
  const needsProjectConfig =
    EAS_PROJECT_CONFIG_COMMANDS.has(command) ||
    (command.startsWith("update:") && command !== "update:configure");
  if (!needsProjectConfig) return null;

  const missing: string[] = [];
  if (!hasAnyProjectFile(easCwd, ["package.json"], repoTop)) {
    missing.push("package.json");
  }
  if (!hasExpoAppConfig(easCwd, repoTop)) {
    missing.push("app.json, app.config.*, or package.json expo config");
  }
  if (
    EAS_JSON_REQUIRED_COMMANDS.has(command) &&
    !hasAnyProjectFile(easCwd, ["eas.json"], repoTop)
  ) {
    missing.push("eas.json");
  }
  if (missing.length === 0) return null;
  return `missing ${missing.join(", ")} in ${easCwd}`;
}

function matchesCommandSet(cmd: string | null, patterns: ReadonlyArray<string>): boolean {
  if (cmd === null) return true;
  return patterns.some((p) => (p.endsWith(":") ? cmd.startsWith(p) : cmd === p));
}

function isEasRead(cmd: string | null): boolean {
  return matchesCommandSet(cmd, EAS_READS);
}

function isEasOtaWrite(cmd: string | null): boolean {
  if (cmd === null) return false;
  return matchesCommandSet(cmd, EAS_OTA_WRITES);
}

function readJsonAtRef(
  repo: RepoInfo,
  ref: string,
  relPath: string,
  config: HostGuardsConfig,
): Record<string, unknown> {
  const raw = runHardenedGit(repo.top, ["show", "--end-of-options", `${ref}:${relPath}`], config);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function getRecord(obj: unknown, ...keys: ReadonlyArray<string>): Record<string, unknown> {
  let cur: unknown = obj;
  for (const k of keys) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return {};
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur && typeof cur === "object" && !Array.isArray(cur)
    ? (cur as Record<string, unknown>)
    : {};
}

function loadDeclaredReleaseDrills(
  repo: RepoInfo,
  config: HostGuardsConfig,
): { readonly store: ReadonlySet<string>; readonly ota: ReadonlySet<string> } {
  const store = new Set<string>();
  const ota = new Set<string>();
  const ref = resolveDefaultBaseRef(repo, config);
  if (!ref) return { store, ota };

  const playbook = readJsonAtRef(repo, ref, "playbook.json", config);
  const fleetBlock = getRecord(playbook, "contracts", "fleet");
  const shapeFile =
    typeof fleetBlock.file === "string" && fleetBlock.file.trim()
      ? fleetBlock.file.trim()
      : "fleet-shape.json";

  const shape = readJsonAtRef(repo, ref, shapeFile, config);
  const apps = getRecord(shape, "apps");
  for (const appVal of Object.values(apps)) {
    const release = getRecord(appVal, "mobile", "release");
    if (typeof release.store === "string" && release.store.trim()) {
      store.add(NodePath.posix.normalize(release.store.trim()));
    }
    if (Array.isArray(release.ota)) {
      for (const item of release.ota) {
        if (typeof item === "string" && item.trim()) {
          ota.add(NodePath.posix.normalize(item.trim()));
        }
      }
    }
  }
  return { store, ota };
}

export function decideReleaseGuard(
  args: ReadonlyArray<string>,
  cwd: string,
  config: HostGuardsConfig,
  procFs: ProcFsReader = defaultProcFs,
): GuardVerdict {
  const { subcommand: command, cwdFlag } = parseEasInvocation(args);
  if (isEasRead(command)) return ALLOW_VERDICT;

  const kind: ReleaseDrillKind = isEasOtaWrite(command) ? "ota" : "store";
  const repo = inspectRepo(cwd, config);
  const found = repo && repo.inScope ? loadDeclaredReleaseDrills(repo, config) : null;

  if (
    repo &&
    found &&
    hasVerifiedDrillAncestor({
      repo,
      allowedPaths: Array.from(found[kind]),
      requireCleanMerged: true,
      config,
      procFs,
    })
  ) {
    return ALLOW_VERDICT;
  }

  const preflightProblem = checkEasLocalPreflight(command, cwdFlag, cwd, repo?.top);
  if (preflightProblem !== null) {
    return {
      verdict: "deny",
      noOwnerModal: true,
      ...(repo && repo.slug !== "?" ? { repo: repo.slug } : {}),
      reason:
        `host release preflight: refusing \`eas ${command}\` (${preflightProblem}).\n` +
        "  Create the required local Expo/EAS project config before requesting owner approval.",
    };
  }

  let declaredDetail = "This directory is in no repository that declares a release drill.";
  if (repo && repo.inScope && found) {
    if (found.store.size === 0 && found.ota.size === 0) {
      declaredDetail =
        `${repo.slug} declares no release drill on its default branch: name them in its fleet shape ` +
        "(apps.<app>.mobile.release: store, ota) and merge that first.";
    } else {
      declaredDetail =
        `${repo.slug} declares (run from a clean checkout of its default branch):\n` +
        `  store: ${Array.from(found.store).toSorted().join(" ") || "(none declared)"}\n` +
        `  ota: ${Array.from(found.ota).toSorted().join(" ") || "(none declared)"}`;
    }
  }

  return {
    verdict: "deny",
    ...(repo && repo.slug !== "?" ? { repo: repo.slug } : {}),
    reason:
      `host release guard: refusing \`eas ${command}\` outside a declared ${kind} release drill: ` +
      "OTA updates run only under a repo's OTA drill; builds, submissions and every other write only under its store drill.\n" +
      declaredDetail,
  };
}
