/** "Cards" view of the MRP thread panel: the selected run's manifest cards and the workspace's card JSON files. */
import { useGT } from "gt-react";
import { useState } from "react";

import { Badge } from "../../components/ui/badge";
import { cn } from "../../lib/utils";
import type { MrpClient } from "./mrpClient";
import { MrpJsonCard } from "./MrpJsonCard";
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
    <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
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
        "rounded-md border px-3 py-2 text-xs",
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
      className="flex flex-col gap-1 rounded-lg border border-border/80 bg-muted/30 px-2.5 py-2"
    >
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-2xs">
        {items.map(([label, value]) => (
          <span key={label} className="min-w-0 truncate">
            <span className="text-muted-foreground">{label} </span>
            <span className="text-foreground">{value}</span>
          </span>
        ))}
      </div>
      {meta.command ? (
        <code className="truncate font-mono text-2xs text-muted-foreground">$ {meta.command}</code>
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
        <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
          <span>
            {gt`total`} <b className="text-foreground">{formatParamCount(params.total)}</b>
          </span>
          <span>
            {gt`non-embedding`}{" "}
            <b className="text-foreground">{formatParamCount(params.nonembed)}</b>
          </span>
          <span>
            {gt`embeddings`}{" "}
            <b className="text-foreground">{formatParamCount(params.embeddings)}</b>
          </span>
        </div>
        {components.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {components.map(([name, count]) => (
              <li
                key={name}
                className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)_auto] items-center gap-2"
              >
                <span className="truncate text-muted-foreground">{name}</span>
                <span className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <span
                    className="block h-full rounded-full bg-info/70"
                    style={{ width: `${max > 0 ? (count / max) * 100 : 0}%` }}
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
  return (
    <div className="flex flex-col gap-2">
      {data.meta ? <MetaStrip meta={data.meta} /> : null}
      {Object.keys(data.cardIds).length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {Object.entries(data.cardIds).map(([key, value]) => (
            <Badge key={key} size="sm" variant="outline">
              {key}: {value}
            </Badge>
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
          subtitle={data.cardIds[`${name}_card_id`] ?? null}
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
        className="flex max-h-48 flex-col gap-0.5 overflow-y-auto"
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
                "flex w-full min-w-0 items-baseline gap-2 rounded-md px-2 py-1 text-left text-xs",
                card.id === selected?.id ? "bg-info/8 text-foreground" : "hover:bg-muted/40",
              )}
            >
              <span className="shrink-0 font-mono font-medium">{card.name}</span>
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
  const runCards = useMrpRunCards(client, runId, true);
  const workspaceCards = useMrpWorkspaceCards(client, true);
  return (
    <div className="flex flex-col gap-4" data-testid="mrp-cards-viewer">
      <section className="flex flex-col gap-2" aria-label={gt`Run cards`}>
        <SectionHeading>
          {run ? gt`Run cards · ${{ name: run.name }}` : gt`Run cards`}
        </SectionHeading>
        {runId === null ? (
          <Notice>{gt`Select a training run to see its cards.`}</Notice>
        ) : runCards.error ? (
          <Notice tone="error">{runCards.error}</Notice>
        ) : runCards.data ? (
          <RunCards data={runCards.data} />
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
