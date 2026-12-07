/** Horizontal pass-rate meter toned by how healthy the rate is. */

function passRateFillClass(pct: number): string {
  if (pct >= 80) return "bg-linear-to-r from-success/60 to-success";
  if (pct >= 50) return "bg-linear-to-r from-warning/60 to-warning";
  return "bg-linear-to-r from-destructive/55 to-destructive";
}

export function passRateTextClass(pct: number): string {
  if (pct >= 80) return "text-success-foreground";
  if (pct >= 50) return "text-warning-foreground";
  return "text-destructive-foreground";
}

export function UsagePassRateBar({
  pct,
  className,
}: {
  readonly pct: number;
  readonly className?: string | undefined;
}) {
  const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  return (
    <span
      aria-hidden
      className={`inline-block overflow-hidden rounded-full bg-muted/80 align-middle dark:bg-code ${className ?? "h-1.5 w-full"}`}
    >
      <span
        className={`block h-full rounded-full transition-[width] duration-500 ${passRateFillClass(clamped)}`}
        style={{ width: `${clamped}%` }}
      />
    </span>
  );
}
