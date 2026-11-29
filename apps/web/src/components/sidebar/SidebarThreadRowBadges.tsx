import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts";
import { PinIcon, PinOffIcon, SquarePenIcon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { T, useGT } from "gt-react";
import { cn } from "~/lib/utils";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { textDirection } from "~/textDirection";
import type { SidebarThreadSummary } from "../../types";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import type { SidebarRowStatus } from "./SidebarThreadRowModel";
import {
  ThreadPullRequestBadgeControl,
  ThreadTerminalStatusButton,
  type prStatusIndicator,
  type resolveThreadPullRequestBadge,
} from "../ThreadStatusIndicators";
import { ThreadDetailsIssueRows } from "../chat/ThreadDetailsIssueRows";
import { ActivityShimmerOverlay } from "../chat/TimelineRowParts";
import { IssueGlyph, issueStatePresentation } from "../issue/issuePresentation";
import { InlineButton } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { draftPenClassName, ThreadRenameInput } from "./SidebarThreadRowControls";
import { SidebarProviderStack, type SidebarProviderEntry } from "./SidebarThreadRowTooltip";

export function SidebarRowTitle(props: {
  thread: SidebarThreadSummary;
  variant: "card" | "slim" | "folder" | "folder-multiline";
  isRenaming: boolean;
  renamingTitle: string;
  isRegeneratingTitle: boolean;
  shouldRecede: boolean;
  isActive: boolean;
  isUnread: boolean;
  isWoke: boolean;
  status: SidebarRowStatus;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
}) {
  if (props.isRenaming) {
    return (
      <ThreadRenameInput
        title={props.renamingTitle}
        onTitleChange={props.onRenameTitleChange}
        onCommit={props.onCommitRename}
        onCancel={props.onCancelRename}
      />
    );
  }
  return (
    <span
      ref={props.isRegeneratingTitle ? observeVisibleAnimation : undefined}
      className={cn(
        "min-w-0 flex-1 text-start text-sm transition-opacity motion-reduce:transition-none",
        props.shouldRecede ? "font-normal" : "font-medium",
        props.isRegeneratingTitle
          ? "relative truncate text-muted-foreground"
          : props.variant !== "slim"
            ? cn(
                "truncate",
                props.shouldRecede
                  ? "text-foreground/75 group-hover/sidebar-row:text-foreground group-focus-visible/sidebar-row:text-foreground"
                  : props.status === "failed" && !props.isUnread && !props.isWoke
                    ? "text-foreground/95"
                    : "text-foreground",
              )
            : cn(
                "truncate group-focus-within/sidebar-row:text-foreground group-hover/sidebar-row:text-foreground",
                props.shouldRecede
                  ? "text-secondary-label"
                  : props.isActive ||
                      props.isWoke ||
                      props.status === "input" ||
                      props.status === "request"
                    ? "text-foreground"
                    : props.isUnread
                      ? "text-muted-foreground"
                      : "text-secondary-label/70",
              ),
      )}
      dir={textDirection(props.thread.title)}
    >
      {props.thread.title}
      {props.isRegeneratingTitle ? (
        <ActivityShimmerOverlay className="truncate">{props.thread.title}</ActivityShimmerOverlay>
      ) : null}
    </span>
  );
}

export function SidebarDraftIndicator(props: { threadId: string; hasUnsentDraft: boolean }) {
  const gt = useGT();
  if (!props.hasUnsentDraft) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={gt("Unsent draft")}
            data-testid={`sidebar-draft-indicator-${props.threadId}`}
            className="inline-flex shrink-0 items-center"
          />
        }
      >
        <SquarePenIcon aria-hidden className={draftPenClassName} />
      </TooltipTrigger>
      <TooltipPopup side="top">
        <T>Unsent draft</T>
      </TooltipPopup>
    </Tooltip>
  );
}

export function SidebarPinIndicator(props: {
  showPin: boolean;
  canUnpin: boolean;
  onUnpinClick: (event: ReactMouseEvent) => void;
}) {
  const gt = useGT();
  if (!props.showPin) return null;
  if (!props.canUnpin) {
    return (
      <PinIcon
        aria-label={gt("Pinned")}
        role="img"
        className="size-3 shrink-0 text-muted-foreground/65"
      />
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={gt("Unpin thread")}
            onClick={props.onUnpinClick}
            className="group/unpin inline-flex cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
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
      </TooltipTrigger>
      <TooltipPopup>
        <T>Unpin thread</T>
      </TooltipPopup>
    </Tooltip>
  );
}

export function SidebarIssueBadge(props: {
  thread: SidebarThreadSummary;
  threadRef: ScopedThreadRef;
  issueState: Parameters<typeof issueStatePresentation>[0] | null;
  isRouteThread: boolean;
  onOpenLinkedItems: () => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const firstIssue = props.thread.issues?.[0];
  if (!firstIssue) return null;
  const issueCount = props.thread.issues?.length ?? 0;
  const issueStatus = props.issueState === null ? null : issueStatePresentation(props.issueState);
  const IssueIcon = issueStatus?.Icon ?? IssueGlyph.issue;
  const issueLabel =
    issueCount === 1
      ? issueStatus
        ? gt("Issue {key}: {title}, {state}", {
            key: firstIssue.displayKey,
            title: firstIssue.title,
            state: issueStatus.label,
          })
        : gt("Issue {key}: {title}", { key: firstIssue.displayKey, title: firstIssue.title })
      : gt("{count, plural, one {{count} linked issue} other {{count} linked issues}}", {
          count: issueCount,
        });
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <InlineButton
            tone="muted"
            aria-label={issueLabel}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              props.onOpenLinkedItems();
            }}
          />
        }
      >
        <IssueIcon aria-hidden className={cn("size-3 shrink-0", issueStatus?.toneClassName)} />
        <span className="max-w-16 truncate text-xs font-normal text-secondary-label tabular-nums">
          {issueCount === 1 ? firstIssue.displayKey : issueCount}
        </span>
      </TooltipTrigger>
      <TooltipPopup
        side="top"
        sideOffset={0}
        variant="glass"
        className="pointer-events-auto w-80 max-w-[calc(100vw-2rem)] text-left whitespace-normal"
        onContextMenu={(event) => event.stopPropagation()}
      >
        <div className="-mx-1 max-h-[calc(var(--available-height)-0.5rem-2px)] overflow-y-auto overscroll-contain">
          <ThreadDetailsIssueRows
            links={props.thread.issues ?? []}
            threadRef={props.threadRef}
            compact={false}
            mountScope="sidebar-tooltip"
            onOpen={() => {
              if (!props.isRouteThread) props.onThreadActivate(props.threadRef);
            }}
          />
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

export function SidebarThreadMetaLine(props: {
  thread: SidebarThreadSummary;
  threadRef: ScopedThreadRef;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  runningTerminalIds: ReadonlyArray<string>;
  hasPrBadge: boolean;
  prBadgeShape: ReturnType<typeof resolveThreadPullRequestBadge>;
  prNumber: number | undefined;
  prUrl: string | undefined;
  prStatus: ReturnType<typeof prStatusIndicator>;
  issueState: Parameters<typeof issueStatePresentation>[0] | null;
  isRouteThread: boolean;
  onOpenLinkedItems: () => void;
  onOpenPullRequest: (event: ReactMouseEvent<HTMLElement>, targetUrl?: string) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
}) {
  return (
    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-secondary-label text-xs">
      {props.environmentLabel !== null ? (
        <>
          <EnvironmentMachineIcon
            aria-hidden
            kind={props.environmentMachine}
            className="size-3.5 shrink-0 text-icon-muted"
          />
          <span className="min-w-0 flex-1 truncate">{props.environmentLabel}</span>
        </>
      ) : (
        <span className="flex-1" />
      )}
      <ThreadTerminalStatusButton
        threadRef={props.threadRef}
        terminalIds={props.runningTerminalIds}
        onThreadActivate={props.onThreadActivate}
      />
      {props.hasPrBadge ? (
        <ThreadPullRequestBadgeControl
          render={<InlineButton />}
          badge={props.prBadgeShape}
          pullRequests={props.thread.pullRequests}
          number={props.prNumber}
          url={props.prUrl}
          status={props.prStatus}
          onOpenList={props.onOpenLinkedItems}
          onOpenPullRequest={props.onOpenPullRequest}
        />
      ) : null}
      <SidebarIssueBadge
        thread={props.thread}
        threadRef={props.threadRef}
        issueState={props.issueState}
        isRouteThread={props.isRouteThread}
        onOpenLinkedItems={props.onOpenLinkedItems}
        onThreadActivate={props.onThreadActivate}
      />
      <span
        aria-hidden
        className="pointer-events-none ml-auto inline-flex shrink-0 items-center gap-1"
      >
        <SidebarProviderStack
          thread={props.thread}
          providerEntryByInstanceId={props.providerEntryByInstanceId}
        />
      </span>
    </div>
  );
}

export function SidebarTitleLineIcons(props: {
  thread: SidebarThreadSummary;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
}) {
  return (
    <span aria-hidden className="inline-flex shrink-0 items-center gap-1">
      <SidebarProviderStack
        thread={props.thread}
        providerEntryByInstanceId={props.providerEntryByInstanceId}
      />
    </span>
  );
}
