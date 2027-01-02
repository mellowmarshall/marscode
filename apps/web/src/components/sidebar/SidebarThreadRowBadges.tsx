import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { BotIcon, GitBranchIcon, PinIcon, PinOffIcon, SquarePenIcon } from "lucide-react";
import { T, useGT, plural, part, n } from "gt-react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import type { SidebarThreadSummary } from "../../types";
import { resolveWorkingStartedAt } from "../Sidebar.logic";
import {
  ThreadLinkedIssueBadgeControl,
  ThreadPullRequestBadgeControl,
  ThreadWorktreeIndicator,
} from "../ThreadStatusIndicators";
import { ActivityShimmerOverlay } from "../chat/TimelineRowParts";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  draftPenClassName,
  type SidebarTopStatus,
  ThreadJobProgressLeaf,
  ThreadRenameInput,
  TopStatusIcon,
} from "./SidebarThreadRowControls";
import type { SidebarThreadRowProps } from "./SidebarThreadRowModel";
import { PendingSyncLabel, WorkingDuration } from "./SidebarThreadRowTooltip";
import type { SidebarThreadRowState } from "./useSidebarThreadRowState";
import { sidebarRowItemFlexClassName } from "./sidebarRowLayout";

type RowParts = { props: SidebarThreadRowProps; state: SidebarThreadRowState };

export function SidebarRowTitle({
  props,
  state,
  titleStretches,
  titleWraps,
}: RowParts & { titleStretches: boolean; titleWraps: boolean }) {
  const { thread, variant } = props;
  if (props.isRenaming) {
    return (
      <ThreadRenameInput
        title={props.renamingTitle}
        onTitleChange={props.onRenameTitleChange}
        onCommit={() => props.onCommitRename(state.threadRef, props.renamingTitle)}
        onCancel={props.onCancelRename}
        // Card lines clip their overflow, so only padded slim and folder rows can let the frame bleed.
        // Stretched, so a spacer on the title's line cannot take half the field.
        className={cn(
          sidebarRowItemFlexClassName({ id: "title", form: null, key: "title" }, true),
          variant !== "card" && "-mx-1",
        )}
      />
    );
  }
  const { isRegeneratingTitle, shouldRecede, status, isUnread, isWoke } = state;
  return (
    <span
      ref={isRegeneratingTitle ? observeVisibleAnimation : undefined}
      className={cn(
        "min-w-0 text-start text-sm transition-opacity motion-reduce:transition-none",
        sidebarRowItemFlexClassName({ id: "title", form: null, key: "title" }, titleStretches),
        // A wrapped title keeps one weight: a heavier selected one can take a second line.
        shouldRecede || titleWraps ? "font-normal" : "font-medium",
        isRegeneratingTitle
          ? "relative truncate text-muted-foreground"
          : variant !== "slim"
            ? cn(
                titleWraps ? "line-clamp-2 break-words whitespace-normal" : "truncate",
                shouldRecede
                  ? "text-sidebar-foreground/75 group-hover/sidebar-row:text-sidebar-foreground group-focus-visible/sidebar-row:text-sidebar-foreground"
                  : status === "failed" && !isUnread && !isWoke
                    ? "text-sidebar-foreground/95"
                    : "text-sidebar-foreground",
              )
            : cn(
                "truncate group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
                shouldRecede
                  ? "text-secondary-label"
                  : props.isActive ||
                      isWoke ||
                      status === "input" ||
                      status === "action" ||
                      status === "request"
                    ? "text-foreground"
                    : isUnread
                      ? "text-muted-foreground"
                      : "text-secondary-label/70",
              ),
      )}
      dir={textDirection(thread.title)}
    >
      {thread.title}
      {isRegeneratingTitle ? (
        <ActivityShimmerOverlay className="truncate">{thread.title}</ActivityShimmerOverlay>
      ) : null}
    </span>
  );
}

export function SidebarDraftIndicator(props: { threadId: string }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={gt`Unsent draft`}
          data-testid={`sidebar-draft-indicator-${props.threadId}`}
          className="inline-flex shrink-0 items-center"
        />
      }
      label={
        <>
          <T>Unsent draft</T>
        </>
      }
    >
      <SquarePenIcon aria-hidden className={draftPenClassName} />
    </SharedTooltipTrigger>
  );
}

export function SidebarPinIndicator(props: {
  canUnpin: boolean;
  onUnpin: (event: ReactMouseEvent) => void;
}) {
  const gt = useGT();
  if (!props.canUnpin) {
    return (
      <PinIcon
        aria-label={gt`Pinned`}
        role="img"
        className="size-3 shrink-0 text-muted-foreground/65"
      />
    );
  }
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={gt`Unpin thread`}
          onClick={props.onUnpin}
          className="group/unpin inline-flex cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={
        <>
          <T>Unpin thread</T>
        </>
      }
    >
      <PinIcon
        aria-hidden
        className="size-3 shrink-0 group-hover/unpin:hidden group-focus-visible/unpin:hidden"
      />
      <PinOffIcon
        aria-hidden
        className="hidden size-3 shrink-0 group-hover/unpin:block group-focus-visible/unpin:block"
      />
    </SharedTooltipTrigger>
  );
}

export function SidebarSubagentsBadge(props: {
  count: number;
  label?: string;
  tabularNums?: boolean;
}) {
  const gt = useGT();
  const label =
    props.label ??
    gt`${plural(
      { count: props.count },
      {
        one: part`${n} subagent running`,
        other: part`${n} subagents running`,
      },
    )}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs",
            props.tabularNums && "tabular-nums",
          )}
        />
      }
      side="top"
      label={label}
    >
      <BotIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      {props.count}
    </SharedTooltipTrigger>
  );
}

export function SidebarIconLabel(props: {
  label: string;
  tooltipLabel?: ReactNode;
  children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <span role="img" aria-label={props.label} className="inline-flex shrink-0 items-center" />
      }
      side="top"
      label={props.tooltipLabel ?? props.label}
    >
      {props.children}
    </SharedTooltipTrigger>
  );
}

// A worktree's own icon names its branch too, so icon only keeps it for worktree threads.
export function SidebarCompactBranch(props: {
  thread: SidebarThreadSummary;
  isScratchProject?: boolean | undefined;
}) {
  const { thread, isScratchProject = false } = props;
  const worktreePath = isScratchProject ? null : thread.worktreePath?.trim() || null;
  if (worktreePath) return <ThreadWorktreeIndicator thread={thread} />;
  if (!thread.branch) return null;
  return (
    <SidebarIconLabel label={thread.branch} tooltipLabel={<bdi dir="ltr">{thread.branch}</bdi>}>
      <GitBranchIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
    </SidebarIconLabel>
  );
}

export function SidebarPullRequestBadge({ props, state }: RowParts) {
  const { pr, currentLinkedPr } = state;
  return (
    <ThreadPullRequestBadgeControl
      render={<InlineButton />}
      badge={state.prBadgeShape}
      environmentId={props.thread.environmentId}
      projectId={props.thread.projectId}
      pullRequests={props.thread.pullRequests}
      number={pr?.number ?? currentLinkedPr?.number}
      url={pr?.url ?? currentLinkedPr?.url}
      status={state.prStatus}
      onOpenList={state.openLinkedItems}
      onOpenPullRequest={state.handlePrClick}
      side="right"
    />
  );
}

export function SidebarIssueBadge({ props, state }: RowParts) {
  return (
    <ThreadLinkedIssueBadgeControl
      render={
        <InlineButton
          // Starts from the old capped width (icon and 4rem of key) and grows only into room the
          // line's text (grow-[100]) leaves over, so a long key never squeezes a label.
          className="min-w-0 max-w-max shrink basis-[4.875rem] grow"
        />
      }
      environmentId={props.thread.environmentId}
      threadRef={state.threadRef}
      issues={props.thread.issues ?? []}
      liveStatus={state.leaseLiveStatus}
      onOpenList={state.openLinkedItems}
      side="right"
      onActivate={() => {
        if (!props.isRouteThread) props.onThreadActivate(state.threadRef);
      }}
    />
  );
}

export function ThreadTopStatusLabel(props: {
  topStatus: SidebarTopStatus;
  status: ThreadListStatus;
  thread: Pick<SidebarThreadSummary, "environmentId" | "goal" | "latestRun" | "runtime">;
  /** Set for a captain, whose threads can have started before its own turn. */
  workingSince?: string | null;
}) {
  const { topStatus, status, thread } = props;
  const durationStart =
    props.workingSince ??
    (status === "preparing" || status === "working"
      ? resolveWorkingStartedAt(thread)
      : status === "waiting"
        ? (thread.latestRun?.completedAt ?? null)
        : null);
  return (
    <span className={cn("inline-flex items-center gap-1 font-medium", topStatus.className)}>
      <TopStatusIcon icon={topStatus.icon} className="size-3.5" />
      {/* Not a live region: a collapsed sidebar is inert, so
          BackgroundThreadAnnouncer and the open thread's
          timeline speak status changes instead. */}
      {topStatus.label}
      {durationStart !== null ? (
        <span aria-hidden>
          <WorkingDuration environmentId={thread.environmentId} startedAt={durationStart} />
        </span>
      ) : null}
    </span>
  );
}

// The status takes the time's place, wherever the layout puts the time.
export function SidebarRowStatusNode({ props, state }: RowParts) {
  const { thread } = props;
  const { topStatus, jobStatus, status, workingSince } = state;
  if (state.pendingSync) return <PendingSyncLabel />;
  if (topStatus === null) return null;
  const startedAt =
    topStatus.icon === "shipping" || topStatus.icon === "deploying" || topStatus.icon === "job"
      ? (jobStatus?.startedAt ?? resolveWorkingStartedAt(thread))
      : workingSince !== null
        ? workingSince
        : status === "preparing" || status === "working"
          ? resolveWorkingStartedAt(thread)
          : status === "waiting"
            ? (thread.latestRun?.completedAt ?? null)
            : undefined;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1 font-medium", topStatus.className)}>
      <TopStatusIcon icon={topStatus.icon} className="size-3.5" />
      {/* Not a live region: a collapsed sidebar is inert, so
          BackgroundThreadAnnouncer and the open thread's
          timeline speak status changes instead. */}
      <span className="max-w-24 truncate">{topStatus.label}</span>
      {startedAt === undefined ? null : (
        <span aria-hidden className="inline-flex items-center gap-1">
          {topStatus.icon === "job" && jobStatus?.hasProgress ? (
            <ThreadJobProgressLeaf environmentId={thread.environmentId} jobId={jobStatus.jobId} />
          ) : null}
          <WorkingDuration environmentId={thread.environmentId} startedAt={startedAt} />
        </span>
      )}
    </span>
  );
}
