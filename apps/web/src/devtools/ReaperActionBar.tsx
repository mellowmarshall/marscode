/** Single-row title and action bar at the top of `FleetReaperTab`. */
import { T, Var } from "gt-react";
import { BotIcon, FileSearchIcon, FlaskConicalIcon, HardDriveIcon, PlayIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";

export function ReaperActionBar({
  localHostName,
  highPressure,
  busy,
  localActionsDisabled,
  onRefreshScan,
  onCargoDryRun,
  onRunReaper,
  onAgentReview,
}: {
  readonly localHostName: string;
  readonly highPressure: boolean;
  readonly busy: boolean;
  readonly localActionsDisabled: boolean;
  readonly onRefreshScan: () => void;
  readonly onCargoDryRun: () => void;
  readonly onRunReaper: () => void;
  readonly onAgentReview: () => void;
}) {
  const localDisabled = busy || localActionsDisabled;
  return (
    <div className="flex items-center justify-between gap-x-4 gap-y-2 max-md:flex-wrap">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
          <HardDriveIcon className="size-4" />
        </span>
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
            <span className="truncate">
              <T>
                Reaper & Sweep: <Var>{localHostName}</Var>
              </T>
            </span>
            {highPressure ? (
              <Badge size="sm" variant="error">
                <T>High disk pressure</T>
              </Badge>
            ) : null}
          </div>
          <p className="truncate text-2xs text-muted-foreground">
            <T>
              Automated stale tmp/Cargo/worktree cleanup plus approved per-host cleanup rules.
              History paths are hard-protected.
            </T>
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button size="xs" variant="ghost" disabled={localDisabled} onClick={onRefreshScan}>
          <FileSearchIcon />
          <T>Refresh scan</T>
        </Button>
        <Button size="xs" variant="ghost" disabled={localDisabled} onClick={onCargoDryRun}>
          <FlaskConicalIcon />
          <T>Cargo dry-run</T>
        </Button>
        <Button size="xs" variant="outline" disabled={localDisabled} onClick={onRunReaper}>
          <PlayIcon />
          <T>Run reaper</T>
        </Button>
        <span aria-hidden className="mx-1 h-4 w-px bg-border" />
        <Button size="xs" variant="info-outline" disabled={busy} onClick={onAgentReview}>
          <BotIcon />
          <T>Agent cleanup review</T>
        </Button>
      </div>
    </div>
  );
}
