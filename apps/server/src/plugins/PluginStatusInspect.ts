// oxlint-disable effecttsgo/node-builtin-import -- Pure read-only filesystem inspection for all MarsCode plugins (bundled Node CLIs, source-built Cerno, and MRP).
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  HostStateBlocker,
  HostStateInstalledPlugin,
  HostStateSourcePlugin,
} from "@t3tools/contracts/hostState";
import { MANAGED_CLI_PLUGIN_IDS } from "@t3tools/contracts/plugins";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { resolvePluginCliPaths } from "./PluginCliCatalog.ts";
import { isHostGuardsPluginPresentOnDisk } from "./PluginCliGuardOps.ts";
import { isNodePluginPresentOnDisk } from "./PluginCliNodeOps.ts";
import { inspectCernoPluginStatus } from "./PluginCernoInspect.ts";
import { readInstalledPluginCliReceipt } from "./PluginCliSync.ts";

export function inspectManagedPlugins(input: {
  readonly plugins: ServerSettings["plugins"];
  readonly platform: NodeJS.Platform;
  readonly arch?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly prefix?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): {
  readonly installed: ReadonlyArray<HostStateInstalledPlugin>;
  readonly sourcePlugins: ReadonlyArray<HostStateSourcePlugin>;
  readonly blockers: ReadonlyArray<HostStateBlocker>;
} {
  const homeDir = input.homeDir ?? NodeOS.homedir();
  const prefix = input.prefix ?? NodePath.join(homeDir, ".local");
  const paths = resolvePluginCliPaths(prefix);
  const receipt = readInstalledPluginCliReceipt(paths.receiptPath);
  const installed: Array<HostStateInstalledPlugin> = [];
  const blockers: Array<HostStateBlocker> = [];

  const cernoStatus = inspectCernoPluginStatus({
    enabled: input.plugins.cerno.enabled,
    paths,
    platform: input.platform,
    arch: input.arch,
    env: input.env,
  });
  installed.push(cernoStatus.installed);
  if (cernoStatus.blocker) blockers.push(cernoStatus.blocker);

  for (const id of MANAGED_CLI_PLUGIN_IDS) {
    const enabled = input.plugins[id]?.enabled !== false;
    if (input.platform === "win32") {
      installed.push({ id, enabled, status: "unsupported", detail: "POSIX CLI plugin" });
      continue;
    }
    const present =
      id === "hostGuards"
        ? isHostGuardsPluginPresentOnDisk(paths)
        : isNodePluginPresentOnDisk(id, paths);
    const digest = receipt.plugins[id]?.digest;
    installed.push({
      id,
      enabled,
      status: present ? "installed" : "missing",
      ...(digest ? { version: digest.slice(0, 12) } : {}),
      ...(!present && enabled ? { detail: `${id} CLI not installed in ${paths.binDir}` } : {}),
    });
    if (!present && enabled) {
      blockers.push({
        domain: "plugins",
        item: id,
        reason: `${id} CLI not installed in ${paths.binDir}`,
      });
    }
  }

  installed.push({
    id: "mrp",
    enabled: input.plugins.mrp.enabled,
    status: "installed",
  });

  return {
    installed,
    sourcePlugins: [cernoStatus.sourcePlugin],
    blockers,
  };
}
