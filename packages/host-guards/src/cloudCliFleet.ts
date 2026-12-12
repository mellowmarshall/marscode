// oxlint-disable effecttsgo/node-builtin-import -- Protected Fly/Doppler app & drill loader from host-guards.json and default-branch fleet-shape.json.
import * as NodePath from "node:path";

import { resolveDefaultBaseRef } from "./drillTrust.ts";
import type { HostGuardsConfig, ProtectedAppConfig } from "./hostConfig.ts";
import { runHardenedGit, type RepoInfo } from "./repoScope.ts";

export interface ResolvedAppRule {
  readonly name: string;
  readonly configPaths: ReadonlySet<string>;
  readonly deployDrills: ReadonlySet<string>;
  readonly secretDrills: ReadonlySet<string>;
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

function asStringList(val: unknown): string[] {
  if (typeof val === "string" && val.trim()) return [val.trim()];
  if (!Array.isArray(val)) return [];
  return val
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
}

export function loadFleetProtectedApps(
  repo: RepoInfo | null,
  config: HostGuardsConfig,
): {
  readonly apps: ReadonlyArray<ResolvedAppRule>;
  readonly dopplerProjects: ReadonlySet<string>;
} {
  const byName = new Map<
    string,
    { configPaths: Set<string>; deployDrills: Set<string>; secretDrills: Set<string> }
  >();
  const dopplerProjects = new Set<string>(config.cloudCliPolicy.protectedDopplerProjects);

  const upsert = (entry: ProtectedAppConfig) => {
    const key = entry.name.toLowerCase();
    const rec = byName.get(key) ?? {
      configPaths: new Set<string>(),
      deployDrills: new Set<string>(),
      secretDrills: new Set<string>(),
    };
    for (const p of entry.configPaths ?? []) rec.configPaths.add(NodePath.posix.normalize(p));
    for (const d of entry.deployDrills ?? []) rec.deployDrills.add(NodePath.posix.normalize(d));
    for (const s of entry.secretDrills ?? []) rec.secretDrills.add(NodePath.posix.normalize(s));
    byName.set(key, rec);
  };

  for (const app of config.protectedApps) {
    upsert(app);
  }

  if (repo && repo.inScope) {
    const ref = resolveDefaultBaseRef(repo, config);
    if (ref) {
      const playbookRaw = runHardenedGit(
        repo.top,
        ["show", "--end-of-options", `${ref}:playbook.json`],
        config,
      );
      let shapeFile = "fleet-shape.json";
      if (playbookRaw) {
        try {
          const pb = JSON.parse(playbookRaw) as unknown;
          const file = getRecord(pb, "contracts", "fleet").file;
          if (typeof file === "string" && file.trim()) shapeFile = file.trim();
        } catch {
          // use default fleet-shape.json
        }
      }
      const shapeRaw = runHardenedGit(
        repo.top,
        ["show", "--end-of-options", `${ref}:${shapeFile}`],
        config,
      );
      if (shapeRaw) {
        try {
          const shape = JSON.parse(shapeRaw) as unknown;
          const apps = getRecord(shape, "apps");
          for (const [appKey, rawApp] of Object.entries(apps)) {
            const rawRecord =
              typeof rawApp === "object" && rawApp !== null
                ? (rawApp as Record<string, unknown>)
                : {};
            const flyBlock = getRecord(rawApp, "fly");
            const deployBlock = getRecord(rawApp, "deploy");
            const secretsBlock = getRecord(rawApp, "secrets");
            const dopplerBlock = getRecord(rawApp, "doppler");

            const flyName =
              typeof flyBlock.app === "string" && flyBlock.app.trim()
                ? flyBlock.app.trim()
                : rawRecord.provider === "fly" && appKey.trim()
                  ? appKey.trim()
                  : "";
            if (flyName) {
              upsert({
                name: flyName,
                provider: "fly",
                configPaths: [
                  ...asStringList(flyBlock.config),
                  ...asStringList(rawRecord.config),
                  ...asStringList(rawRecord.configPaths),
                ],
                deployDrills: [
                  ...asStringList(deployBlock.drill),
                  ...asStringList(deployBlock.drills),
                  ...asStringList(flyBlock.deployDrill),
                  ...asStringList(rawRecord.deployDrill),
                  ...asStringList(rawRecord.deployDrills),
                ],
                secretDrills: [
                  ...asStringList(secretsBlock.drill),
                  ...asStringList(secretsBlock.drills),
                  ...asStringList(flyBlock.secretDrill),
                  ...asStringList(rawRecord.secretDrill),
                  ...asStringList(rawRecord.secretDrills),
                ],
              });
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
        } catch {
          // ignore malformed fleet shape
        }
      }
    }
  }

  return {
    apps: Array.from(byName.entries()).map(([name, rec]) => ({
      name,
      configPaths: rec.configPaths,
      deployDrills: rec.deployDrills,
      secretDrills: rec.secretDrills,
    })),
    dopplerProjects,
  };
}
