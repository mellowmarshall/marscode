import { useEffect, useState } from "react";
import { T, useGT } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  useScopedPluginFieldMixed,
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { Badge } from "../../components/ui/badge";
import { Switch } from "../../components/ui/switch";
import { fetchDevtoolsJson } from "../../devtools/devtoolsClient";
import type { CernoStatsPayload } from "../../devtools/devtoolsReviewStatsTypes";

export function CernoSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { target } = useSettingsScope();
  const trackMixed = useScopedPluginFieldMixed("cerno", "trackLiveWatchers");
  const keepAliveMixed = useScopedPluginFieldMixed("cerno", "keepSessionsWhileWatching");
  const cerno = settings.plugins.cerno;

  const targetEnvId = target?.environmentId ?? null;
  const [captureState, setCaptureState] = useState<{
    readonly envId: string;
    readonly data: CernoStatsPayload | null;
  } | null>(null);
  const captureInfo = captureState && captureState.envId === targetEnvId ? captureState.data : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads read-only telemetry config owned by ~/.config/cerno/telemetry.json for the selected environment
  useEffect(() => {
    if (!targetEnvId) return;
    const controller = new AbortController();
    void fetchDevtoolsJson<CernoStatsPayload>(targetEnvId, "/stats/cerno", {
      query: { days: "7" },
      signal: controller.signal,
    }).then((res) => {
      if (controller.signal.aborted) return;
      setCaptureState({ envId: targetEnvId, data: res.ok && res.data ? res.data : null });
    });
    return () => controller.abort();
  }, [targetEnvId]);

  return (
    <div className="space-y-1">
      <SettingsRow
        serverScoped
        {...searchableSetting("plugin-cerno-track-live")}
        className="px-0 py-2.5 sm:px-0"
        description={gt(
          "Poll local cerno sidecar snapshots every 2 seconds while a Jobs stream is open, and surface live watcher verdicts in Jobs and the thread sidebar.",
        )}
        control={
          <Switch
            mixed={trackMixed}
            checked={trackMixed ? false : cerno.trackLiveWatchers}
            onCheckedChange={(checked) =>
              updateSettings({
                plugins: { cerno: { trackLiveWatchers: Boolean(checked) } },
              })
            }
            aria-label={gt("Track live cerno watchers")}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...searchableSetting("plugin-cerno-keep-sessions")}
        className="px-0 py-2.5 sm:px-0"
        description={gt(
          "Keep idle provider sessions (such as Antigravity) alive while a verified cerno watcher runs for that thread. Turning this off lets idle sessions release while a watcher still runs.",
        )}
        control={
          <Switch
            mixed={keepAliveMixed}
            checked={keepAliveMixed ? false : cerno.keepSessionsWhileWatching}
            onCheckedChange={(checked) =>
              updateSettings({
                plugins: { cerno: { keepSessionsWhileWatching: Boolean(checked) } },
              })
            }
            aria-label={gt("Keep sessions alive while cerno watches")}
          />
        }
      />

      <div className="mt-2 rounded-md border border-border/60 bg-muted/20 px-3 py-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">
            <T>Cerno capture configuration (read-only)</T>
          </span>
          {captureInfo ? (
            <div className="flex items-center gap-1.5">
              <Badge size="sm" variant={captureInfo.localCapture ? "success" : "secondary"}>
                {captureInfo.localCapture ? gt("Local capture on") : gt("Local capture off")}
              </Badge>
              <Badge size="sm" variant={captureInfo.shareOptIn ? "info" : "outline"}>
                {captureInfo.shareOptIn ? gt("Sharing on") : gt("Sharing off")}
              </Badge>
            </div>
          ) : (
            <Badge size="sm" variant="outline">
              {gt("Not detected on this host")}
            </Badge>
          )}
        </div>
        <p className="mt-1 text-2xs text-muted-foreground">
          <T>
            Owned by cerno in ~/.config/cerno/telemetry.json. MarsCode reads this file without
            copying or modifying it.
          </T>
        </p>
        {captureInfo?.captureDir ? (
          <div className="mt-1.5 font-mono text-2xs text-muted-foreground">
            {gt("Capture directory: {dir}", { dir: captureInfo.captureDir })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
