import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";

export function HostGuardsSettings() {
  const gt = useGT();
  return (
    <div className="space-y-2">
      <SettingsRow
        title={gt("Security & approvals")}
        className="px-0 py-2.5 sm:px-0"
        description={gt(
          "Manage active grants, guard exceptions, audit history, and security modal frequency.",
        )}
        control={
          <Button size="sm" variant="outline" render={<Link to="/settings/security" />}>
            <T>Open Security</T>
            <ArrowUpRightIcon className="size-3.5" />
          </Button>
        }
      />
      <p className="text-2xs text-muted-foreground">
        <T>
          Guard shims fail closed when the broker is stopped: disabling Host guards stops approval
          prompts rather than allowing guarded commands. Changing this plugin requires access-write
          permission.
        </T>
      </p>
    </div>
  );
}
