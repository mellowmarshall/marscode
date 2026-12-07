/** Proportional stacked severity bar and compact severity chips for review finding counts. */
import { T, useGT } from "gt-react";

import type { ReviewStatsGroupRow } from "./devtoolsReviewStatsTypes";

export type UsageSeverityCounts = Pick<
  ReviewStatsGroupRow,
  "breaking" | "critical" | "high" | "medium" | "low"
>;

type SeverityKey = keyof UsageSeverityCounts;

const SEVERITY_ORDER: ReadonlyArray<SeverityKey> = [
  "breaking",
  "critical",
  "high",
  "medium",
  "low",
];

const SEVERITY_SEGMENT_CLASS: Record<SeverityKey, string> = {
  breaking: "bg-destructive",
  critical: "bg-destructive/60",
  high: "bg-warning",
  medium: "bg-info/70",
  low: "bg-muted-foreground/40",
};

const SEVERITY_CHIP_CLASS: Record<SeverityKey, string> = {
  breaking: "bg-destructive/16 text-destructive-foreground dark:bg-destructive/26",
  critical: "bg-destructive/12 text-destructive-foreground dark:bg-destructive/18",
  high: "bg-warning/16 text-warning-foreground dark:bg-warning/24",
  medium: "bg-info/14 text-info-foreground dark:bg-info/20",
  low: "bg-muted/80 text-muted-foreground dark:bg-code",
};

function useSeverityLabels(): Record<
  SeverityKey,
  { readonly short: string; readonly full: string }
> {
  const gt = useGT();
  return {
    breaking: {
      short: gt("B", { $context: "abbreviation of Breaking severity" }),
      full: gt("Breaking"),
    },
    critical: {
      short: gt("C", { $context: "abbreviation of Critical severity" }),
      full: gt("Critical"),
    },
    high: { short: gt("H", { $context: "abbreviation of High severity" }), full: gt("High") },
    medium: { short: gt("M", { $context: "abbreviation of Medium severity" }), full: gt("Medium") },
    low: { short: gt("L", { $context: "abbreviation of Low severity" }), full: gt("Low") },
  };
}

export function UsageSeverityBar({ counts }: { readonly counts: UsageSeverityCounts }) {
  const gt = useGT();
  const labels = useSeverityLabels();
  const present = SEVERITY_ORDER.filter((key) => counts[key] > 0);
  const sum = present.reduce((acc, key) => acc + counts[key], 0);
  return (
    <div
      role="img"
      aria-label={
        sum > 0
          ? present.map((key) => `${labels[key].full} ${counts[key]}`).join(", ")
          : gt("No findings")
      }
      className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-muted/80 dark:bg-code"
    >
      {present.map((key) => (
        <span
          key={key}
          className={`h-full min-w-1 transition-[flex-grow] duration-500 ${SEVERITY_SEGMENT_CLASS[key]}`}
          style={{ flexGrow: counts[key], flexBasis: 0 }}
        />
      ))}
    </div>
  );
}

export function UsageSeverityChips({ counts }: { readonly counts: UsageSeverityCounts }) {
  const labels = useSeverityLabels();
  const present = SEVERITY_ORDER.filter((key) => counts[key] > 0);
  if (present.length === 0) {
    return (
      <span className="text-3xs text-muted-foreground/70">
        <T>No findings</T>
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-1">
      {present.map((key) => (
        <span
          key={key}
          className={`inline-flex items-center gap-1 rounded-sm px-1 py-px font-mono text-3xs font-medium tabular-nums ${SEVERITY_CHIP_CLASS[key]}`}
        >
          <span aria-hidden className="opacity-75">
            {labels[key].short}
          </span>
          <span className="sr-only">{labels[key].full}</span>
          <span>{counts[key]}</span>
        </span>
      ))}
    </span>
  );
}
