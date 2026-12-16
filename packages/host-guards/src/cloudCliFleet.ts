// oxlint-disable effecttsgo/node-builtin-import -- Protected Fly/Doppler app & drill loader from host-guards.json and default-branch fleet-shape.json.
import * as NodePath from "node:path";
import {
  parseFleetShapeTargets,
  resolveFleetShapePathFromPlaybook,
} from "@t3tools/guard-protocol/fleet-shape-targets";

import { resolveDefaultBaseRef } from "./drillTrust.ts";
import type { HostGuardsConfig, ProtectedAppConfig } from "./hostConfig.ts";
import { runHardenedGit, type RepoInfo } from "./repoScope.ts";

export interface ResolvedAppRule {
  readonly name: string;
  readonly configPaths: ReadonlySet<string>;
  readonly deployDrills: ReadonlySet<string>;
  readonly secretDrills: ReadonlySet<string>;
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
      const shapeFile = resolveFleetShapePathFromPlaybook(playbookRaw ?? "");
      const shapeRaw = runHardenedGit(
        repo.top,
        ["show", "--end-of-options", `${ref}:${shapeFile}`],
        config,
      );
      if (shapeRaw) {
        const parsed = parseFleetShapeTargets(shapeRaw);
        for (const flyApp of parsed.flyApps) {
          upsert({
            name: flyApp.name,
            provider: "fly",
            configPaths: flyApp.configPaths,
            deployDrills: flyApp.deployDrills,
            secretDrills: flyApp.secretDrills,
          });
        }
        for (const proj of parsed.dopplerProjects) {
          dopplerProjects.add(proj);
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
