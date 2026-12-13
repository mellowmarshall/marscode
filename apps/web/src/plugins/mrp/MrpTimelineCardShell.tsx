/** Collapsible header + body frame shared by every inline MRP timeline card. */
import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import type { MrpTimelineTarget } from "./mrpTimelineCommand";
import "./mrpSurface.css";

export const MRP_TIMELINE_CARD_CLASS =
  "overflow-hidden rounded-xl border border-border bg-card text-xs shadow-xs inset-shadow-2xs inset-shadow-foreground/8";
const MRP_VERB_LABEL: Record<MrpTimelineTarget["verb"], string> = {
  train: "mrp train",
  "watch-metrics": "mrp watch-metrics",
  card: "mrp card",
};

export function MrpTimelineIconBadge({ children }: { readonly children: ReactNode }) {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-info/35 bg-info/14 text-info-foreground dark:bg-info/20 [&_svg]:size-3">
      {children}
    </span>
  );
}

export function MrpVerbTag({ verb }: { readonly verb: MrpTimelineTarget["verb"] }) {
  return (
    <span className="shrink-0 rounded-sm bg-muted/60 px-1 py-px font-mono text-3xs whitespace-nowrap text-muted-foreground dark:bg-code">
      {MRP_VERB_LABEL[verb]}
    </span>
  );
}

export function MrpTimelineCardShell({
  icon,
  title,
  verb,
  badges,
  expanded,
  onToggle,
  testId,
  children,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly verb: MrpTimelineTarget["verb"];
  readonly badges?: ReactNode;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly testId: string;
  readonly children: ReactNode;
}) {
  return (
    <section
      data-testid={testId}
      data-devtools-surface=""
      data-mrp-surface=""
      className={MRP_TIMELINE_CARD_CLASS}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        data-testid={`${testId}-toggle`}
        className="flex w-full min-w-0 items-center gap-2 border-b border-border/70 px-3 py-2 text-left transition-colors hover:bg-muted/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <MrpTimelineIconBadge>{icon}</MrpTimelineIconBadge>
        <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
        <MrpVerbTag verb={verb} />
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {badges}
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
          />
        </span>
      </button>
      <div className="space-y-2 px-3 py-2.5">{children}</div>
    </section>
  );
}
