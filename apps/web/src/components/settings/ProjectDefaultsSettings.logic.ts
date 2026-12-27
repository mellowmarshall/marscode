import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { isAntigravityInstanceId } from "@t3tools/shared/antigravityPool";
import { mSource, msg } from "gt-react";

import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import type { MessageResolver } from "../../i18n/messages";

export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly providerNote: string | null;
}

export function resolveDefaultModelSettingsPresentation(
  input: {
    readonly entries: ReadonlyArray<ProviderInstanceEntry>;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly projectId: ProjectId | null;
  },
  resolve: MessageResolver = mSource,
): DefaultModelSettingsPresentation {
  const saved = input.settings.defaultModelSelection;
  if (saved === null) {
    const automatic = resolveProjectDefaultProviderModelSelection(
      input.providers,
      input.settings,
      input.projectId,
    );
    return {
      selection: automatic
        ? resolveEffectiveDefaultModelSelection(input.settings, input.providers, automatic)
        : null,
      providerNote: null,
    };
  }

  const pooledAntigravity =
    input.settings.antigravityAccountPoolingEnabled === true &&
    isAntigravityInstanceId(input.providers, saved.instanceId);
  const savedEntry = pooledAntigravity
    ? input.entries.find((entry) => entry.driverKind === "antigravity")
    : input.entries.find((entry) => entry.instanceId === saved.instanceId);
  const resolved = resolveDefaultProviderModelSelection(input.providers, saved, input.settings);
  // Settings can turn a provider off before the server snapshot catches up, so check both.
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved === null ||
    (!pooledAntigravity && resolved.instanceId !== saved.instanceId) ||
    (pooledAntigravity && !isAntigravityInstanceId(input.providers, resolved.instanceId))
  ) {
    return { selection: saved, providerNote: providerNote(savedEntry, resolve) };
  }
  const normalizedSelection =
    pooledAntigravity && resolved.instanceId !== savedEntry.instanceId
      ? { ...resolved, instanceId: savedEntry.instanceId }
      : resolved;
  return {
    selection: resolveEffectiveDefaultModelSelection(
      input.settings,
      input.providers,
      normalizedSelection,
    ),
    providerNote: null,
  };
}

function providerNote(entry: ProviderInstanceEntry | undefined, resolve: MessageResolver): string {
  if (!entry) return resolve(msg("This provider is not available on this environment."));
  if (!entry.enabled) return resolve(msg`${{ provider: entry.displayName }} is turned off.`);
  return resolve(msg`${{ provider: entry.displayName }} is unavailable.`);
}
