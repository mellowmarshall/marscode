// oxlint-disable effecttsgo/node-builtin-import -- Generic config and fleet-shape.json driven guard for fly/flyctl and doppler writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { loadFleetProtectedApps } from "./cloudCliFleet.ts";
import { hasVerifiedDrillAncestor, resolveDefaultBaseRef } from "./drillTrust.ts";
import { safeRealpath, type HostGuardsConfig } from "./hostConfig.ts";
import { defaultProcFs, type ProcFsReader } from "./procFs.ts";
import { ALLOW_VERDICT, type GuardVerdict } from "./pushGuard.ts";
import { inspectRepo, runHardenedGit, type RepoInfo } from "./repoScope.ts";

const FLY_BINARIES = new Set(["fly", "flyctl"]);
const FLY_SECRET_MUTATIONS = new Set(["set", "unset", "import", "deploy", "sync"]);
const FLY_WRITE_SUBS = new Set([
  "apps",
  "certs",
  "config",
  "deploy",
  "destroy",
  "ips",
  "m",
  "machine",
  "machines",
  "scale",
  "vol",
  "volumes",
]);
const FLY_SUB_WRITE_VERBS = new Set([
  "start",
  "stop",
  "destroy",
  "delete",
  "del",
  "release",
  "extend",
  "allocate-v4",
  "allocate-v6",
  "move",
  "resume",
  "update",
  "restart",
  "count",
  "memory",
  "vm",
  "set",
  "unset",
  "import",
  "deploy",
  "sync",
  "save",
  "run",
  "create",
  "remove",
  "rm",
  "clone",
  "kill",
  "suspend",
  "cordon",
  "uncordon",
  "exec",
]);
const FLY_READONLY_SUBS: Readonly<Record<string, ReadonlySet<string>>> = {
  apps: new Set(["list", "ls"]),
  certs: new Set(["list", "ls", "show", "check"]),
  config: new Set(["display", "show", "validate"]),
  ips: new Set(["list", "ls"]),
  m: new Set(["list", "ls", "status"]),
  machine: new Set(["list", "ls", "status"]),
  machines: new Set(["list", "ls", "status"]),
  scale: new Set(["show"]),
  secrets: new Set(["list", "ls"]),
  vol: new Set(["list", "ls", "show"]),
  volumes: new Set(["list", "ls", "show"]),
};
const DOPPLER_WRITE_SUBS = new Set(["set", "delete", "upload"]);
const DOPPLER_BOOL_FLAGS = new Set([
  "-h",
  "--help",
  "-j",
  "--json",
  "--plain",
  "--raw",
  "-s",
  "--silent",
  "--debug",
  "--verbose",
  "--no-file",
  "--no-fallback",
  "--no-read-env",
  "--no-check-version",
]);
const FLY_BOOL_FLAGS = new Set([
  "-h",
  "--help",
  "-j",
  "--json",
  "-q",
  "--quiet",
  "-y",
  "--yes",
  "-v",
  "--verbose",
  "--debug",
  "--all",
  "--select",
  "--no-color",
]);
const FLY_VALUE_FLAGS = new Set([
  "-a",
  "--app",
  "-c",
  "--config",
  "-t",
  "--access-token",
  "-o",
  "--org",
  "-e",
  "--env",
  "-i",
  "--image",
  "--dockerfile",
  "--strategy",
  "--region",
  "--primary-region",
]);

function readFlyTomlAppName(filePath: string): {
  readonly app: string | null;
  readonly unsafe: boolean;
} {
  try {
    const lstat = NodeFS.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      const target = safeRealpath(filePath);
      if (target.startsWith("/proc/") || target.startsWith("/dev/")) {
        return { app: null, unsafe: true };
      }
    }
    const text = NodeFS.readFileSync(filePath, "utf8");
    const match = /^\s*app\s*=\s*["']([^"']+)["']/m.exec(text);
    return { app: match?.[1]?.trim().toLowerCase() ?? null, unsafe: false };
  } catch {
    return { app: null, unsafe: false };
  }
}

function repoDeclaresShipDeploy(repo: RepoInfo | null, config: HostGuardsConfig): boolean {
  if (!repo || !repo.inScope) return false;
  const ref = resolveDefaultBaseRef(repo, config);
  if (!ref) return false;
  const conf = runHardenedGit(
    repo.top,
    ["show", "--end-of-options", `${ref}:.tree-guard.conf`],
    config,
  );
  if (!conf) return false;
  return /^\s*ship_deploy(?:_test|_prod)?\s*=\s*\S/m.test(conf);
}

function hasSanctionedCloudDrillAncestor(
  repo: RepoInfo | null,
  allowedDrills: ReadonlySet<string>,
  config: HostGuardsConfig,
  procFs: ProcFsReader,
): boolean {
  if (!repo || !repo.inScope || allowedDrills.size === 0) return false;
  return hasVerifiedDrillAncestor({
    repo,
    allowedPaths: Array.from(allowedDrills),
    requireCleanMerged: true,
    config,
    procFs,
  });
}

function parseFlyArgs(args: ReadonlyArray<string>): {
  readonly subcommands: ReadonlyArray<string>;
  readonly appFlag: string;
  readonly configFlag: string;
  readonly unknownFlagBeforeSub0: boolean;
  readonly unknownFlagBeforeSub1: boolean;
} {
  const subcommands: string[] = [];
  let appFlag = "";
  let configFlag = "";
  let unknownFlagBeforeSub0 = false;
  let unknownFlagBeforeSub1 = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      for (const rest of args.slice(i + 1)) {
        subcommands.push(rest.toLowerCase());
      }
      break;
    }
    const eq = a.indexOf("=");
    const flag = eq === -1 ? a : a.slice(0, eq);
    const val = eq === -1 ? (args[i + 1] ?? "") : a.slice(eq + 1);
    if (flag === "-a" || flag === "--app") {
      appFlag = val.trim().toLowerCase();
      if (eq === -1) i += 1;
      continue;
    }
    if (flag === "-c" || flag === "--config") {
      configFlag = val.trim();
      if (eq === -1) i += 1;
      continue;
    }
    if (FLY_VALUE_FLAGS.has(flag)) {
      if (eq === -1) i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      if (eq === -1 && !FLY_BOOL_FLAGS.has(flag)) {
        if (subcommands.length === 0) unknownFlagBeforeSub0 = true;
        if (subcommands.length < 2) unknownFlagBeforeSub1 = true;
      }
      continue;
    }
    subcommands.push(a.toLowerCase());
  }
  return { subcommands, appFlag, configFlag, unknownFlagBeforeSub0, unknownFlagBeforeSub1 };
}

function decideFlyCommand(
  args: ReadonlyArray<string>,
  cwd: string,
  config: HostGuardsConfig,
  procFs: ProcFsReader,
): GuardVerdict {
  const { subcommands, appFlag, configFlag, unknownFlagBeforeSub0, unknownFlagBeforeSub1 } =
    parseFlyArgs(args);
  const sub0 = subcommands[0] ?? "";
  const sub1 = subcommands[1] ?? "";
  const isSecretsWrite =
    sub0 === "secrets" &&
    (FLY_SECRET_MUTATIONS.has(sub1) ||
      (unknownFlagBeforeSub1 && subcommands.slice(1).some((s) => FLY_SECRET_MUTATIONS.has(s))));
  const isDeploy = sub0 === "deploy";
  const hasTrailingWriteVerb =
    sub1 !== "status" && subcommands.slice(2).some((s) => FLY_SUB_WRITE_VERBS.has(s));
  const isReadOnlySub =
    !unknownFlagBeforeSub1 && !hasTrailingWriteVerb && Boolean(FLY_READONLY_SUBS[sub0]?.has(sub1));
  const hasSmuggledWrite =
    unknownFlagBeforeSub0 &&
    subcommands.some((s) => s === "deploy" || s === "secrets" || FLY_WRITE_SUBS.has(s));
  const isWrite =
    isDeploy || isSecretsWrite || (FLY_WRITE_SUBS.has(sub0) && !isReadOnlySub) || hasSmuggledWrite;
  if (!isWrite) return ALLOW_VERDICT;
  if (isDeploy && !config.cloudCliPolicy.blockDirectFlyDeploy) return ALLOW_VERDICT;
  if (isSecretsWrite && !config.cloudCliPolicy.blockDirectFlySecrets) return ALLOW_VERDICT;

  const repo = inspectRepo(cwd, config);
  const { apps } = loadFleetProtectedApps(repo, config);
  if (apps.length === 0) return ALLOW_VERDICT;

  const positionalApps =
    sub0 === "apps"
      ? subcommands.slice(2)
      : sub0 === "destroy"
        ? subcommands.slice(1)
        : unknownFlagBeforeSub0
          ? subcommands
          : [];
  const candidateApps = new Set<string>(positionalApps);
  if (appFlag) candidateApps.add(appFlag);

  const candidateConfig = configFlag
    ? NodePath.resolve(cwd, configFlag)
    : NodePath.join(cwd, "fly.toml");

  if (configFlag || NodeFS.existsSync(candidateConfig)) {
    const parsedToml = readFlyTomlAppName(candidateConfig);
    if (parsedToml.unsafe) {
      return {
        verdict: "deny",
        reason: `host cloud guard: refusing \`fly ${sub0}\` with unsafe config symlink ${candidateConfig}.`,
      };
    }
    if (candidateApps.size === 0 && parsedToml.app) candidateApps.add(parsedToml.app);
  }

  const relConfig =
    repo && configFlag
      ? NodePath.posix.normalize(
          NodePath.relative(safeRealpath(repo.top), safeRealpath(candidateConfig)).replace(
            /\\/g,
            "/",
          ),
        )
      : "";

  const matched =
    apps.find((app) => candidateApps.has(app.name)) ??
    (relConfig.length > 0 ? apps.find((app) => app.configPaths.has(relConfig)) : undefined);
  if (!matched) return ALLOW_VERDICT;

  const isMachineRecoveryStart =
    !unknownFlagBeforeSub1 &&
    (sub0 === "m" || sub0 === "machine" || sub0 === "machines") &&
    sub1 === "start";
  const allowedDrills = isSecretsWrite
    ? matched.secretDrills
    : isMachineRecoveryStart
      ? new Set([...matched.deployDrills, ...matched.secretDrills])
      : matched.deployDrills;
  if (hasSanctionedCloudDrillAncestor(repo, allowedDrills, config, procFs)) {
    return ALLOW_VERDICT;
  }

  if (configFlag && !NodeFS.existsSync(candidateConfig)) {
    return {
      verdict: "deny",
      noOwnerModal: true,
      ...(repo && repo.slug !== "?" ? { repo: repo.slug } : {}),
      target: matched.name,
      reason:
        `host cloud preflight: refusing \`fly ${sub0}${sub1 ? ` ${sub1}` : ""}\` because config file ${candidateConfig} does not exist.\n` +
        "  Fix the --config path before requesting owner approval.",
    };
  }

  const inShipQueueDeploy = process.env.SHIP_QUEUE_JOB === "deploy";
  let drillHint: string;
  if (isDeploy && inShipQueueDeploy) {
    drillHint = `Running inside SHIP_QUEUE_JOB=deploy without a matching broker deploy grant for \`${matched.name}\` (verify environment target scope and broker grant anchoring).`;
  } else if (isDeploy && repoDeclaresShipDeploy(repo, config)) {
    drillHint =
      "This repo deploys through ship-queue (`ship_deploy*` declared in .tree-guard.conf). Land changes via `ship-queue submit` to trigger the post-merge deploy prompt instead of running `fly deploy` directly.";
  } else if (allowedDrills.size > 0) {
    drillHint = `Use the sanctioned drill: ${Array.from(allowedDrills).toSorted().join(", ")}`;
  } else {
    drillHint =
      "Declare a sanctioned drill in host-guards.json or fleet-shape.json, or request an owner override.";
  }
  return {
    verdict: "deny",
    ...(repo && repo.slug !== "?" ? { repo: repo.slug } : {}),
    target: matched.name,
    reason:
      `host cloud guard: refusing direct \`fly ${sub0}${sub1 ? ` ${sub1}` : ""}\` against protected app \`${matched.name}\`.\n` +
      `  ${drillHint}`,
  };
}

function decideDopplerCommand(
  args: ReadonlyArray<string>,
  cwd: string,
  config: HostGuardsConfig,
  procFs: ProcFsReader,
): GuardVerdict {
  if (!config.cloudCliPolicy.blockDirectDopplerWrites) return ALLOW_VERDICT;
  const subcommands: string[] = [];
  let project = "";
  let unknownFlagBeforeSub0 = false;
  let unknownFlagBeforeSub1 = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      for (const rest of args.slice(i + 1)) {
        subcommands.push(rest.toLowerCase());
      }
      break;
    }
    const eq = a.indexOf("=");
    const flag = eq === -1 ? a : a.slice(0, eq);
    if (flag === "-p" || flag === "--project") {
      project = (eq === -1 ? (args[i + 1] ?? "") : a.slice(eq + 1)).trim().toLowerCase();
      if (eq === -1) i += 1;
      continue;
    }
    if (flag === "-c" || flag === "--config") {
      if (eq === -1) i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      if (eq === -1 && !DOPPLER_BOOL_FLAGS.has(flag)) {
        if (subcommands.length === 0) unknownFlagBeforeSub0 = true;
        if (subcommands.length < 2) unknownFlagBeforeSub1 = true;
      }
      continue;
    }
    subcommands.push(a.toLowerCase());
  }

  const secretsIdx =
    subcommands[0] === "secrets" ? 0 : unknownFlagBeforeSub0 ? subcommands.indexOf("secrets") : -1;
  const secretSub = secretsIdx >= 0 ? (subcommands[secretsIdx + 1] ?? "") : "";
  const smuggledSecretSub =
    secretsIdx >= 0 && unknownFlagBeforeSub1
      ? (subcommands.slice(secretsIdx + 1).find((s) => DOPPLER_WRITE_SUBS.has(s)) ?? "")
      : "";
  const matchedAction = DOPPLER_WRITE_SUBS.has(secretSub) ? secretSub : smuggledSecretSub;
  if (!matchedAction) return ALLOW_VERDICT;

  const repo = inspectRepo(cwd, config);
  const { apps, dopplerProjects } = loadFleetProtectedApps(repo, config);
  if (dopplerProjects.size > 0 && project && !dopplerProjects.has(project)) {
    return ALLOW_VERDICT;
  }
  if (dopplerProjects.size === 0 && (!repo || !repo.inScope)) {
    return ALLOW_VERDICT;
  }

  const allSecretDrills = new Set<string>();
  for (const app of apps) {
    for (const d of app.secretDrills) allSecretDrills.add(d);
  }
  if (hasSanctionedCloudDrillAncestor(repo, allSecretDrills, config, procFs)) {
    return ALLOW_VERDICT;
  }

  return {
    verdict: "deny",
    ...(repo && repo.slug !== "?" ? { repo: repo.slug } : {}),
    ...(project ? { target: project } : {}),
    reason:
      `host cloud guard: refusing direct \`doppler secrets ${matchedAction}\`${project ? ` on project \`${project}\`` : ""}.\n` +
      "  Direct secret mutations must run through a sanctioned secret drill or an owner-approved override.",
  };
}

export function cloudCliGuardName(program: string): "fly-deploy" | "cloud-cli" {
  return FLY_BINARIES.has(NodePath.basename(program).toLowerCase()) ? "fly-deploy" : "cloud-cli";
}

export function decideCloudCli(
  words: ReadonlyArray<string>,
  cwd: string,
  config: HostGuardsConfig,
  procFs: ProcFsReader = defaultProcFs,
): GuardVerdict {
  if (words.length === 0) return ALLOW_VERDICT;
  const base = NodePath.basename(words[0]!).toLowerCase();
  if (FLY_BINARIES.has(base)) {
    return decideFlyCommand(words.slice(1), cwd, config, procFs);
  }
  if (base === "doppler") {
    return decideDopplerCommand(words.slice(1), cwd, config, procFs);
  }
  return ALLOW_VERDICT;
}
