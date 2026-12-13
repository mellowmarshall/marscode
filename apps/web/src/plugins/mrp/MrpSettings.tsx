/** Settings → Plugins → MRP Training: run roots, poll interval, and a live detected-runs readout. */
import { useGT } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  useScopedPluginFieldMixed,
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { environmentMrpClient } from "./mrpClient";
import { MrpDetectedRuns, MrpPollIntervalPicker, MrpRunRootsEditor } from "./MrpSettingsControls";

export function MrpSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { target, targets } = useSettingsScope();
  const pollMixed = useScopedPluginFieldMixed("mrp", "pollIntervalMs");
  const multiEnvironment = (targets?.length ?? 0) > 1;
  const mrp = settings.plugins.mrp;
  const targetEnvId = multiEnvironment ? null : (target?.environmentId ?? null);

  return (
    <div className="space-y-1" data-testid="mrp-settings">
      <SettingsRow
        serverScoped
        {...searchableSetting("plugin-mrp-run-roots")}
        className="px-0 py-2.5 sm:px-0"
        description={gt`Directories that hold training runs. MarsCode finds metrics.jsonl in each root, one or two levels deep (for example <root>/<run> or <root>/<project>/runs/<run>). MRP_RUNS_ROOT on the server adds more roots.`}
      >
        <MrpRunRootsEditor
          roots={mrp.runRoots}
          disabled={multiEnvironment}
          onChange={(runRoots) => updateSettings({ plugins: { mrp: { runRoots: [...runRoots] } } })}
        />
      </SettingsRow>

      <SettingsRow
        serverScoped
        {...searchableSetting("plugin-mrp-poll-interval")}
        className="px-0 py-2.5 sm:px-0"
        description={gt`How often open charts check metrics.jsonl when file change events are not delivered.`}
        control={
          <MrpPollIntervalPicker
            value={mrp.pollIntervalMs}
            mixed={pollMixed}
            onChange={(pollIntervalMs) => updateSettings({ plugins: { mrp: { pollIntervalMs } } })}
          />
        }
      />

      <MrpDetectedRuns
        client={targetEnvId ? environmentMrpClient(targetEnvId) : null}
        refreshKey={mrp.runRoots.join("\0")}
      />
    </div>
  );
}
