import type { EnvironmentId, PluginId } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { useIsPluginEnabled } from "./usePlugin";

export function PluginSlot({
  plugin,
  environmentId,
  children,
}: {
  readonly plugin: PluginId;
  readonly environmentId?: EnvironmentId | null;
  readonly children: ReactNode;
}) {
  const enabled = useIsPluginEnabled(plugin, environmentId);
  if (!enabled) return null;
  return children;
}
