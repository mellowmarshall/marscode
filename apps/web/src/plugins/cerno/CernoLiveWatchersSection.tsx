/** Live Cerno watcher rows from the job registry, with an inline job inspector for the selected watcher. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ActivityIcon, ArrowUpRightIcon, RadarIcon, RefreshCwIcon, XIcon } from "lucide-react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { type EnvScopedJob } from "../../devtools/jobs/jobsStore";
import { type JobSummary } from "../../devtools/jobs/jobTypes";
import { ManagedJobInspector } from "../../devtools/jobs/ManagedJobInspector";

type CernoTone = NonNullable<JobSummary["cerno"]>["tone"];

function watcherKey(entry: EnvScopedJob): string {
  return `${entry.environmentId}\0${entry.job.id}`;
}

function cernoBadgeVariant(
  tone: CernoTone,
): "success" | "warning" | "error" | "info" | "secondary" {
  switch (tone) {
    case "success":
      return "success";
    case "warning":
      return "warning";
    case "destructive":
      return "error";
    case "info":
      return "info";
    default:
      return "secondary";
  }
}

function cernoDotClass(tone: CernoTone | undefined): string {
  switch (tone) {
    case "success":
      return "bg-success";
    case "warning":
      return "bg-warning";
    case "destructive":
      return "bg-destructive";
    case "info":
      return "bg-info";
    default:
      return "bg-muted-foreground/50";
  }
}

export function CernoLiveWatchersSection({
  watchers,
  selectedWatcher,
  nowMs,
  loading,
  cancelling,
  onRefresh,
  onSelect,
  onCancel,
  onOpenThread,
}: {
  readonly watchers: ReadonlyArray<EnvScopedJob>;
  readonly selectedWatcher: EnvScopedJob | null;
  readonly nowMs: number;
  readonly loading: boolean;
  readonly cancelling: boolean;
  readonly onRefresh: () => void;
  readonly onSelect: (watcherKey: string | null) => void;
  readonly onCancel: (watcher: EnvScopedJob) => void;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: string) => void;
}) {
  const gt = useGT();
  const selectedKey = selectedWatcher ? watcherKey(selectedWatcher) : null;
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 px-3 py-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
          <span className="relative flex size-5 items-center justify-center rounded-md border border-info/35 bg-info/14 text-info-foreground dark:bg-info/20">
            <ActivityIcon className="size-3" />
          </span>
          <T>Live Cerno Watchers</T>
          <span
            className={`rounded-full px-1.5 py-px font-mono text-3xs font-medium tabular-nums ${
              watchers.length > 0
                ? "bg-info/12 text-info-foreground dark:bg-info/20"
                : "bg-muted/70 text-muted-foreground"
            }`}
          >
            {watchers.length}
          </span>
        </div>
        <Button size="xs" variant="ghost" onClick={onRefresh} disabled={loading}>
          <RefreshCwIcon className={loading ? "size-3 animate-spin" : "size-3"} />
          <T>Refresh</T>
        </Button>
      </div>

      {watchers.length === 0 ? (
        <div className="flex items-center gap-2 px-3 py-4 text-xs text-muted-foreground">
          <RadarIcon aria-hidden className="size-4 shrink-0 text-muted-foreground/45" />
          <span>
            <T>No active cerno watchers detected on the selected environment.</T>
          </span>
        </div>
      ) : (
        <div className="divide-y divide-border/75">
          {watchers.map((entry) => {
            const { environmentId, job } = entry;
            const key = watcherKey(entry);
            const verdict = job.cerno;
            const isSelected = selectedKey === key;
            return (
              <div
                key={key}
                className={`flex flex-wrap items-center justify-between gap-2 border-l-2 px-3 py-2 text-xs transition-colors ${
                  isSelected
                    ? "border-l-info bg-info/6 dark:bg-info/10"
                    : "border-l-transparent hover:bg-muted/25"
                }`}
              >
                <button
                  type="button"
                  aria-expanded={isSelected}
                  onClick={() => onSelect(isSelected ? null : key)}
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-2 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span
                    aria-hidden
                    className={`size-1.5 shrink-0 animate-pulse rounded-full ${cernoDotClass(verdict?.tone)}`}
                  />
                  <span className="truncate font-medium text-foreground">{job.title}</span>
                  {verdict ? (
                    <Badge size="sm" variant={cernoBadgeVariant(verdict.tone)}>
                      {verdict.label ?? verdict.state}
                    </Badge>
                  ) : null}
                  {verdict?.hangLoop ? (
                    <Badge size="sm" variant="error">
                      {gt`Hang loop`}
                    </Badge>
                  ) : null}
                  {verdict?.needsInput ? (
                    <Badge size="sm" variant="warning">
                      {gt`Waiting for input`}
                    </Badge>
                  ) : null}
                  {verdict?.summary ? (
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {verdict.summary}
                    </span>
                  ) : null}
                </button>
                {job.binding.threadId ? (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => onOpenThread(environmentId, job.binding.threadId!)}
                  >
                    <T>Thread</T>
                    <ArrowUpRightIcon className="size-3" />
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {selectedWatcher ? (
        <div className="border-t border-border/75 bg-muted/45 p-3 dark:bg-code">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-foreground">
              {selectedWatcher.job.title}
            </span>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Close inspector`}
              onClick={() => onSelect(null)}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
          <ManagedJobInspector
            environmentId={selectedWatcher.environmentId}
            job={selectedWatcher.job}
            nowMs={nowMs}
            localHost={null}
            hosts={[]}
            cancelling={cancelling}
            onCancel={() => onCancel(selectedWatcher)}
            onOpenThread={(threadId) => onOpenThread(selectedWatcher.environmentId, threadId)}
          />
        </div>
      ) : null}
    </section>
  );
}
