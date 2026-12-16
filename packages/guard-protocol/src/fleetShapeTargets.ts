// oxlint-disable effecttsgo/node-builtin-import -- Shared fleet-shape.json target extraction for host-guards and server deploy target scoping.
import * as NodePath from "node:path";

export interface ParsedFlyAppTarget {
  readonly name: string;
  readonly environment?: string | undefined;
  readonly configPaths: ReadonlyArray<string>;
  readonly deployDrills: ReadonlyArray<string>;
  readonly secretDrills: ReadonlyArray<string>;
}

export interface ParsedFleetShapeTargets {
  readonly flyApps: ReadonlyArray<ParsedFlyAppTarget>;
  readonly dopplerProjects: ReadonlyArray<string>;
}

interface MutableFlyAppTarget {
  environment?: string;
  readonly configPaths: Set<string>;
  readonly deployDrills: Set<string>;
  readonly secretDrills: Set<string>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function getRecord(obj: unknown, ...keys: ReadonlyArray<string>): Record<string, unknown> {
  let cur: unknown = obj;
  for (const k of keys) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return {};
    cur = (cur as Record<string, unknown>)[k];
  }
  return asRecord(cur);
}

function asStringList(val: unknown): string[] {
  if (typeof val === "string" && val.trim()) return [val.trim()];
  if (!Array.isArray(val)) return [];
  return val
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
}

function normalizePosixPath(rel: string): string {
  return NodePath.posix.normalize(rel.replaceAll("\\", "/"));
}

function isSafeRepoRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || /[\0\r\n]/.test(rel)) return false;
  const parts = rel.replaceAll("\\", "/").split("/");
  return parts.every((part) => part !== ".." && part !== ".");
}

export function resolveFleetShapePathFromPlaybook(playbookText: string): string {
  if (!playbookText.trim()) return "fleet-shape.json";
  try {
    const parsed = asRecord(JSON.parse(playbookText));
    const contractsFleet = getRecord(parsed, "contracts", "fleet").file;
    if (typeof contractsFleet === "string" && isSafeRepoRelativePath(contractsFleet.trim())) {
      return contractsFleet.trim();
    }
    const intentFleet = getRecord(parsed, "intent", "contracts").fleet;
    if (typeof intentFleet === "string" && isSafeRepoRelativePath(intentFleet.trim())) {
      return intentFleet.trim();
    }
  } catch {
    // Fall back to default fleet-shape.json when playbook.json cannot be parsed.
  }
  return "fleet-shape.json";
}

export function parseFleetShapeTargets(shapeText: string): ParsedFleetShapeTargets {
  if (!shapeText.trim()) return { flyApps: [], dopplerProjects: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(shapeText);
  } catch {
    return { flyApps: [], dopplerProjects: [] };
  }

  const byName = new Map<string, MutableFlyAppTarget>();
  const dopplerProjects = new Set<string>();
  const flyProviderApps = new Map<string, Set<string>>();

  const upsertApp = (
    rawName: string,
    patch: {
      readonly environment?: string | undefined;
      readonly configPaths?: ReadonlyArray<string> | undefined;
      readonly deployDrills?: ReadonlyArray<string> | undefined;
      readonly secretDrills?: ReadonlyArray<string> | undefined;
    },
  ) => {
    const key = rawName.trim().toLowerCase();
    if (!key) return;
    const rec = byName.get(key) ?? {
      configPaths: new Set<string>(),
      deployDrills: new Set<string>(),
      secretDrills: new Set<string>(),
    };
    if (patch.environment) {
      const env = patch.environment.trim().toLowerCase();
      if (env && rec.environment !== "production" && rec.environment !== "prod") {
        rec.environment = env;
      }
    }
    for (const p of patch.configPaths ?? []) rec.configPaths.add(normalizePosixPath(p));
    for (const d of patch.deployDrills ?? []) rec.deployDrills.add(normalizePosixPath(d));
    for (const s of patch.secretDrills ?? []) rec.secretDrills.add(normalizePosixPath(s));
    byName.set(key, rec);
  };

  // 1. Canonical FLEET_SHAPE_SCHEMA `providers.*` (`kind: "fly"` and `kind: "doppler"`).
  const providers = getRecord(parsed, "providers");
  for (const [providerKey, rawProvider] of Object.entries(providers)) {
    const prov = asRecord(rawProvider);
    const kind = typeof prov.kind === "string" ? prov.kind.trim().toLowerCase() : "";
    const normProviderKey = providerKey.trim().toLowerCase();
    if (!normProviderKey) continue;

    if (kind === "fly") {
      const appNames = new Set<string>();
      for (const [flyAppKey, rawFlyApp] of Object.entries(getRecord(prov, "apps"))) {
        const normApp = flyAppKey.trim().toLowerCase();
        if (!normApp) continue;
        appNames.add(normApp);
        const flyRec = asRecord(rawFlyApp);
        upsertApp(normApp, {
          configPaths: asStringList(flyRec.config),
        });
      }
      flyProviderApps.set(normProviderKey, appNames);
    } else if (kind === "doppler") {
      if (typeof prov.project === "string" && prov.project.trim()) {
        dopplerProjects.add(prov.project.trim().toLowerCase());
      }
    }
  }

  // 2. Top-level `apps.*` (canonical `provider` referencing `providers.*` plus legacy shapes).
  const apps = getRecord(parsed, "apps");
  for (const [appKey, rawApp] of Object.entries(apps)) {
    const rawRecord = asRecord(rawApp);
    const flyBlock = getRecord(rawApp, "fly");
    const pathsBlock = getRecord(rawApp, "paths");
    const deployBlock = getRecord(rawApp, "deploy");
    const secretsBlock = getRecord(rawApp, "secrets");
    const dopplerBlock = getRecord(rawApp, "doppler");

    const providerKey =
      typeof rawRecord.provider === "string" ? rawRecord.provider.trim().toLowerCase() : "";
    const environment =
      typeof rawRecord.environment === "string" ? rawRecord.environment.trim().toLowerCase() : "";
    const configPaths = [
      ...asStringList(pathsBlock.config),
      ...asStringList(flyBlock.config),
      ...asStringList(rawRecord.config),
      ...asStringList(rawRecord.configPaths),
    ].map(normalizePosixPath);
    const deployDrills = [
      ...asStringList(deployBlock.drill),
      ...asStringList(deployBlock.drills),
      ...asStringList(flyBlock.deployDrill),
      ...asStringList(rawRecord.deployDrill),
      ...asStringList(rawRecord.deployDrills),
    ];
    const secretDrills = [
      ...asStringList(secretsBlock.drill),
      ...asStringList(secretsBlock.drills),
      ...asStringList(flyBlock.secretDrill),
      ...asStringList(rawRecord.secretDrill),
      ...asStringList(rawRecord.secretDrills),
    ];
    const patch = { environment, configPaths, deployDrills, secretDrills };

    const explicitFlyApp =
      typeof flyBlock.app === "string" && flyBlock.app.trim() ? flyBlock.app.trim() : "";
    const normAppKey = appKey.trim().toLowerCase();

    if (explicitFlyApp) {
      upsertApp(explicitFlyApp, patch);
    } else if (flyProviderApps.has(providerKey)) {
      const providerDeclared = flyProviderApps.get(providerKey)!;
      if (providerDeclared.size === 0) {
        if (normAppKey) upsertApp(normAppKey, patch);
      } else if (normAppKey && providerDeclared.has(normAppKey)) {
        upsertApp(normAppKey, patch);
      } else {
        const configSet = new Set(configPaths);
        const matchedByConfig =
          configSet.size > 0
            ? [...providerDeclared].filter((name) => {
                const entry = byName.get(name);
                return entry ? [...entry.configPaths].some((p) => configSet.has(p)) : false;
              })
            : [];
        if (matchedByConfig.length > 0) {
          for (const targetName of matchedByConfig) upsertApp(targetName, patch);
        } else if (providerDeclared.size === 1) {
          const onlyApp = [...providerDeclared][0]!;
          upsertApp(onlyApp, patch);
        } else if (normAppKey) {
          upsertApp(normAppKey, patch);
        }
      }
    } else if (providerKey === "fly" && normAppKey) {
      upsertApp(normAppKey, patch);
    }

    const dopplerProj =
      typeof dopplerBlock.project === "string" && dopplerBlock.project.trim()
        ? dopplerBlock.project.trim().toLowerCase()
        : "";
    if (dopplerProj) dopplerProjects.add(dopplerProj);
    if (typeof rawRecord.dopplerProject === "string" && rawRecord.dopplerProject.trim()) {
      dopplerProjects.add(rawRecord.dopplerProject.trim().toLowerCase());
    }
    if (typeof rawRecord.secretsFrom === "string") {
      const secretsFromMatch = /^doppler-([^/]+)\//i.exec(rawRecord.secretsFrom.trim());
      if (secretsFromMatch?.[1]) {
        dopplerProjects.add(secretsFromMatch[1].toLowerCase());
      }
    }
  }

  return {
    flyApps: Array.from(byName.entries())
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([name, rec]) => ({
        name,
        ...(rec.environment ? { environment: rec.environment } : {}),
        configPaths: Array.from(rec.configPaths).toSorted(),
        deployDrills: Array.from(rec.deployDrills).toSorted(),
        secretDrills: Array.from(rec.secretDrills).toSorted(),
      })),
    dopplerProjects: Array.from(dopplerProjects).toSorted(),
  };
}
