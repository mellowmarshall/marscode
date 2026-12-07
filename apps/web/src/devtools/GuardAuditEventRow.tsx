/** One Guard Audit event: semantic status bar, event and guard chips, headline, and command block. */
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { Badge } from "../components/ui/badge";
import {
  auditEventBadgeVariant,
  auditEventDisplayLabel,
  auditSourceDisplayLabel,
  type GuardAuditEntry,
} from "./guardAuditTypes";

const STATUS_BAR: Record<ReturnType<typeof auditEventBadgeVariant>, string> = {
  success: "before:bg-success",
  warning: "before:bg-warning",
  error: "before:bg-destructive",
  info: "before:bg-info",
  secondary: "before:bg-muted-foreground/45",
  outline: "before:bg-border",
};

export function GuardAuditEventRow({
  entry,
  timestampLabel,
}: {
  readonly entry: GuardAuditEntry;
  readonly timestampLabel: string;
}) {
  const gt = useGT();
  const variant = auditEventBadgeVariant(entry);
  const headline = entry.unparsed
    ? gt("Unparsed audit entry")
    : entry.summary || entry.reason || entry.refusal || "";
  const commandText =
    Array.isArray(entry.command) && entry.command.length > 0 ? entry.command.join(" ") : "";
  const sourceLabel = auditSourceDisplayLabel(entry.source);

  return (
    <div
      data-audit-row=""
      className={cn(
        "relative flex flex-col gap-1.5 py-2.5 pr-3.5 pl-5 text-xs transition-colors duration-150 before:absolute before:inset-y-2.5 before:left-2 before:w-0.5 before:rounded-full hover:bg-muted/25",
        STATUS_BAR[variant],
      )}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <Badge size="sm" variant={variant}>
            <span className="font-mono">{auditEventDisplayLabel(entry)}</span>
          </Badge>
          <span className="font-mono text-2xs font-medium text-foreground">
            {entry.guard ?? "guard"}
          </span>
          {headline ? <span className="text-foreground/90 wrap-anywhere">{headline}</span> : null}
        </div>
        {timestampLabel ? (
          <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
            {timestampLabel}
          </span>
        ) : null}
      </div>
      {sourceLabel || entry.thread_id ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-3xs text-muted-foreground">
          {sourceLabel ? <span>{sourceLabel}</span> : null}
          {sourceLabel && entry.thread_id ? <span aria-hidden>·</span> : null}
          {entry.thread_id ? <span>thread:{entry.thread_id.slice(0, 12)}</span> : null}
        </div>
      ) : null}
      {commandText && commandText !== headline ? (
        <div className="flex min-w-0 items-baseline gap-2 rounded-md border border-border/60 bg-muted/60 px-2.5 py-1.5 font-mono text-2xs text-foreground/90 dark:bg-code">
          <span aria-hidden className="text-muted-foreground select-none">
            $
          </span>
          <span className="min-w-0 truncate">{commandText}</span>
        </div>
      ) : null}
    </div>
  );
}
