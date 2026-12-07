/** Guard Audit KPI tiles (click to filter the event list) and the top-guards quick search row. */
import { T, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import type { AuditFilterKind, GuardAuditStats } from "./guardAuditTypes";

type StatTone = "success" | "warning" | "error" | "info" | "muted";

const TONE_DOT: Record<StatTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  error: "bg-destructive",
  info: "bg-info",
  muted: "bg-muted-foreground/50",
};

const TONE_NUMERAL: Record<StatTone, string> = {
  success: "text-success-foreground",
  warning: "text-warning-foreground",
  error: "text-destructive-foreground",
  info: "text-info-foreground",
  muted: "text-foreground",
};

const TONE_SELECTED: Record<StatTone, string> = {
  success: "bg-success/14 after:bg-success",
  warning: "bg-warning/14 after:bg-warning",
  error: "bg-destructive/14 after:bg-destructive",
  info: "bg-info/14 after:bg-info",
  muted: "bg-muted/60 after:bg-muted-foreground",
};

const TILE = "relative flex min-w-0 flex-col items-start gap-1.5 bg-card px-3.5 py-2.5 text-left";
const SELECTED_BAR = "after:absolute after:inset-x-0 after:bottom-0 after:h-0.5";

export function GuardAuditStatStrip({
  stats,
  activeGrantsCount,
  filter,
  activeGuardNeedle,
  onToggleFilter,
  onToggleGuard,
}: {
  readonly stats: GuardAuditStats;
  readonly activeGrantsCount: number;
  readonly filter: AuditFilterKind;
  readonly activeGuardNeedle: string;
  readonly onToggleFilter: (target: AuditFilterKind) => void;
  readonly onToggleGuard: (guard: string) => void;
}) {
  const gt = useGT();
  const tiles: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly count: number;
    readonly tone: StatTone;
    readonly targetFilter?: AuditFilterKind;
  }> = [
    {
      id: "approvals",
      label: gt("Approvals"),
      count: stats.approvals,
      tone: "success",
      targetFilter: "approvals",
    },
    {
      id: "overrides",
      label: gt("Overrides"),
      count: stats.overrides,
      tone: "warning",
      targetFilter: "overrides",
    },
    {
      id: "refusals",
      label: gt("Refusals"),
      count: stats.refusals,
      tone: "error",
      targetFilter: "refusals",
    },
    {
      id: "denials",
      label: gt("Denials"),
      count: stats.denials,
      tone: "error",
      targetFilter: "denials",
    },
    {
      id: "revocations",
      label: gt("Revocations"),
      count: stats.revocations,
      tone: "muted",
      targetFilter: "revocations",
    },
    { id: "active-grants", label: gt("Active Grants"), count: activeGrantsCount, tone: "info" },
  ];

  return (
    <div
      className="overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8"
      aria-label={gt("Guard audit statistics")}
    >
      <div className="grid grid-cols-2 gap-px bg-border sm:grid-cols-3 lg:grid-cols-6">
        {tiles.map((item) => {
          const body = (
            <>
              <span className="flex items-center gap-1.5 text-3xs font-medium tracking-wider text-muted-foreground uppercase">
                <span aria-hidden className={cn("size-1.5 rounded-full", TONE_DOT[item.tone])} />
                {item.label}
              </span>
              <span
                className={cn(
                  "font-mono text-xl leading-none font-semibold tracking-tight tabular-nums",
                  item.count > 0 ? TONE_NUMERAL[item.tone] : "text-muted-foreground/60",
                )}
              >
                {item.count}
              </span>
            </>
          );
          if (!item.targetFilter) {
            return (
              <div key={item.id} data-audit-stat={item.id} className={TILE}>
                {body}
              </div>
            );
          }
          const target = item.targetFilter;
          const selected = filter === target;
          return (
            <button
              key={item.id}
              type="button"
              data-audit-stat={item.id}
              aria-pressed={selected}
              className={cn(
                TILE,
                "cursor-pointer outline-none transition-[background-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                selected ? cn(SELECTED_BAR, TONE_SELECTED[item.tone]) : "hover:bg-muted/40",
              )}
              onClick={() => onToggleFilter(target)}
            >
              {body}
            </button>
          );
        })}
      </div>

      {stats.byGuard.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border/75 px-3.5 py-2">
          <span className="mr-1 text-3xs font-medium tracking-wider text-muted-foreground uppercase">
            <T>Top guards:</T>
          </span>
          {stats.byGuard.slice(0, 4).map((g) => {
            const active = activeGuardNeedle === g.guard.toLowerCase();
            return (
              <button
                key={g.guard}
                type="button"
                data-audit-top-guard={g.guard}
                aria-pressed={active}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-2xs outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  active
                    ? "border-info/50 bg-info/18 text-info-foreground"
                    : "border-border bg-muted/60 text-foreground/90 hover:border-border hover:bg-muted/80 dark:bg-code",
                )}
                onClick={() => onToggleGuard(g.guard)}
              >
                <span>{g.guard}</span>
                <span className="tabular-nums opacity-65">{g.count}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
