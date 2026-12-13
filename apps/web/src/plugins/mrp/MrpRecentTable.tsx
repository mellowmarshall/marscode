/** Compact table of the most recent steps for the selected MRP metrics. */
import { useGT, useMessages } from "gt-react";

import { formatMetricValue } from "./mrpChartMath";
import { metricLabel } from "./mrpMetricLabels";
import type { MrpMetricPoint } from "./mrpTypes";

export function MrpRecentTable({
  points,
  metrics,
  rows = 10,
}: {
  readonly points: ReadonlyArray<MrpMetricPoint>;
  readonly metrics: ReadonlyArray<string>;
  readonly rows?: number;
}) {
  const gt = useGT();
  const messages = useMessages();
  const seen = new Map<number, number>();
  const recent = points
    .slice(-rows)
    .map((point) => {
      const nth = (seen.get(point.step) ?? 0) + 1;
      seen.set(point.step, nth);
      return { point, key: `${point.step}#${nth}` };
    })
    .toReversed();
  if (recent.length === 0 || metrics.length === 0) return null;
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
      <div className="overflow-x-auto">
        <table data-testid="mrp-recent-table" className="w-full font-mono text-2xs tabular-nums">
          <caption className="sr-only">{gt`Recent steps`}</caption>
          <thead>
            <tr className="border-b border-border/75 bg-muted/60 text-left font-mono text-3xs tracking-wider text-muted-foreground uppercase dark:bg-code">
              <th scope="col" className="px-2.5 py-1.5 font-medium">
                {gt`step`}
              </th>
              {metrics.map((key) => (
                <th
                  key={key}
                  scope="col"
                  className="px-2.5 py-1.5 text-right font-medium whitespace-nowrap"
                >
                  {metricLabel(key, messages)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {recent.map(({ point, key: rowKey }) => (
              <tr
                key={rowKey}
                className="border-b border-border/40 transition-colors last:border-b-0 hover:bg-muted/30"
              >
                <td className="px-2.5 py-1 text-muted-foreground">{point.step}</td>
                {metrics.map((key) => (
                  <td key={key} className="px-2.5 py-1 text-right text-foreground">
                    {formatMetricValue(point.metrics[key])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
