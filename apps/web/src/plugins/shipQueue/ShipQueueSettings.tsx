import { msg, T, useGT, useMessages } from "gt-react";

import { SettingResetButton, SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import {
  DEFAULT_COMPLETED_SHIP_LINGER_MINUTES,
  DEFAULT_SHOW_SIDEBAR_JOB_STATUS,
  useCompletedShipLingerMinutes,
  useShowSidebarJobStatus,
  type CompletedShipLingerMinutes,
} from "../../devtools/devtoolsPreferences";

const LINGER_LABELS: Record<CompletedShipLingerMinutes, string> = {
  "0": msg("Hide immediately"),
  "5": msg("5 minutes (default)"),
  "15": msg("15 minutes"),
};

export function ShipQueueSettings() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const [showSidebarJobs, setShowSidebarJobs] = useShowSidebarJobStatus();
  const [lingerMinutes, setLingerMinutes] = useCompletedShipLingerMinutes();

  return (
    <div className="space-y-1">
      <div className="pt-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
        <T>This device</T>
      </div>
      <SettingsRow
        {...searchableSetting("plugin-ship-queue-sidebar-pills")}
        className="px-0 py-2.5 sm:px-0"
        description={gt`Show live shipping, deploying, and bounded-job progress indicators on thread rows on this device.`}
        resetAction={
          showSidebarJobs !== DEFAULT_SHOW_SIDEBAR_JOB_STATUS ? (
            <SettingResetButton
              ariaLabel={gt`Reset sidebar job pills to default`}
              onClick={() => setShowSidebarJobs(DEFAULT_SHOW_SIDEBAR_JOB_STATUS)}
            />
          ) : null
        }
        control={
          <Switch
            checked={showSidebarJobs}
            onCheckedChange={(checked) => setShowSidebarJobs(Boolean(checked))}
            aria-label={gt`Show sidebar job pills`}
          />
        }
      />
      <SettingsRow
        {...searchableSetting("plugin-ship-queue-linger")}
        className="px-0 py-2.5 sm:px-0"
        description={gt`How long completed Ship Queue jobs stay visible in the thread right rail on this device.`}
        resetAction={
          lingerMinutes !== DEFAULT_COMPLETED_SHIP_LINGER_MINUTES ? (
            <SettingResetButton
              ariaLabel={gt`Reset completed ship linger to default`}
              onClick={() => setLingerMinutes(DEFAULT_COMPLETED_SHIP_LINGER_MINUTES)}
            />
          ) : null
        }
        control={
          <Select
            value={lingerMinutes}
            onValueChange={(value) => {
              if (value === "0" || value === "5" || value === "15") {
                setLingerMinutes(value);
              }
            }}
          >
            <SelectTrigger className="w-44" size="sm">
              <SelectValue>{m(LINGER_LABELS[lingerMinutes])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(Object.entries(LINGER_LABELS) as [CompletedShipLingerMinutes, string][]).map(
                ([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {m(label)}
                  </SelectItem>
                ),
              )}
            </SelectPopup>
          </Select>
        }
      />
    </div>
  );
}
