/** Inline timeline card for `mrp card`: previews the matching workspace or run card JSON. */
import { useGT } from "gt-react";
import { LayersIcon, PanelRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import type { MrpPanelTarget } from "../../rightPanelStore";
import type { MrpClient } from "./mrpClient";
import { MrpJsonCard } from "./MrpJsonCard";
import { MrpTimelineCardShell } from "./MrpTimelineCardShell";
import type { MrpTimelineTarget } from "./mrpTimelineCommand";
import type { MrpRunSummary, MrpWorkspaceCard } from "./mrpTypes";
import { useMrpRunCards, useMrpWorkspaceCards } from "./useMrpCards";

interface CardPreview {
  readonly name: string;
  readonly subtitle: string | null;
  readonly value: unknown;
}

function stem(path: string): string {
  return path
    .slice(path.lastIndexOf("/") + 1)
    .replace(/\.json$/i, "")
    .toLowerCase();
}

function matchesHint(hint: string, ...candidates: ReadonlyArray<string>): boolean {
  const wanted = stem(hint);
  return candidates.some(
    (candidate) =>
      candidate === hint ||
      candidate.endsWith(`/${hint}`) ||
      stem(candidate) === wanted ||
      stem(candidate).replace(/_card$/, "") === wanted,
  );
}

function pickWorkspaceCard(
  cards: ReadonlyArray<MrpWorkspaceCard>,
  hint: string | null,
): MrpWorkspaceCard | null {
  if (hint === null) return cards[0] ?? null;
  return cards.find((card) => matchesHint(hint, card.id, card.name, card.relativePath)) ?? null;
}

function pickRunCard(
  cards: Readonly<Record<string, unknown>>,
  hint: string | null,
): CardPreview | null {
  const entries = Object.entries(cards);
  const match = hint === null ? entries[0] : entries.find(([name]) => matchesHint(hint, name));
  return match ? { name: match[0], subtitle: null, value: match[1] } : null;
}

export function MrpTimelineCardTarget({
  client,
  target,
  run,
  defaultExpanded,
  onOpen,
}: {
  readonly client: MrpClient;
  readonly target: MrpTimelineTarget;
  readonly run: MrpRunSummary | null;
  readonly defaultExpanded: boolean;
  readonly onOpen: (target: MrpPanelTarget) => void;
}) {
  const gt = useGT();
  const [expandedChoice, setExpandedChoice] = useState<boolean | null>(null);
  const expanded = expandedChoice ?? defaultExpanded;
  const workspace = useMrpWorkspaceCards(client, expanded);
  const workspaceCard = pickWorkspaceCard(workspace.data?.cards ?? [], target.cardHint);
  const needRunCards = expanded && !workspace.loading && workspaceCard === null && run !== null;
  const runCards = useMrpRunCards(client, run?.runId ?? null, needRunCards);
  const preview: CardPreview | null = workspaceCard
    ? { name: workspaceCard.name, subtitle: workspaceCard.relativePath, value: workspaceCard.data }
    : needRunCards && runCards.data
      ? pickRunCard(runCards.data.cards, target.cardHint)
      : null;
  const loading = workspace.loading || (needRunCards && runCards.loading);
  return (
    <MrpTimelineCardShell
      testId="mrp-timeline-card"
      icon={<LayersIcon />}
      title={preview?.name ?? target.cardHint ?? gt`MRP cards`}
      verb="card"
      expanded={expanded}
      onToggle={() => setExpandedChoice(!expanded)}
    >
      {expanded ? (
        preview ? (
          <MrpJsonCard
            title={preview.name}
            subtitle={preview.subtitle}
            value={preview.value}
            testId="mrp-timeline-card-preview"
            defaultOpen
          />
        ) : (
          <p className="rounded-md border border-dashed border-border px-2 py-3 text-center text-2xs text-muted-foreground">
            {loading ? gt`Loading cards…` : gt`No matching card found in this workspace.`}
          </p>
        )
      ) : null}
      <div className="flex flex-wrap items-center gap-1">
        <Button
          size="xs"
          variant="outline"
          data-testid="mrp-timeline-open-cards"
          onClick={() => onOpen({ ...(run ? { runId: run.runId } : {}), tab: "cards" })}
        >
          <PanelRightIcon />
          {gt`Open Cards in Sidebar`}
        </Button>
      </div>
    </MrpTimelineCardShell>
  );
}
