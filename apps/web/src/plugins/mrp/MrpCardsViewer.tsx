/** "Cards" view of the MRP thread panel: the selected run's manifest cards and the workspace's card JSON files. */
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { TruncatedText } from "../../devtools/TruncatedText";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatShortTimestamp } from "../../timestampFormat";
import type { MrpClient } from "./mrpClient";
import { MrpJsonCard } from "./MrpJsonCard";
import {
  formatCompactProgress,
  formatMetricDisplay,
  headlineMetricKeys,
  metricLabel,
  stepProgressPercent,
} from "./mrpMetricLabels";
import { mrpCardIdEntries, mrpStatusFillClass, MrpStatusBadge } from "./MrpRunList";
import type {
  MrpParamCount,
  MrpRunCardsResponse,
  MrpRunMeta,
  MrpRunSummary,
  MrpTrainerStateSummary,
  MrpWorkspaceCard,
} from "./mrpTypes";
import { useMrpRunCards, useMrpWorkspaceCards } from "./useMrpCards";

function formatParamCount(value: number | null): string {
  if (value === null) return "-";
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(value);
}

function SectionHeading({ children }: { readonly children: string }) {
  return (
    <h3 className="text-3xs font-medium tracking-wider text-muted-foreground uppercase">
      {children}
    </h3>
  );
}

function Notice({
  children,
  tone = "muted",
}: {
  readonly children: string;
  readonly tone?: "muted" | "error";
}) {
  return (
    <p
      className={cn(
        "rounded-lg border px-3 py-2 text-xs",
        tone === "error"
          ? "border-destructive/30 bg-destructive/8 text-destructive-foreground"
          : "border-dashed border-border text-muted-foreground",
      )}
    >
      {children}
    </p>
  );
}

function MetaStrip({ meta }: { readonly meta: MrpRunMeta }) {
  const gt = useGT();
  const items: Array<readonly [string, string]> = [];
  if (meta.runId) items.push([gt`run`, meta.runId]);
  if (meta.createdUtc) items.push([gt`created`, meta.createdUtc]);
  if (meta.repoSha) {
    items.push([
      gt`repo`,
      `${meta.repoSha.slice(0, 10)}${meta.repoDirty ? ` (${gt`dirty`})` : ""}`,
    ]);
  }
  if (meta.initMode) items.push([gt`init`, meta.initMode]);
  if (meta.schemaVersion !== null) items.push([gt`schema`, String(meta.schemaVersion)]);
  if (meta.cardsFingerprint) items.push([gt`fingerprint`, meta.cardsFingerprint.slice(0, 16)]);
  if (items.length === 0 && !meta.command) return null;
  return (
    <div
      data-testid="mrp-run-meta"
      className="flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5 shadow-xs inset-shadow-2xs inset-shadow-foreground/8"
    >
      {items.length > 0 ? (
        <dl className="grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-x-4 gap-y-2">
          {items.map(([label, value]) => (
            <div key={label} className="flex min-w-0 flex-col gap-0.5">
              <dt className="text-3xs font-medium tracking-wider text-muted-foreground uppercase">
                {label}
              </dt>
              <dd className="min-w-0">
                <TruncatedText
                  as="span"
                  text={value}
                  className="block truncate font-mono text-2xs text-foreground"
                />
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {meta.command ? (
        <code className="truncate rounded-md bg-muted/50 px-2 py-1 font-mono text-2xs text-muted-foreground dark:bg-code">
          $ {meta.command}
        </code>
      ) : null}
    </div>
  );
}

function ParamCountCard({ params }: { readonly params: MrpParamCount }) {
  const gt = useGT();
  const components = Object.entries(params.byComponent).toSorted((a, b) => b[1] - a[1]);
  const max = components[0]?.[1] ?? 0;
  return (
    <MrpJsonCard
      title={gt`Parameter count`}
      subtitle={formatParamCount(params.total)}
      value={params}
      testId="mrp-card-params"
      defaultOpen
    >
      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-3 gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5 tabular-nums dark:bg-code/55">
          {(
            [
              [gt`total`, params.total],
              [gt`non-embedding`, params.nonembed],
              [gt`embeddings`, params.embeddings],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className="flex min-w-0 flex-col">
              <span className="truncate font-sans text-3xs text-muted-foreground">{label}</span>
              <span className="text-xs font-semibold text-foreground">
                {formatParamCount(value)}
              </span>
            </div>
          ))}
        </div>
        {components.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {components.map(([name, count], index) => (
              <li
                key={name}
                className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)_auto] items-center gap-2"
              >
                <span className="truncate text-muted-foreground">{name}</span>
                <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <span
                    className="block h-full rounded-full"
                    style={{
                      width: `${max > 0 ? (count / max) * 100 : 0}%`,
                      backgroundColor: `var(--mrp-series-${index % 6})`,
                    }}
                  />
                </span>
                <span className="tabular-nums">{formatParamCount(count)}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </MrpJsonCard>
  );
}

function trainerSubtitle(state: MrpTrainerStateSummary): string | null {
  if (state.globalStep === null) return null;
  return state.maxSteps !== null
    ? `${state.globalStep} / ${state.maxSteps}`
    : String(state.globalStep);
}

function RunCards({ data }: { readonly data: MrpRunCardsResponse }) {
  const gt = useGT();
  const cardEntries = Object.entries(data.cards);
  const empty =
    cardEntries.length === 0 &&
    !data.meta &&
    !data.paramCount &&
    !data.trainerState &&
    !data.optimizerAudit;
  if (empty)
    return (
      <Notice>{gt`This run has no run_manifest.json, param_count.json, or trainer_state.json yet.`}</Notice>
    );
  const cardIds = data.cardIds ?? {};
  return (
    <div className="flex flex-col gap-2">
      {data.meta ? <MetaStrip meta={data.meta} /> : null}
      {Object.keys(cardIds).length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {mrpCardIdEntries(cardIds).map(([label, value]) => (
            <span
              key={label}
              className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-border bg-muted/50 px-1.5 py-px font-mono text-3xs dark:bg-code"
            >
              <span className="text-muted-foreground">{label}</span>
              <span className="truncate text-foreground">{value}</span>
            </span>
          ))}
        </div>
      ) : null}
      {data.paramCount ? <ParamCountCard params={data.paramCount} /> : null}
      {data.trainerState ? (
        <MrpJsonCard
          title={gt`Trainer state`}
          subtitle={trainerSubtitle(data.trainerState)}
          value={data.trainerState}
          testId="mrp-card-trainer-state"
        />
      ) : null}
      {cardEntries.map(([name, value]) => (
        <MrpJsonCard
          key={name}
          title={name}
          subtitle={cardIds[`${name}_card_id`] ?? null}
          value={value}
          testId={`mrp-card-${name}`}
        />
      ))}
      {data.meta?.toolchain ? (
        <MrpJsonCard
          title={gt`Toolchain`}
          value={data.meta.toolchain}
          testId="mrp-card-toolchain"
        />
      ) : null}
      {data.optimizerAudit ? (
        <MrpJsonCard
          title="optimizer_audit"
          value={data.optimizerAudit}
          testId="mrp-card-optimizer-audit"
        />
      ) : null}
    </div>
  );
}

function WorkspaceCards({
  cards,
  truncated,
}: {
  readonly cards: ReadonlyArray<MrpWorkspaceCard>;
  readonly truncated: boolean;
}) {
  const gt = useGT();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = cards.find((c) => c.id === selectedId) ?? cards[0] ?? null;
  if (cards.length === 0) {
    return <Notice>{gt`No card JSON files found in cards/ or projects/<project>/cards/.`}</Notice>;
  }
  return (
    <div className="flex flex-col gap-2">
      <ul
        role="listbox"
        aria-label={gt`Workspace cards`}
        className="flex max-h-48 flex-col gap-0.5 overflow-y-auto rounded-xl border border-border bg-card p-1 shadow-xs inset-shadow-2xs inset-shadow-foreground/8"
      >
        {cards.map((card) => (
          <li key={card.id}>
            <button
              type="button"
              role="option"
              aria-selected={card.id === selected?.id}
              data-testid={`mrp-workspace-card-${card.name}`}
              onClick={() => setSelectedId(card.id)}
              className={cn(
                "flex w-full min-w-0 items-baseline gap-2 rounded-lg px-2 py-1 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                card.id === selected?.id
                  ? "bg-info/10 text-foreground shadow-xs"
                  : "hover:bg-muted/40",
              )}
            >
              <span className="shrink-0 font-medium">{card.name}</span>
              <span className="min-w-0 truncate text-2xs text-muted-foreground">
                {card.summary ?? card.relativePath}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {truncated ? <Notice>{gt`Showing the first ${{ n: cards.length }} cards.`}</Notice> : null}
      {selected ? (
        <MrpJsonCard
          key={selected.id}
          title={selected.name}
          subtitle={selected.relativePath}
          value={selected.data}
          testId="mrp-workspace-card-view"
          defaultOpen
        />
      ) : null}
    </div>
  );
}

function LiveProgressStrip({ run }: { readonly run: MrpRunSummary }) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const pct = stepProgressPercent(run.latestStep, run.totalSteps);
  const kpis = headlineMetricKeys(run.latestMetrics, 4);
  const updatedLabel = Number.isFinite(run.updatedAtMs)
    ? formatShortTimestamp(new Date(run.updatedAtMs).toISOString(), timestampFormat)
    : "";
  return (
    <div
      data-testid="mrp-cards-progress"
      className="flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5 shadow-xs inset-shadow-2xs inset-shadow-foreground/8"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <MrpStatusBadge status={run.status} />
          <span
            data-testid="mrp-cards-progress-step"
            className="font-mono text-xs font-medium tabular-nums text-foreground"
          >
            {gt`step ${{ step: formatCompactProgress(run.latestStep, run.totalSteps) }}`}
            {pct !== null ? ` (${pct.toFixed(1)}%)` : ""}
          </span>
        </div>
        {updatedLabel ? (
          <span className="font-mono text-3xs tabular-nums text-muted-foreground">
            {updatedLabel}
          </span>
        ) : null}
      </div>
      {pct !== null ? (
        <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={cn(
              "h-full rounded-full transition-[width] duration-500 ease-out",
              mrpStatusFillClass(run.status),
            )}
            style={{ width: `${pct}%` }}
          />
        </div>
      ) : null}
      {kpis.length > 0 ? (
        <dl className="grid grid-cols-2 gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5 sm:grid-cols-4 dark:bg-code/55">
          {kpis.map((key) => (
            <div key={key} className="min-w-0">
              <dt className="truncate text-3xs text-muted-foreground">
                {metricLabel(key, messages)}
              </dt>
              <dd className="truncate font-mono text-xs font-semibold tabular-nums text-foreground">
                {formatMetricDisplay(key, run.latestMetrics[key])}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}

export function MrpCardsViewer({
  client,
  runId,
  run,
}: {
  readonly client: MrpClient;
  readonly runId: string | null;
  readonly run: MrpRunSummary | null;
}) {
  const gt = useGT();
  const runCards = useMrpRunCards(client, runId, true, {
    pollMs: run?.status === "live" ? 10_000 : null,
  });
  const workspaceCards = useMrpWorkspaceCards(client, true);
  return (
    <div className="flex flex-col gap-4" data-testid="mrp-cards-viewer">
      <section className="flex flex-col gap-2" aria-label={gt`Run cards`}>
        <SectionHeading>
          {run ? gt`Run cards · ${{ name: run.name }}` : gt`Run cards`}
        </SectionHeading>
        {run ? <LiveProgressStrip run={run} /> : null}
        {runId === null ? (
          <Notice>{gt`Select a training run to see its cards.`}</Notice>
        ) : runCards.data ? (
          <>
            {runCards.error ? <Notice tone="error">{runCards.error}</Notice> : null}
            <RunCards data={runCards.data} />
          </>
        ) : runCards.error ? (
          <Notice tone="error">{runCards.error}</Notice>
        ) : (
          <Notice>{gt`Loading run cards…`}</Notice>
        )}
      </section>
      <section className="flex flex-col gap-2" aria-label={gt`Workspace cards`}>
        <SectionHeading>{gt`Workspace cards`}</SectionHeading>
        {workspaceCards.error ? (
          <Notice tone="error">{workspaceCards.error}</Notice>
        ) : workspaceCards.data ? (
          <WorkspaceCards
            cards={workspaceCards.data.cards}
            truncated={workspaceCards.data.truncated}
          />
        ) : (
          <Notice>{gt`Looking for workspace cards…`}</Notice>
        )}
      </section>
    </div>
  );
}
