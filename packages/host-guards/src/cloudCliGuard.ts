// oxlint-disable effecttsgo/node-builtin-import -- Generic config and fleet-shape.json driven guard for fly/flyctl and doppler writes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { SHIP_DECLARATION_FILES } from "@t3tools/guard-protocol/protected-rules";
import { loadFleetProtectedApps } from "./cloudCliFleet.ts";
import { hasVerifiedDrillAncestor, resolveDefaultBaseRef } from "./drillTrust.ts";
import {
  FLY_BINARIES,
  FLY_READONLY_SUBS,
  FLY_SECRET_MUTATIONS,
  FLY_SUB_WRITE_VERBS,
  FLY_WRITE_SUBS,
  parseFlyArgs,
  readFlyTomlAppName,
} from "./flyCliArgs.ts";
import { safeRealpath, type HostGuardsConfig } from "./hostConfig.ts";
import { defaultProcFs, type ProcFsReader } from "./procFs.ts";
import { ALLOW_VERDICT, type GuardVerdict } from "./pushGuard.ts";
import { inspectRepo, runHardenedGit, type RepoInfo } from "./repoScope.ts";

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

function repoDeclaresShipDeploy(repo: RepoInfo | null, config: HostGuardsConfig): boolean {
  if (!repo || !repo.inScope) return false;
  const ref = resolveDefaultBaseRef(repo, config);
  if (!ref) return false;
  for (const file of SHIP_DECLARATION_FILES) {
    const conf = runHardenedGit(repo.top, ["show", "--end-of-options", `${ref}:${file}`], config);
    if (conf) return /^\s*ship_deploy(?:_test|_prod)?\s*=\s*\S/m.test(conf);
  }
  return false;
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

function decideFlyCommand(
  args: ReadonlyArray<string>,
  cwd: string,
  config: HostGuardsConfig,
  procFs: ProcFsReader,
  env: NodeJS.ProcessEnv,
): GuardVerdict {
  const {
    subcommands,
    rawPositionals,
    appFlag,
    configFlag,
    unknownFlagBeforeSub0,
    unknownFlagBeforeSub1,
  } = parseFlyArgs(args);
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
  const envApp = env.FLY_APP?.trim().toLowerCase() ?? "";
  if (appFlag) candidateApps.add(appFlag);
  else if (envApp) candidateApps.add(envApp);

  const deployDirPositionals = isDeploy
    ? rawPositionals.slice(1)
    : hasSmuggledWrite && subcommands.includes("deploy")
      ? rawPositionals
      : [];
  let candidateConfig = configFlag
    ? NodePath.resolve(cwd, configFlag)
    : deployDirPositionals.length === 1 && !unknownFlagBeforeSub1 && !unknownFlagBeforeSub0
      ? NodePath.join(NodePath.resolve(cwd, deployDirPositionals[0]!), "fly.toml")
      : NodePath.join(cwd, "fly.toml");
  if (configFlag) {
    try {
      if (NodeFS.statSync(candidateConfig).isDirectory()) {
        candidateConfig = NodePath.join(candidateConfig, "fly.toml");
      }
    } catch {
      // Nonexistent or unreadable explicit config handled below.
    }
  }

  const candidateConfigs: string[] = [];
  if (configFlag) {
    candidateConfigs.push(candidateConfig);
  } else if (
    deployDirPositionals.length > 1 ||
    (deployDirPositionals.length > 0 && (unknownFlagBeforeSub1 || unknownFlagBeforeSub0))
  ) {
    for (const pos of deployDirPositionals) {
      candidateConfigs.push(NodePath.join(NodePath.resolve(cwd, pos), "fly.toml"));
    }
    candidateConfigs.push(NodePath.join(cwd, "fly.toml"));
  } else {
    candidateConfigs.push(candidateConfig);
  }

  let explicitConfigUnreadable = false;
  const relConfigs = new Set<string>();
  const topReal = repo ? safeRealpath(repo.top) : "";
  for (const cfgPath of candidateConfigs) {
    const exists = NodeFS.existsSync(cfgPath);
    if (configFlag || exists) {
      const parsedToml = readFlyTomlAppName(cfgPath);
      if (parsedToml.unsafe) {
        return {
          verdict: "deny",
          reason: `host cloud guard: refusing \`fly ${sub0}\` with unsafe config symlink ${cfgPath}.`,
        };
      }
      if (configFlag && parsedToml.unreadable) explicitConfigUnreadable = true;
      if (parsedToml.app && !appFlag && !envApp && positionalApps.length === 0) {
        candidateApps.add(parsedToml.app);
      }
    }
    if (repo && (configFlag || deployDirPositionals.length > 0)) {
      const rel = NodePath.posix.normalize(
        NodePath.relative(topReal, safeRealpath(cfgPath)).replace(/\\/g, "/"),
      );
      if (rel.length > 0) relConfigs.add(rel);
    }
  }

  const matched =
    apps.find((app) => candidateApps.has(app.name)) ??
    apps.find((app) => Array.from(relConfigs).some((rel) => app.configPaths.has(rel)));
  if (!matched) {
    if (
      configFlag &&
      candidateApps.size === 0 &&
      (explicitConfigUnreadable || !NodeFS.existsSync(candidateConfig))
    ) {
      return {
        verdict: "deny",
        noOwnerModal: true,
        ...(repo && repo.slug !== "?" ? { repo: repo.slug } : {}),
        reason:
          `host cloud preflight: refusing \`fly ${sub0}${sub1 ? ` ${sub1}` : ""}\` because config file ${candidateConfig} cannot be read.\n` +
          "  Fix the --config path before requesting owner approval.",
      };
    }
    return ALLOW_VERDICT;
  }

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
  env: NodeJS.ProcessEnv = process.env,
): GuardVerdict {
  if (words.length === 0) return ALLOW_VERDICT;
  const base = NodePath.basename(words[0]!).toLowerCase();
  if (FLY_BINARIES.has(base)) {
    return decideFlyCommand(words.slice(1), cwd, config, procFs, env);
  }
  if (base === "doppler") {
    return decideDopplerCommand(words.slice(1), cwd, config, procFs);
  }
  return ALLOW_VERDICT;
}
