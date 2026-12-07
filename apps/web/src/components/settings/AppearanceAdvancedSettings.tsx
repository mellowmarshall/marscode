import type { CSSProperties } from "react";
import { msg, useGT, useMessages } from "gt-react";
import {
  DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
  DEFAULT_UNIFIED_SETTINGS,
  type EnvironmentIdentificationMode,
  MAX_PANEL_ANIMATION_DURATION_MS,
  MIN_PANEL_ANIMATION_DURATION_MS,
} from "@t3tools/contracts/settings";

import {
  resolveSidebarStageBackdropVariant,
  type SidebarStageBackdropVariant,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { AdvancedSettings } from "./AdvancedSettings";
import { PanelAnimationsPreview } from "./PanelAnimationsPreview";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const ENVIRONMENT_IDENTIFICATION_LABELS: Record<EnvironmentIdentificationMode, string> = {
  artwork: msg("Artwork"),
  "nightly-artwork": msg("Nightly artwork"),
  "dev-artwork": msg("Dev artwork"),
  pill: msg("Version pill"),
  none: msg("None"),
};

function environmentIdentificationOptions(
  stageVariant: SidebarStageBackdropVariant | null,
): ReadonlyArray<readonly [EnvironmentIdentificationMode, string]> {
  if (stageVariant === "dev") {
    return [
      ["artwork", msg("Dev artwork")],
      ["nightly-artwork", msg("Nightly artwork")],
      ["pill", msg("Version pill")],
      ["none", msg("None")],
    ];
  }
  if (stageVariant === "nightly") {
    return [
      ["artwork", msg("Nightly artwork")],
      ["dev-artwork", msg("Dev artwork")],
      ["pill", msg("Version pill")],
      ["none", msg("None")],
    ];
  }
  return [
    ["artwork", msg("None")],
    ["nightly-artwork", msg("Nightly artwork")],
    ["dev-artwork", msg("Dev artwork")],
  ];
}

export function AppearanceAdvancedSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const environmentStageLabel = useEnvironmentStageLabel();
  const environmentStageVariant = resolveSidebarStageBackdropVariant(environmentStageLabel);
  const environmentIdentificationOptionList =
    environmentIdentificationOptions(environmentStageVariant);
  const environmentIdentificationLabel = m(
    environmentIdentificationOptionList.find(
      ([value]) => value === settings.environmentIdentificationMode,
    )?.[1] ?? ENVIRONMENT_IDENTIFICATION_LABELS[settings.environmentIdentificationMode],
  );
  const effectiveEnvironmentIdentificationMode = useEnvironmentIdentificationMode();
  const themeHidesEnvironmentArtwork =
    effectiveEnvironmentIdentificationMode === "pill" &&
    resolveSidebarStageBackdropVariant(
      environmentStageLabel,
      settings.environmentIdentificationMode,
    ) !== null;
  const environmentIdentificationDescription = themeHidesEnvironmentArtwork
    ? environmentStageVariant
      ? gt("Only built-in themes show artwork, so this theme shows the version pill.")
      : gt("Only built-in themes show artwork.")
    : environmentStageVariant
      ? gt("Choose how Dev and Nightly environments are identified.")
      : gt("Show Dev or Nightly artwork in the sidebar header.");
  const panelAnimationDurationRatio =
    (settings.panelAnimationDurationMs - MIN_PANEL_ANIMATION_DURATION_MS) /
    (MAX_PANEL_ANIMATION_DURATION_MS - MIN_PANEL_ANIMATION_DURATION_MS);
  const panelAnimationDurationSliderStyle = {
    "--settings-slider-progress": `${panelAnimationDurationRatio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - panelAnimationDurationRatio}rem`,
  } as CSSProperties;

  return (
    <AdvancedSettings
      targetIds={[
        searchableSetting("panel-animations").id,
        searchableSetting("environment-identification").id,
        "appearance-interface",
        searchableSetting("composer-context").id,
      ]}
    >
      <SettingsRow
        {...searchableSetting("panel-animations")}
        description={gt("Set how fast panels open and close.")}
        control={
          <div className="grid w-full grid-cols-[5rem_minmax(0,1fr)] items-center gap-3 sm:w-auto sm:grid-cols-[7rem_13rem] sm:gap-4">
            <PanelAnimationsPreview durationMs={settings.panelAnimationDurationMs} />
            <div className="flex w-full items-center gap-3">
              <output
                className="min-w-16 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                htmlFor="panel-animation-duration"
              >
                {settings.panelAnimationDurationMs} ms
              </output>
              <input
                aria-label={gt("Panel animation duration")}
                className="settings-slider min-w-0 flex-1"
                id="panel-animation-duration"
                max={MAX_PANEL_ANIMATION_DURATION_MS}
                min={MIN_PANEL_ANIMATION_DURATION_MS}
                onChange={(event) => {
                  const panelAnimationDurationMs = Number(event.currentTarget.value);
                  if (
                    Number.isInteger(panelAnimationDurationMs) &&
                    panelAnimationDurationMs >= MIN_PANEL_ANIMATION_DURATION_MS &&
                    panelAnimationDurationMs <= MAX_PANEL_ANIMATION_DURATION_MS
                  ) {
                    updateSettings({ panelAnimationDurationMs });
                  }
                }}
                step={25}
                style={panelAnimationDurationSliderStyle}
                type="range"
                value={settings.panelAnimationDurationMs}
              />
            </div>
          </div>
        }
        resetAction={
          settings.panelAnimationDurationMs !==
          DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs ? (
            <SettingResetButton
              ariaLabel={gt("Reset panel animations to default")}
              onClick={() =>
                updateSettings({
                  panelAnimationDurationMs: DEFAULT_UNIFIED_SETTINGS.panelAnimationDurationMs,
                })
              }
            />
          ) : null
        }
      />
      <SettingsRow
        {...searchableSetting("environment-identification")}
        description={environmentIdentificationDescription}
        resetAction={
          settings.environmentIdentificationMode !== DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE ? (
            <SettingResetButton
              ariaLabel={gt("Reset environment identification to default")}
              onClick={() =>
                updateSettings({
                  environmentIdentificationMode: DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.environmentIdentificationMode}
            onValueChange={(value) => {
              const option = environmentIdentificationOptionList.find(
                ([optionValue]) => optionValue === value,
              );
              if (option) updateSettings({ environmentIdentificationMode: option[0] });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-40"
              aria-label={gt("Environment identification")}
            >
              <SelectValue>{environmentIdentificationLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {environmentIdentificationOptionList.map(([value, label]) => (
                <SelectItem hideIndicator key={value} value={value}>
                  {m(label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        {...searchableSetting("composer-context")}
        description={gt(
          "Keep branch and worktree controls below the composer after a thread starts.",
        )}
        resetAction={
          settings.persistComposerContextStrip !==
          DEFAULT_UNIFIED_SETTINGS.persistComposerContextStrip ? (
            <SettingResetButton
              ariaLabel={gt("Reset composer context to default")}
              onClick={() =>
                updateSettings({
                  persistComposerContextStrip: DEFAULT_UNIFIED_SETTINGS.persistComposerContextStrip,
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            checked={settings.persistComposerContextStrip}
            onCheckedChange={(checked) =>
              updateSettings({ persistComposerContextStrip: Boolean(checked) })
            }
            aria-label={gt("Keep composer context visible in active threads")}
          />
        }
      />
    </AdvancedSettings>
  );
}
