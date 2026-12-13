/** Collapsible header + body frame shared by every inline MRP timeline card. */
import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "../../components/ui/badge";
import { cn } from "../../lib/utils";
import type { MrpTimelineTarget } from "./mrpTimelineCommand";

export const MRP_TIMELINE_CARD_CLASS =
  "rounded-lg border border-border bg-card/80 text-xs shadow-xs";
export const MRP_VERB_LABEL: Record<MrpTimelineTarget["verb"], string> = {
  train: "mrp train",
  "watch-metrics": "mrp watch-metrics",
  card: "mrp card",
};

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
    <section data-testid={testId} className={MRP_TIMELINE_CARD_CLASS}>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        data-testid={`${testId}-toggle`}
        className="flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left"
      >
        <ChevronRightIcon
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform",
            expanded && "rotate-90",
          )}
        />
        <span className="shrink-0 text-muted-foreground [&_svg]:size-3.5">{icon}</span>
        <span className="min-w-0 truncate font-mono font-medium text-foreground">{title}</span>
        <Badge size="sm" variant="outline" className="shrink-0">
          {MRP_VERB_LABEL[verb]}
        </Badge>
        {badges}
      </button>
      <div className="space-y-2 border-t border-border/60 px-2.5 py-2">{children}</div>
    </section>
  );
}
