import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";
import { SearchXIcon, ShieldAlertIcon } from "lucide-react";

import { Badge } from "../../components/ui/badge";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import type { CernoStatsPayload } from "../../devtools/devtoolsReviewStatsTypes";
import { formatBinaryBytes } from "../../lib/formatBytes";
import { formatDayAwareTimestamp } from "../../timestampFormat";

export type CernoOutcomeFilter = "all" | "PASS" | "FAIL" | "disagreement";

const SURFACE =
  "overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8";
const TABLE_HEAD =
  "border-y border-border/75 bg-muted/60 text-left font-mono text-3xs tracking-wider uppercase text-muted-foreground dark:bg-code";
const QUIET = "text-muted-foreground/40";

export function CernoFindingsTables({
  cerno,
  mergedSourceCount,
  hostFilter,
  harnessFilter,
  outcomeFilter,
  hostOptions,
  harnessOptions,
  filteredFindings,
  timestampFormat,
  onHostFilterChange,
  onHarnessFilterChange,
  onOutcomeFilterChange,
}: {
  readonly cerno: CernoStatsPayload | null;
  readonly mergedSourceCount: number;
  readonly hostFilter: string;
  readonly harnessFilter: string;
  readonly outcomeFilter: CernoOutcomeFilter;
  readonly hostOptions: ReadonlyArray<string>;
  readonly harnessOptions: ReadonlyArray<string>;
  readonly filteredFindings: CernoStatsPayload["recentFindings"];
  readonly timestampFormat: TimestampFormat;
  readonly onHostFilterChange: (value: string) => void;
  readonly onHarnessFilterChange: (value: string) => void;
  readonly onOutcomeFilterChange: (value: CernoOutcomeFilter) => void;
}) {
  const gt = useGT();

  return (
    <section className={SURFACE}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
          <span className="flex size-5 items-center justify-center rounded-md border border-warning/35 bg-warning/14 text-warning-foreground dark:bg-warning/20">
            <ShieldAlertIcon className="size-3" />
          </span>
          <T>Finished Captures</T>
          {mergedSourceCount <= 1 && cerno?.host ? (
            <Badge size="sm" variant="secondary">
              {cerno.host}
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Select value={hostFilter} onValueChange={(v) => v && onHostFilterChange(v)}>
            <SelectTrigger className="w-auto min-w-36" size="sm" aria-label={gt`Filter by host`}>
              <SelectValue>{hostFilter === "all" ? gt`All hosts` : hostFilter}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">{gt`All hosts`}</SelectItem>
              {hostOptions.map((host) => (
                <SelectItem key={host} value={host}>
                  {host}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <Select value={harnessFilter} onValueChange={(v) => v && onHarnessFilterChange(v)}>
            <SelectTrigger className="w-auto min-w-36" size="sm" aria-label={gt`Filter by harness`}>
              <SelectValue>
                {harnessFilter === "all" ? gt`All harnesses` : harnessFilter}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">{gt`All harnesses`}</SelectItem>
              {harnessOptions.map((harness) => (
                <SelectItem key={harness} value={harness}>
                  {harness}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>

          <Select
            value={outcomeFilter}
            onValueChange={(v) => {
              if (v === "all" || v === "PASS" || v === "FAIL" || v === "disagreement") {
                onOutcomeFilterChange(v);
              }
            }}
          >
            <SelectTrigger className="w-auto min-w-36" size="sm" aria-label={gt`Filter by outcome`}>
              <SelectValue>
                {outcomeFilter === "all"
                  ? gt`All outcomes`
                  : outcomeFilter === "disagreement"
                    ? gt`Disagreements`
                    : outcomeFilter}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">{gt`All outcomes`}</SelectItem>
              <SelectItem value="PASS">{gt`PASS`}</SelectItem>
              <SelectItem value="FAIL">{gt`FAIL`}</SelectItem>
              <SelectItem value="disagreement">{gt`Disagreements`}</SelectItem>
            </SelectPopup>
          </Select>
        </div>
      </div>

      {cerno && !cerno.enabled ? (
        <p className="border-t border-border/50 px-3 py-4 text-xs text-muted-foreground">
          <T>
            No Cerno capture index detected on the selected environment
            (~/.config/cerno/telemetry.json).
          </T>
        </p>
      ) : null}

      {cerno && cerno.byHarness.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className={TABLE_HEAD}>
                <th className="px-3 py-1.5 font-medium">{gt`Harness`}</th>
                <th className="px-2 py-1.5 text-right font-medium">{gt`Captures`}</th>
                <th className="px-2 py-1.5 text-right font-medium">{gt`Pass`}</th>
                <th className="px-2 py-1.5 text-right font-medium">{gt`Fail`}</th>
                <th className="px-2 py-1.5 text-right font-medium">{gt`Alerts`}</th>
                <th className="px-2 py-1.5 text-right font-medium">{gt`Disagree`}</th>
                <th className="px-3 py-1.5 text-right font-medium">{gt`Bytes`}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/75 font-mono tabular-nums">
              {cerno.byHarness.map((row) => (
                <tr key={row.key} className="transition-colors hover:bg-muted/20">
                  <td className="px-3 py-1.5 font-sans font-medium">{row.key}</td>
                  <td className="px-2 py-1.5 text-right">{row.captures}</td>
                  <td
                    className={`px-2 py-1.5 text-right ${row.pass ? "text-success-foreground" : QUIET}`}
                  >
                    {row.pass}
                  </td>
                  <td
                    className={`px-2 py-1.5 text-right ${row.fail ? "text-destructive-foreground" : QUIET}`}
                  >
                    {row.fail}
                  </td>
                  <td
                    className={`px-2 py-1.5 text-right ${row.alerts ? "text-warning-foreground" : QUIET}`}
                  >
                    {row.alerts}
                  </td>
                  <td
                    className={`px-2 py-1.5 text-right ${row.disagreements ? "text-destructive-foreground" : QUIET}`}
                  >
                    {row.disagreements}
                  </td>
                  <td className="px-3 py-1.5 text-right text-muted-foreground">
                    {formatBinaryBytes(row.streamBytes)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {filteredFindings.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className={TABLE_HEAD}>
                <th className="px-3 py-1.5 font-medium">{gt`Outcome`}</th>
                <th className="px-2 py-1.5 font-medium">{gt`Host`}</th>
                <th className="px-2 py-1.5 font-medium">{gt`Harness`}</th>
                <th className="px-2 py-1.5 font-medium">{gt`Mode`}</th>
                <th className="px-2 py-1.5 text-right font-medium">{gt`Alerts`}</th>
                <th className="px-3 py-1.5 text-right font-medium">{gt`Time`}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/75 font-mono text-3xs tabular-nums">
              {filteredFindings.slice(0, 50).map((f) => (
                <tr key={f.sourceId} className="transition-colors hover:bg-muted/20">
                  <td className="px-3 py-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge size="sm" variant={f.finalOutcome === "FAIL" ? "error" : "success"}>
                        {f.finalOutcome}
                      </Badge>
                      {f.disagreement ? (
                        <Badge size="sm" variant="warning">
                          {gt`disagreed (${{ raw: f.rawOutcome }})`}
                        </Badge>
                      ) : null}
                    </div>
                  </td>
                  <td className="px-2 py-1.5 text-muted-foreground">{f.host}</td>
                  <td className="px-2 py-1.5 text-foreground">{f.harness}</td>
                  <td className="px-2 py-1.5 text-muted-foreground">{f.mode}</td>
                  <td
                    className={`px-2 py-1.5 text-right ${f.alerts > 0 ? "text-warning-foreground" : QUIET}`}
                  >
                    {f.alerts > 0 ? f.alerts : "-"}
                  </td>
                  <td className="px-3 py-1.5 text-right text-muted-foreground">
                    {formatDayAwareTimestamp(f.timestampUtc, timestampFormat) || f.timestampUtc}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : cerno?.enabled ? (
        <div className="flex items-center gap-2 border-t border-border/50 px-3 py-4 text-xs text-muted-foreground">
          <SearchXIcon aria-hidden className="size-4 shrink-0 text-muted-foreground/45" />
          <span>
            <T>No recent findings match the current filters.</T>
          </span>
        </div>
      ) : null}
    </section>
  );
}
