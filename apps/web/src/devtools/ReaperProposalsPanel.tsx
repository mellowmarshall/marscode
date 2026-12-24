/** Cleanup rules an Agent cleanup review proposed; each waits for the user to accept or reject it. */
import type { ReaperRulePreview, ReaperRuleProposalView } from "@t3tools/contracts/reaperProposals";
import { T, Var, useGT } from "gt-react";
import { BotIcon, CheckIcon, GitBranchIcon, XIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { formatBinaryBytes } from "../lib/formatBytes";

function PreviewLine({ preview }: { readonly preview: ReaperRulePreview | null }) {
  if (preview === null) {
    return <T>Could not measure what this rule would remove.</T>;
  }
  if (preview.entries === 0) {
    return <T>Would remove nothing right now.</T>;
  }
  return (
    <T>
      Would remove now: <Var>{preview.entries}</Var> entries,{" "}
      <Var>{formatBinaryBytes(preview.bytes)}</Var>, from <Var>{preview.oldestAgeDays}</Var> to{" "}
      <Var>{preview.newestAgeDays}</Var> days old
    </T>
  );
}

export function ReaperProposalsPanel({
  proposals,
  readOnly,
  busy,
  onDecide,
}: {
  readonly proposals: ReadonlyArray<ReaperRuleProposalView>;
  readonly readOnly: boolean;
  readonly busy: boolean;
  readonly onDecide: (proposal: ReaperRuleProposalView, decision: "accept" | "reject") => void;
}) {
  const gt = useGT();
  if (proposals.length === 0) return null;

  return (
    <section
      aria-label={gt`Proposed cleanup rules`}
      className="overflow-hidden rounded-xl border border-info/40 bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8"
    >
      <div className="space-y-0.5 border-b border-info/25 bg-info/10 px-3 py-2 dark:bg-info/14">
        <div className="flex items-center gap-1.5 text-xs font-semibold tracking-tight text-foreground">
          <BotIcon className="size-3.5 text-info-foreground" />
          <T>
            Proposed cleanup rules (<Var>{proposals.length}</Var>)
          </T>
        </div>
        <p className="text-2xs text-muted-foreground">
          <T>
            An agent cleanup review found these. Nothing has been deleted. The preview is measured
            on this machine now. Accepting a rule adds it to the approved rules below, enabled by
            default; turn it off there if you want to pause it. History paths stay protected.
          </T>
        </p>
      </div>
      <ul className="divide-y divide-border/75">
        {proposals.map((proposal) => (
          <li
            key={proposal.id}
            className="space-y-1.5 px-3 py-2.5 text-xs transition-colors duration-150 hover:bg-muted/20"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <code className="min-w-0 break-all font-mono text-xs font-medium text-foreground">
                {proposal.path}
              </code>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={readOnly || busy}
                  aria-label={gt`Reject rule for ${{ path: proposal.path }}`}
                  onClick={() => onDecide(proposal, "reject")}
                >
                  <XIcon />
                  <T>Reject</T>
                </Button>
                <Button
                  size="xs"
                  variant="success-outline"
                  disabled={readOnly || busy}
                  aria-label={gt`Accept rule for ${{ path: proposal.path }}`}
                  onClick={() => onDecide(proposal, "accept")}
                >
                  <CheckIcon />
                  <T>Accept</T>
                </Button>
              </div>
            </div>
            <dl className="grid gap-x-3 gap-y-1 text-2xs sm:grid-cols-[auto_1fr]">
              <dt className="text-3xs font-medium tracking-wider text-muted-foreground uppercase sm:pt-px">
                <T>Deletes</T>
              </dt>
              <dd className="text-foreground">{proposal.deletes}</dd>
              <dt className="text-3xs font-medium tracking-wider text-muted-foreground uppercase sm:pt-px">
                <T>Why it is safe</T>
              </dt>
              <dd className="text-foreground">{proposal.safeBecause}</dd>
            </dl>
            <div className="font-mono text-3xs text-muted-foreground">
              <T>
                Entries older than <Var>{proposal.maxAgeDays}</Var> days, keeping the newest{" "}
                <Var>{proposal.keepLatest}</Var>
              </T>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-2xs text-foreground">
              <span>
                <PreviewLine preview={proposal.preview} />
              </span>
              {proposal.preview?.gitAncestor ? (
                <Badge size="sm" variant="warning">
                  <GitBranchIcon className="mr-1 size-3" />
                  <T>Inside a git checkout</T>
                </Badge>
              ) : null}
              {proposal.preview && !proposal.preview.liveProcessCheck ? (
                <Badge size="sm" variant="warning">
                  <T>Live-process check unavailable; the Reaper will skip this pass</T>
                </Badge>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
