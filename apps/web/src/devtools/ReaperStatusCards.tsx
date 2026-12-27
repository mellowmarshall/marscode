/** Host disk mount bars and live Reaper & Worktree Sweep summary cards inside `FleetReaperTab`. */
import type { ReactNode } from "react";
import { T, Var, useGT } from "gt-react";
import { CopyIcon, HardDriveIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Button } from "../components/ui/button";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { useClientSettings } from "../hooks/useSettings";
import { formatBinaryBytes } from "../lib/formatBytes";
import { formatDayAwareTimestamp } from "../timestampFormat";
import type { ReaperCargoResult, ReaperStatus, StorageScanPayload } from "./devtoolsReaperTypes";
import type { ConsoleActionFeedback } from "./devtoolsStore";

const CARD =
  "overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8";
const CARD_HEADER =
  "flex min-h-10 items-center justify-between gap-2 border-b border-border/75 px-3 py-1.5 text-xs font-semibold tracking-tight text-foreground";
const NUMERAL = "font-mono text-lg font-semibold tracking-tight text-foreground tabular-nums";

function ReaperMetricTile({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1 px-3 py-2.5">
      <div className="text-3xs font-medium tracking-wider text-muted-foreground uppercase">
        {label}
      </div>
      <div className="text-2xs leading-tight text-muted-foreground">{children}</div>
    </div>
  );
}

function mountTone(usedPct: number): "bad" | "warn" | "ok" {
  if (usedPct >= 95) return "bad";
  return usedPct >= 80 ? "warn" : "ok";
}

export function ReaperStatusCards({
  scan,
  reaper,
  cargoDry,
  mergedWorktreesCount,
  onFeedback,
}: {
  readonly scan: StorageScanPayload | null;
  readonly reaper: ReaperStatus | null;
  readonly cargoDry: ReaperCargoResult | null;
  readonly mergedWorktreesCount: number;
  readonly onFeedback: (fb: ConsoleActionFeedback) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const mounts = Array.isArray(scan?.hostScan?.mounts) ? scan.hostScan.mounts : [];
  const staleTmp = reaper?.stale_tmp;
  const protectedSummary = reaper?.protected;
  const cargoLastRun = reaper?.cargo_last_run?.last_run;
  const dash = <span className={NUMERAL}>-</span>;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <section className={CARD}>
        <div className={CARD_HEADER}>
          <T>Host Mounts</T>
          {scan?.hostScan?.scanned_at ? (
            <span className="rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-3xs font-normal text-muted-foreground tabular-nums dark:bg-code">
              {formatDayAwareTimestamp(scan.hostScan.scanned_at, timestampFormat) ||
                scan.hostScan.scanned_at}
            </span>
          ) : null}
        </div>
        {mounts.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 px-4 py-7 text-center text-xs text-muted-foreground">
            <span className="flex size-9 items-center justify-center rounded-full border border-border/60 bg-muted/30 text-muted-foreground/70">
              <HardDriveIcon className="size-4" />
            </span>
            <T>No storage scan snapshot recorded yet. Click Refresh scan above.</T>
          </div>
        ) : (
          <div className="divide-y divide-border/75">
            {mounts.map((m) => {
              const usedPct =
                typeof m.used_pct === "number" && Number.isFinite(m.used_pct) ? m.used_pct : 0;
              const tone = mountTone(usedPct);
              return (
                <div key={m.mount} className="space-y-1.5 px-3 py-2.5">
                  <div className="flex items-baseline justify-between gap-3 font-mono tabular-nums">
                    <span className="min-w-0 truncate text-xs font-medium text-foreground">
                      {m.mount}
                    </span>
                    <span className="flex shrink-0 items-baseline gap-2">
                      <span className="text-2xs text-muted-foreground">
                        {gt`${{ free: formatBinaryBytes(m.avail_bytes) }} free`}
                      </span>
                      <span
                        className={cn(
                          "text-sm font-semibold",
                          tone === "bad"
                            ? "text-destructive-foreground"
                            : tone === "warn"
                              ? "text-warning-foreground"
                              : "text-foreground",
                        )}
                      >
                        {`${usedPct.toFixed(1)}%`}
                      </span>
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/80 dark:bg-code">
                    <div
                      className={cn(
                        "h-full rounded-full bg-linear-to-r transition-[width] duration-500 ease-out motion-reduce:transition-none",
                        tone === "bad"
                          ? "from-destructive/55 to-destructive"
                          : tone === "warn"
                            ? "from-warning/55 to-warning"
                            : "from-info/45 to-info",
                      )}
                      style={{ width: `${Math.max(0, Math.min(100, usedPct))}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className={CARD}>
        <div className={CARD_HEADER}>
          <T>Reaper & Worktree Sweep</T>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              void writeTextToClipboard("ship-queue sweep --dry-run").catch(() => undefined);
              onFeedback({ tone: "ok", text: gt`Copied: ship-queue sweep --dry-run` });
            }}
          >
            <CopyIcon />
            <T>Copy sweep</T>
          </Button>
        </div>
        <div className="grid grid-cols-2 *:border-border/75 [&>*:nth-child(even)]:border-l [&>*:nth-child(n+3)]:border-t">
          <ReaperMetricTile label={gt`Stale tmp`}>
            {staleTmp ? (
              <T>
                <span className={NUMERAL}>
                  <Var>{staleTmp.dirs ?? 0}</Var>
                </span>{" "}
                dirs ·{" "}
                <span className={NUMERAL}>
                  <Var>{staleTmp.files ?? 0}</Var>
                </span>{" "}
                files
              </T>
            ) : (
              dash
            )}
          </ReaperMetricTile>
          <ReaperMetricTile label={gt`Protected active`}>
            {protectedSummary ? (
              <T>
                <span className={NUMERAL}>
                  <Var>{protectedSummary.sessions ?? 0}</Var>
                </span>{" "}
                sessions ·{" "}
                <span className={NUMERAL}>
                  <Var>{protectedSummary.worktrees ?? 0}</Var>
                </span>{" "}
                worktrees
              </T>
            ) : (
              dash
            )}
          </ReaperMetricTile>
          <ReaperMetricTile
            label={
              reaper?.worktree_sweep?.last_run
                ? gt`Last worktree sweep`
                : gt`Merged worktrees to sweep`
            }
          >
            {reaper?.worktree_sweep?.last_run ? (
              reaper.worktree_sweep.ok === false ? (
                <span className="font-mono text-xs font-medium text-destructive-foreground">
                  <T>Failed</T>
                </span>
              ) : (
                <T>
                  <span className={NUMERAL}>
                    <Var>{reaper.worktree_sweep.swept + reaper.worktree_sweep.archived}</Var>
                  </span>{" "}
                  cleaned ·{" "}
                  <span className={NUMERAL}>
                    <Var>{reaper.worktree_sweep.kept}</Var>
                  </span>{" "}
                  kept
                </T>
              )
            ) : (
              <span className={NUMERAL}>{mergedWorktreesCount}</span>
            )}
          </ReaperMetricTile>
          <ReaperMetricTile label={gt`Cargo reclaimable`}>
            {cargoDry ? (
              <span className={NUMERAL}>
                {formatBinaryBytes(
                  (cargoDry.removed_bytes ?? 0) + (cargoDry.incremental_bytes ?? 0),
                )}
              </span>
            ) : cargoLastRun ? (
              <span className="font-mono text-xs text-foreground tabular-nums">
                {gt`last run ${{ ts: formatDayAwareTimestamp(cargoLastRun, timestampFormat) || cargoLastRun }}`}
              </span>
            ) : (
              dash
            )}
          </ReaperMetricTile>
        </div>
      </section>
    </div>
  );
}
