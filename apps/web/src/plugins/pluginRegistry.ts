import type { PluginId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { ActivityIcon, ClipboardCheckIcon, RocketIcon, ShieldAlertIcon } from "lucide-react";
import type { ComponentType } from "react";

import { CernoSettings } from "./cerno/CernoSettings";
import { HostGuardsSettings } from "./hostGuards/HostGuardsSettings";
import { PlaybookSettings } from "./playbook/PlaybookSettings";
import { ShipQueueSettings } from "./shipQueue/ShipQueueSettings";

export type PluginSlotName =
  | "usageTab"
  | "settingsPath"
  | "sidebarButton"
  | "workspace"
  | "overlay"
  | "threadDetails";

export interface PluginDefinition {
  readonly id: PluginId;
  readonly label: string;
  readonly description: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly Settings: ComponentType;
  readonly entryPoints: ReadonlyArray<PluginSlotName>;
  readonly requiresAccessWrite?: boolean;
}

export const PLUGIN_REGISTRY: ReadonlyArray<PluginDefinition> = [
  {
    id: "cerno",
    label: msg("Cerno"),
    description: msg(
      "Stream-sifting findings tab, live watcher verdicts in Jobs, and idle session keep-alive.",
    ),
    icon: ActivityIcon,
    Settings: CernoSettings,
    entryPoints: ["usageTab", "threadDetails"],
  },
  {
    id: "playbook",
    label: msg("Playbook"),
    description: msg("Repository playbook checks, declaration challenges, and review statistics."),
    icon: ClipboardCheckIcon,
    Settings: PlaybookSettings,
    entryPoints: ["usageTab"],
  },
  {
    id: "shipQueue",
    label: msg("Ship Queue"),
    description: msg(
      "Merge queue status, dependency scans, issue panel queue view, and sidebar ship badges.",
    ),
    icon: RocketIcon,
    Settings: ShipQueueSettings,
    entryPoints: ["threadDetails", "workspace"],
  },
  {
    id: "hostGuards",
    label: msg("Host guards"),
    description: msg(
      "Local guard grant broker, approval modals, exception management, and security settings.",
    ),
    icon: ShieldAlertIcon,
    Settings: HostGuardsSettings,
    entryPoints: ["settingsPath", "overlay", "threadDetails"],
    requiresAccessWrite: true,
  },
];
