import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { FlaskConicalIcon, GitBranchIcon, PlayIcon, TriangleAlertIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { useClientSettings } from "../hooks/useSettings";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { fetchDevtoolsJson } from "./devtoolsClient";
import type {
  ReaperWorktreeSweepEntry,
  ReaperWorktreeSweepResult,
  ReaperWorktreeSweepSummary,
} from "./devtoolsReaperTypes";
import type { ConsoleActionFeedback } from "./devtoolsStore";
import { unwrapExecPayload, type ExecJsonEnvelope } from "./reaperTabCache";

const CARD =
  "overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8";
const CARD_HEADER =
  "flex min-h-10 items-center justify-between gap-2 border-b border-border/75 px-3 py-1.5 text-xs font-semibold tracking-tight text-foreground max-md:flex-wrap";

function actionBadgeVariant(
  action: ReaperWorktreeSweepEntry["action"],
): "info" | "warning" | "success" | "outline" {
  switch (action) {
    case "would_sweep":
    case "swept":
      return "success";
    case "would_archive":
    case "archived":
      return "info";
    case "kept":
      return "warning";
  }
}

function actionLabel(action: ReaperWorktreeSweepEntry["action"], gt: ReturnType<typeof useGT>) {
  switch (action) {
    case "would_sweep":
      return gt`Would sweep`;
    case "would_archive":
      return gt`Would archive`;
    case "swept":
      return gt`Swept`;
    case "archived":
      return gt`Archived`;
    case "kept":
      return gt`Kept`;
  }
}

function buildItemKeys(items: ReadonlyArray<ReaperWorktreeSweepEntry>): ReadonlyArray<string> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = `${item.repo}:${item.branch}:${item.action}:${item.pr}:${item.worktree ?? ""}:${item.ref ?? ""}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count}`;
  });
}

export function ReaperWorktreeSweepPanel({
  environmentId,
  summary,
  readOnly,
  busy,
  onBusyChange,
  onSwept,
  onFeedback,
}: {
  readonly environmentId: EnvironmentId;
  readonly summary: ReaperWorktreeSweepSummary | null;
  readonly readOnly: boolean;
  readonly busy: boolean;
  readonly onBusyChange: (next: string | null) => void;
  readonly onSwept: () => void;
  readonly onFeedback: (fb: ConsoleActionFeedback) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const [result, setResult] = useState<ReaperWorktreeSweepResult | null>(null);
  const [pluginDisabled, setPluginDisabled] = useState(false);
  const disabled = busy || readOnly;

  const summaryMs = summary?.last_run ? Date.parse(summary.last_run) : Number.NaN;
  const resultMs = result?.ran_at ? Date.parse(result.ran_at) : Number.NaN;
  const visibleResult =
    result !== null &&
    !(Number.isFinite(summaryMs) && Number.isFinite(resultMs) && summaryMs > resultMs)
      ? result
      : null;

  const runSweep = async (dryRun: boolean) => {
    onBusyChange(dryRun ? "sweep-dry" : "sweep-run");
    onFeedback({
      tone: "busy",
      text: dryRun ? gt`Previewing ship-queue worktree sweep…` : gt`Sweeping ship-queue worktrees…`,
    });
    const res = await fetchDevtoolsJson<
      ExecJsonEnvelope<ReaperWorktreeSweepResult> | ReaperWorktreeSweepResult
    >(environmentId, dryRun ? "/reaper/worktree-sweep-dry-run" : "/reaper/worktree-sweep", {
      method: dryRun ? "GET" : "POST",
      ...(dryRun ? {} : { body: {} }),
    });
    onBusyChange(null);
    if (!res.ok && res.status === 404) {
      setPluginDisabled(true);
      onFeedback({ tone: "error", text: gt`Ship-queue plugin is disabled on this host` });
      return;
    }
    const unwrapped =
      res.ok && res.data ? unwrapExecPayload<ReaperWorktreeSweepResult>(res.data) : null;
    if (!res.ok || !unwrapped?.ok || !unwrapped.data) {
      onFeedback({
        tone: "error",
        text: unwrapped?.error ?? res.error ?? gt`Worktree sweep failed`,
      });
      return;
    }
    const payload = unwrapped.data;
    setPluginDisabled(false);
    setResult(payload);
    if (!dryRun) onSwept();
    if (!payload.ok) {
      onFeedback({
        tone: "error",
        text: payload.error
          ? gt`Worktree sweep failed: ${{ detail: payload.error }}`
          : gt`Worktree sweep failed`,
      });
      return;
    }
    onFeedback({
      tone: "ok",
      text: dryRun
        ? gt`Preview: ${{ swept: payload.swept }} to sweep, ${{ archived: payload.archived }} to archive, ${{ kept: payload.kept }} kept`
        : gt`Sweep done: ${{ swept: payload.swept }} swept, ${{ archived: payload.archived }} archived, ${{ kept: payload.kept }} kept`,
    });
  };

  if (pluginDisabled) return null;

  const activeError = visibleResult !== null ? visibleResult.error : (summary?.error ?? null);
  const lastRun = visibleResult?.ran_at ?? summary?.last_run ?? null;
  const itemKeys = visibleResult ? buildItemKeys(visibleResult.items) : [];

  return (
    <section aria-label={gt`Ship-queue worktree sweep`} className={CARD}>
      <div className={CARD_HEADER}>
        <div className="flex min-w-0 items-center gap-2">
          <GitBranchIcon className="size-3.5 text-muted-foreground" />
          <T>Ship-queue Worktrees & Branches</T>
          {lastRun ? (
            <span className="rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-3xs font-normal text-muted-foreground tabular-nums dark:bg-code">
              {formatDayAwareTimestamp(lastRun, timestampFormat) || lastRun}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="ghost" disabled={disabled} onClick={() => void runSweep(true)}>
            <FlaskConicalIcon />
            <T>Preview sweep</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={disabled}
            onClick={() => void runSweep(false)}
          >
            <PlayIcon />
            <T>Sweep now</T>
          </Button>
        </div>
      </div>

      {activeError ? (
        <div className="flex items-start gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-2xs text-destructive-foreground">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          <span className="font-mono break-all">{activeError}</span>
        </div>
      ) : null}

      {visibleResult === null ? (
        <div className="px-3 py-3 text-2xs text-muted-foreground">
          <T>
            Runs automatically during each Reaper pass. Click Preview sweep to inspect merged,
            archived, and kept ship-queue worktrees before removing anything.
          </T>
        </div>
      ) : visibleResult.items.length === 0 ? (
        <div className="px-3 py-3 text-2xs text-muted-foreground">
          <T>No merged, stale, or kept ship-queue worktrees reported.</T>
        </div>
      ) : (
        <div className="divide-y divide-border/75">
          <div className="flex items-center gap-3 bg-muted/25 px-3 py-1.5 font-mono text-3xs text-muted-foreground tabular-nums">
            <span>
              {visibleResult.dry_run
                ? gt`${{ count: visibleResult.swept }} would sweep`
                : gt`${{ count: visibleResult.swept }} swept`}
            </span>
            <span>
              {visibleResult.dry_run
                ? gt`${{ count: visibleResult.archived }} would archive`
                : gt`${{ count: visibleResult.archived }} archived`}
            </span>
            <span>{gt`${{ count: visibleResult.kept }} kept`}</span>
            {visibleResult.truncated ? (
              <span>
                <T>Showing first 200 entries</T>
              </span>
            ) : null}
          </div>
          <ul className="max-h-72 divide-y divide-border/75 overflow-y-auto">
            {visibleResult.items.map((item, idx) => (
              <li
                key={itemKeys[idx]}
                className="flex items-start justify-between gap-3 px-3 py-2 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge size="sm" variant={actionBadgeVariant(item.action)}>
                      {actionLabel(item.action, gt)}
                    </Badge>
                    <span className="font-mono text-2xs font-medium text-foreground">
                      {item.branch || item.repo}
                    </span>
                    <span className="font-mono text-3xs text-muted-foreground">{item.repo}</span>
                    {item.pr !== "none" ? (
                      <span className="font-mono text-3xs text-muted-foreground">{item.pr}</span>
                    ) : null}
                  </div>
                  {item.worktree && item.worktree !== "none" ? (
                    <div className="truncate font-mono text-3xs text-muted-foreground">
                      {item.worktree}
                    </div>
                  ) : null}
                  {item.detail ? (
                    <div className="font-mono text-3xs text-destructive-foreground">
                      {item.detail}
                    </div>
                  ) : null}
                </div>
                <div className="shrink-0 text-right font-mono text-3xs text-muted-foreground">
                  {item.reason ? (
                    <div>
                      {item.files !== undefined ? `${item.reason} (${item.files})` : item.reason}
                    </div>
                  ) : item.why ? (
                    <div>{item.why}</div>
                  ) : item.remote ? (
                    <div>{gt`remote: ${{ remote: item.remote }}`}</div>
                  ) : null}
                  {item.ref ? <div className="max-w-52 truncate">{item.ref}</div> : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
