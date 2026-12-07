/** Compact 4-bar Cernibundus live health indicator shared by background jobs and Ship Queue views. */
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import type { JobCernoTone, JobCernoVerdict } from "./jobTypes";

const CERNO_BAR_HEIGHTS = ["h-1", "h-1.5", "h-2", "h-2.5"] as const;

function cernoToneBarClass(tone: JobCernoTone | undefined): string {
  switch (tone) {
    case "destructive":
      return "bg-destructive";
    case "warning":
      return "bg-warning";
    case "success":
      return "bg-success";
    case "neutral":
      return "bg-muted-foreground";
    default:
      return "bg-info";
  }
}

export function formatCernoAriaStatus(cerno: JobCernoVerdict | undefined): string | null {
  if (!cerno?.pips) return null;
  const pct =
    typeof cerno.confidence === "number" && Number.isFinite(cerno.confidence)
      ? `${Math.round(cerno.confidence * 100)}%`
      : null;
  if (cerno.label) return pct ? `${cerno.label} ${pct}` : cerno.label;
  return cerno.summary ?? null;
}

export function CernoSignalBars({ cerno }: { readonly cerno: JobCernoVerdict }) {
  const pips = cerno.pips ?? 2;
  const activeClass = cernoToneBarClass(cerno.tone);
  const pct =
    typeof cerno.confidence === "number" && Number.isFinite(cerno.confidence)
      ? `${Math.round(cerno.confidence * 100)}%`
      : null;
  const title = cerno.label
    ? pct
      ? `${cerno.label} (${pct})`
      : cerno.label
    : (cerno.summary ?? "cerno");
  const detail = cerno.summary && cerno.summary !== title ? `${title} · ${cerno.summary}` : title;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            data-testid="cerno-signal-bars"
            aria-hidden
            className="inline-flex h-2.5 shrink-0 items-end gap-0.5"
          >
            {CERNO_BAR_HEIGHTS.map((height, index) => (
              <span
                key={height}
                className={`${height} w-0.5 rounded-full transition-colors duration-300 ${
                  pips > index ? activeClass : "bg-muted-foreground/25"
                }`}
              />
            ))}
          </span>
        }
      />
      <TooltipPopup side="top" className="max-w-xs break-words">
        {detail}
      </TooltipPopup>
    </Tooltip>
  );
}
