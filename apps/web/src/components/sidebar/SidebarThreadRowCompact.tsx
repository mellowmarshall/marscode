import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import { AlarmClockIcon, AlarmClockOffIcon, CheckIcon, Undo2Icon } from "lucide-react";
import { T, useGT } from "gt-react";
import { cn } from "~/lib/utils";
import { ThreadGrantKeyBadge } from "../../devtools/ThreadGrantKeyBadge";
import { ApprovalCountdown } from "../ApprovalCountdown";
import { ProjectFavicon } from "../ProjectFavicon";
import { ThreadTerminalStatusButton } from "../ThreadStatusIndicators";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SidebarThreadHostPressureIcon } from "./SidebarThreadHostPressure";
import {
  SidebarDraftIndicator,
  SidebarIssueBadge,
  SidebarPinIndicator,
  SidebarRowTitle,
  SidebarThreadMetaLine,
  SidebarTitleLineIcons,
} from "./SidebarThreadRowBadges";
import {
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  SidebarDropDestinationBadge,
  ThreadJobProgressLeaf,
  TopStatusIcon,
} from "./SidebarThreadRowControls";
import { RelativeTimeLabel, SidebarThreadTooltip } from "./SidebarThreadRowTooltip";
import { buildSortableRootProps, type SidebarThreadRowProps } from "./SidebarThreadRowModel";
import type { SidebarThreadRowState } from "./useSidebarThreadRowState";

export function SidebarThreadRowCompact({
  props,
  state,
  rowRef,
}: {
  props: SidebarThreadRowProps;
  state: SidebarThreadRowState;
  rowRef: (row: HTMLElement | null) => (() => void) | undefined;
}) {
  const gt = useGT();
  const { thread, variant, variantAction, sortable } = props;
  const sortableRootProps = buildSortableRootProps(sortable);
  const multiline = variant === "folder-multiline";
  const inFolder = variant === "folder" || multiline;
  return (
    <li
      data-thread-item={state.threadKey}
      {...sortableRootProps}
      {...(state.fileDropHandlers ?? {})}
      className={cn(
        "list-none [content-visibility:auto] [contain-intrinsic-size:auto_--spacing(9)]",
        !state.metaLineEmpty && multiline && "[contain-intrinsic-size:auto_--spacing(13.5)]",
        sortable?.isDragging && "relative z-20",
      )}
    >
      <Tooltip disabled={props.isRenaming || sortable?.isDragging}>
        <TooltipTrigger
          render={
            <div
              ref={rowRef}
              role="button"
              tabIndex={0}
              data-sidebar-row={state.threadKey}
              data-sidebar-parent={props.navigationParent}
              aria-label={state.accessibility.label}
              aria-current={state.accessibility.current}
              data-testid={inFolder ? "sidebar-row-folder" : "sidebar-row-slim"}
              aria-busy={state.isRegeneratingTitle || undefined}
              className={cn(
                state.rowSurfaceClassName,
                multiline
                  ? "flex flex-col justify-center px-2.5 py-1.5"
                  : "flex h-9 items-center gap-2.5 px-2.5",
                // Lines titles up with the folder name, past its chevron and icon.
                inFolder && "ps-9",
              )}
              onClick={state.handleClick}
              onDoubleClick={state.handleDoubleClick}
              onKeyDown={state.handleKeyDown}
              onContextMenu={state.handleContextMenu}
            />
          }
        >
          {/* `contents` keeps one-line rows a single flex row. */}
          <div className={multiline ? "flex h-6 min-w-0 items-center gap-2.5" : "contents"}>
            {inFolder ? null : (
              <span
                className={cn(
                  "flex shrink-0 items-center transition-opacity",
                  (!props.isActive || variantAction === "unsettle") &&
                    "opacity-40 grayscale group-focus-within/sidebar-row:opacity-100 group-focus-within/sidebar-row:grayscale-0 group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0",
                )}
              >
                {props.project ? (
                  <ProjectFavicon project={props.project} className="size-4" />
                ) : null}
              </span>
            )}
            <SidebarDraftIndicator threadId={thread.id} hasUnsentDraft={state.hasUnsentDraft} />
            <SidebarRowTitle
              thread={thread}
              variant={variant}
              isRenaming={props.isRenaming}
              renamingTitle={props.renamingTitle}
              isRegeneratingTitle={state.isRegeneratingTitle}
              shouldRecede={state.shouldRecede}
              isActive={props.isActive}
              isUnread={state.isUnread}
              isWoke={state.isWoke}
              status={state.status}
              onRenameTitleChange={props.onRenameTitleChange}
              onCommitRename={() => props.onCommitRename(state.scopedThread, props.renamingTitle)}
              onCancelRename={props.onCancelRename}
            />
            {multiline && state.metaLineEmpty ? (
              <SidebarTitleLineIcons
                thread={thread}
                providerEntryByInstanceId={props.providerEntryByInstanceId}
              />
            ) : null}
            <ThreadGrantKeyBadge environmentId={thread.environmentId} threadId={thread.id} />
            <SidebarPinIndicator
              showPin={state.showPin}
              canUnpin={state.canUnpin}
              onUnpinClick={state.handleUnpinClick}
            />
            <SidebarThreadHostPressureIcon
              environmentId={thread.environmentId}
              threadId={thread.id}
            />
            {multiline ? null : (
              <ThreadTerminalStatusButton
                threadRef={state.scopedThread}
                terminalIds={state.runningTerminalIds}
                onThreadActivate={props.onThreadActivate}
              />
            )}
            {multiline ? null : (
              <SidebarIssueBadge
                thread={thread}
                threadRef={state.scopedThread}
                issueState={state.issueState}
                isRouteThread={props.isRouteThread}
                onOpenLinkedItems={state.openLinkedItems}
                onThreadActivate={props.onThreadActivate}
              />
            )}
            {state.isRegeneratingTitle ? (
              <span role="status" className="sr-only">
                <T>Regenerating title</T>
              </span>
            ) : null}
            {sortable?.isDragging ? (
              <SidebarDropDestinationBadge verb={state.destinationVerb} />
            ) : (
              <span
                className={cn(
                  "relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end",
                  props.sweepAction !== null && "hidden",
                  state.jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                )}
              >
                <span
                  className={cn(
                    "inline-flex justify-end tabular-nums text-secondary-label transition-opacity",
                    !state.isWoke && "group-any-hover/sidebar-row:opacity-0",
                  )}
                >
                  {variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                    <span className="inline-flex items-center gap-1 text-xs text-info-foreground tabular-nums">
                      {/* The clock tells a wake time from an age at a glance. */}
                      <AlarmClockIcon aria-hidden className="size-3" />
                      {props.snoozeWakeLabelText}
                    </span>
                  ) : (inFolder ? state.isWokeStatus : state.isWoke) ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={gt("Dismiss Woke notification")}
                            onClick={state.handleAcknowledgeWokeClick}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-warning-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <AlarmClockIcon aria-hidden className="size-3" />
                            <span role="status">
                              <T context="thread status: woke from snooze">Woke</T>
                            </span>
                          </button>
                        }
                      />
                      <TooltipPopup side="top">
                        <T>Dismiss Woke notification</T>
                      </TooltipPopup>
                    </Tooltip>
                  ) : inFolder && state.topStatus ? (
                    // Folder rows have no status line, so the status takes the time slot.
                    // Keep bounded so a status label can never crush the flex-1 thread title.
                    <span
                      className={cn(
                        "inline-flex min-w-0 items-center gap-1 text-xs font-medium",
                        state.topStatus.icon === "approval" && state.approvalExpiresAt
                          ? "max-w-40"
                          : "max-w-28",
                        state.topStatus.className,
                      )}
                    >
                      <TopStatusIcon icon={state.topStatus.icon} className="size-3" />
                      <span className="truncate">{state.topStatus.label}</span>
                      {state.topStatus.icon === "approval" && state.approvalExpiresAt ? (
                        <span aria-hidden>
                          <ApprovalCountdown
                            expiresAt={state.approvalExpiresAt}
                            className="text-xs"
                          />
                        </span>
                      ) : null}
                      {state.topStatus.icon === "job" && state.jobStatus?.hasProgress ? (
                        <ThreadJobProgressLeaf
                          environmentId={thread.environmentId}
                          jobId={state.jobStatus.jobId}
                        />
                      ) : null}
                    </span>
                  ) : (
                    <span className="text-xs">
                      <RelativeTimeLabel
                        timestamp={
                          variantAction === "unsettle"
                            ? resolveSettledThreadTimestamp(thread)
                            : resolveThreadActivityTimestamp(thread)
                        }
                      />
                    </span>
                  )}
                </span>
                {variantAction === "unsnooze" ? (
                  !props.snoozeSupported ? null : (
                    <button
                      type="button"
                      aria-label={gt("Wake thread now")}
                      onClick={state.handleUnsnoozeClick}
                      onPointerDown={state.handleActionPointerDown}
                      className={cn(
                        "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                        state.isWoke && "group-any-hover/sidebar-row:static",
                      )}
                    >
                      <AlarmClockOffIcon className="mb-px size-3" />
                    </button>
                  )
                ) : !props.settlementSupported ? null : variantAction === "unsettle" ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label={gt("Un-settle thread")}
                          onClick={state.handleUnsettleClick}
                          onPointerDown={state.handleActionPointerDown}
                          className={cn(
                            "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                            state.isWoke && "group-any-hover/sidebar-row:static",
                          )}
                        />
                      }
                    >
                      <Undo2Icon className="mb-px size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      <T>Un-settle thread</T>
                    </TooltipPopup>
                  </Tooltip>
                ) : (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label={gt("Settle thread")}
                          onClick={state.handleSettleClick}
                          onPointerDown={state.handleActionPointerDown}
                          className={cn(
                            "pointer-events-none absolute inset-y-0 right-0 -mr-2 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-2 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                            state.isWoke && "group-any-hover/sidebar-row:static",
                          )}
                        />
                      }
                    >
                      <CheckIcon className="size-3" />
                    </TooltipTrigger>
                    <TooltipPopup side="top">
                      <T>Settle thread</T>
                    </TooltipPopup>
                  </Tooltip>
                )}
                {state.jumpHintLabel ? <JumpHintBadge label={state.jumpHintLabel} /> : null}
              </span>
            )}
            {props.sweepAction !== null ? (
              <SidebarDropDestinationBadge verb={state.destinationVerb} />
            ) : null}
          </div>
          {multiline && !state.metaLineEmpty ? (
            <SidebarThreadMetaLine
              thread={thread}
              threadRef={state.scopedThread}
              environmentLabel={props.environmentLabel}
              environmentMachine={props.environmentMachine}
              providerEntryByInstanceId={props.providerEntryByInstanceId}
              runningTerminalIds={state.runningTerminalIds}
              hasPrBadge={state.hasPrBadge}
              prBadgeShape={state.prBadgeShape}
              prNumber={state.prNumber}
              prUrl={state.prUrl}
              prStatus={state.prStatus}
              issueState={state.issueState}
              isRouteThread={props.isRouteThread}
              onOpenLinkedItems={state.openLinkedItems}
              onOpenPullRequest={state.handlePrClick}
              onThreadActivate={props.onThreadActivate}
            />
          ) : null}
        </TooltipTrigger>
        <SidebarThreadTooltip
          thread={state.checkoutThread}
          project={props.project}
          projectDisplayName={props.projectDisplayName}
          environmentLabel={props.environmentLabel}
          environmentMachine={props.environmentMachine}
          providerEntry={state.providerEntry}
          providerEntryByInstanceId={props.providerEntryByInstanceId}
          showInstanceBadge={state.showInstanceBadge}
          modelInstanceId={state.modelInstanceId}
          modelLabel={state.modelLabel}
          branchMismatch={state.branchMismatch}
          terminalStatus={state.terminalStatus}
          terminalProcessCount={state.terminalProcessCount}
        />
      </Tooltip>
    </li>
  );
}
