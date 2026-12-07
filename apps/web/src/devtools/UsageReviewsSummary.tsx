/** KPI summary cards above the Review & Ship stats table: reviews, findings, top submitter, top catcher. */
import type { ReactNode } from "react";
import { T, Var, useGT } from "gt-react";
import { AwardIcon, BugIcon } from "lucide-react";

import type {
  ReviewStatsGroupRow,
  ReviewStatsHighlight,
  ReviewStatsPayload,
} from "./devtoolsReviewStatsTypes";
import { passRateTextClass, UsagePassRateBar } from "./UsagePassRateBar";
import { UsageSeverityBar, UsageSeverityChips } from "./UsageSeverityBar";

const KPI_CARD =
  "rounded-xl border border-border bg-card p-3.5 shadow-xs inset-shadow-2xs inset-shadow-foreground/8";
const KPI_LABEL = "text-2xs font-medium text-muted-foreground";
const KPI_FIGURE = "font-mono text-2xl leading-none font-semibold tabular-nums text-foreground";

function HighlightCard({
  icon,
  iconClass,
  label,
  highlight,
  stat,
  empty,
}: {
  readonly icon: ReactNode;
  readonly iconClass: string;
  readonly label: ReactNode;
  readonly highlight: ReviewStatsHighlight | null;
  readonly stat: string | null;
  readonly empty: ReactNode;
}) {
  return (
    <div className={`${KPI_CARD} flex items-center gap-3`}>
      <span
        className={`flex size-9 shrink-0 items-center justify-center rounded-full border ${
          highlight ? iconClass : "border-border bg-muted/60 text-muted-foreground/75 dark:bg-code"
        }`}
      >
        {icon}
      </span>
      <div className="min-w-0 space-y-0.5">
        <div className={KPI_LABEL}>{label}</div>
        {highlight ? (
          <>
            <div className="text-sm leading-snug font-semibold text-foreground wrap-anywhere">
              {highlight.label}
            </div>
            <div className="font-mono text-3xs text-muted-foreground tabular-nums">{stat}</div>
          </>
        ) : (
          <div className="text-xs text-muted-foreground/70">{empty}</div>
        )}
      </div>
    </div>
  );
}

export function UsageReviewsSummary({
  totals,
  highlights,
  windowDays,
}: {
  readonly totals: ReviewStatsGroupRow;
  readonly highlights: ReviewStatsPayload["highlights"] | undefined;
  readonly windowDays: number;
}) {
  const gt = useGT();
  const submitter = highlights?.topBugSubmitter ?? null;
  const catcher = highlights?.topBugCatcher ?? null;
  const challenges = totals.challenges ?? 0;

  return (
    <div className="grid grid-cols-1 gap-3 @sm/reviews-panel:grid-cols-2 @3xl/reviews-panel:grid-cols-4">
      <div className={`${KPI_CARD} space-y-2.5`}>
        <div className={KPI_LABEL}>
          {windowDays === 0 ? (
            <T>Reviews (All)</T>
          ) : (
            <T>
              Reviews (<Var>{windowDays}</Var>d)
            </T>
          )}
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className={KPI_FIGURE}>{totals.reviews}</span>
          <span
            className={`font-mono text-2xs font-medium tabular-nums ${passRateTextClass(totals.passRatePct)}`}
          >
            <T>
              <Var>{totals.passRatePct.toFixed(1)}</Var>% pass
            </T>
          </span>
        </div>
        <UsagePassRateBar pct={totals.passRatePct} className="block h-1.5 w-full" />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-3xs text-muted-foreground tabular-nums">
          <span>
            <T>
              <Var>{totals.flagged}</Var> flagged
            </T>
          </span>
          {challenges > 0 ? (
            <>
              <span aria-hidden className="text-muted-foreground/50">
                ·
              </span>
              <span>
                <T>
                  <Var>{totals.overrides ?? 0}</Var> of <Var>{challenges}</Var> challenges
                  overridden
                </T>
              </span>
            </>
          ) : null}
        </div>
      </div>

      <div className={`${KPI_CARD} space-y-2.5`}>
        <div className={KPI_LABEL}>
          <T>Findings</T>
        </div>
        <div className={KPI_FIGURE}>{totals.total}</div>
        <UsageSeverityBar counts={totals} />
        <UsageSeverityChips counts={totals} />
      </div>

      <HighlightCard
        icon={<BugIcon className="size-4" />}
        iconClass="border-destructive/35 bg-destructive/14 text-destructive-foreground dark:bg-destructive/22"
        label={<T>Top bug submitter</T>}
        highlight={submitter}
        stat={
          submitter
            ? gt("{issues} issues ({avg}/rev)", {
                issues: submitter.totalIssues,
                avg: submitter.avgIssues,
              })
            : null
        }
        empty={<T>No flagged submissions in this window</T>}
      />

      <HighlightCard
        icon={<AwardIcon className="size-4" />}
        iconClass="border-success/35 bg-success/14 text-success-foreground dark:bg-success/22"
        label={<T>Top bug catcher</T>}
        highlight={catcher}
        stat={
          catcher
            ? gt("{issues} caught ({avg}/rev)", {
                issues: catcher.totalIssues,
                avg: catcher.avgIssues,
              })
            : null
        }
        empty={<T>No findings caught in this window</T>}
      />
    </div>
  );
}
