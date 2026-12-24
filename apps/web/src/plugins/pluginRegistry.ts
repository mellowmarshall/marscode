import type { PluginId } from "@t3tools/contracts/plugins";
import { msg } from "gt-react";
import {
  ActivityIcon,
  ChartLineIcon,
  ClipboardCheckIcon,
  RocketIcon,
  ShieldAlertIcon,
} from "lucide-react";
import type { ComponentType } from "react";

import { CernoSettings } from "./cerno/CernoSettings";
import { HostGuardsSettings } from "./hostGuards/HostGuardsSettings";
import { MrpSettings } from "./mrp/MrpSettings";
import { PlaybookSettings } from "./playbook/PlaybookSettings";
import { ShipQueueSettings } from "./shipQueue/ShipQueueSettings";

export interface PluginDefinition {
  readonly id: PluginId;
  readonly label: string;
  readonly description: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly Settings: ComponentType;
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
  },
  {
    id: "playbook",
    label: msg("Playbook"),
    description: msg("Repository playbook checks, declaration challenges, and review statistics."),
    icon: ClipboardCheckIcon,
    Settings: PlaybookSettings,
  },
  {
    id: "shipQueue",
    label: msg("Ship Queue"),
    description: msg(
      "Merge queue status, dependency scans, issue panel queue view, and sidebar ship badges.",
    ),
    icon: RocketIcon,
    Settings: ShipQueueSettings,
  },
  {
    id: "hostGuards",
    label: msg("Host guards"),
    description: msg(
      "Local guard grant broker, approval modals, exception management, and security settings.",
    ),
    icon: ShieldAlertIcon,
    Settings: HostGuardsSettings,
  },
  {
    id: "mrp",
    label: msg("MRP Training"),
    description: msg(
      "Live training graphs and run cards from metrics.jsonl in each thread's workspace. Open them from the thread panel (+ → MRP Training) or the thread details card.",
    ),
    icon: ChartLineIcon,
    Settings: MrpSettings,
  },
];
