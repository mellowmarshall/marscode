import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";

export function PlaybookSettings() {
  const gt = useGT();
  return (
    <div className="space-y-1">
      <SettingsRow
        title={gt("Review & challenger models")}
        className="px-0 py-2.5 sm:px-0"
        description={gt(
          "Reviewer and challenger model preferences stay in the host config file so external CLIs and MarsCode share one source of truth.",
        )}
        control={
          <Button size="sm" variant="outline" render={<Link to="/settings/devtools" />}>
            <T>Open host config</T>
            <ArrowUpRightIcon className="size-3.5" />
          </Button>
        }
      />
      <SettingsRow
        title={gt("Review statistics")}
        className="px-0 py-2.5 sm:px-0"
        description={gt(
          "Inspect pass rates, challenge overrides, and model latency in Usage → Reviews.",
        )}
        control={
          <Button
            size="sm"
            variant="outline"
            render={<Link to="/usage" search={{ metric: "reviews" }} />}
          >
            <T>View Reviews</T>
            <ArrowUpRightIcon className="size-3.5" />
          </Button>
        }
      />
    </div>
  );
}
