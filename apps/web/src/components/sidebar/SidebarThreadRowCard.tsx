import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { AlarmClockIcon, CheckIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { cn } from "~/lib/utils";
import { ThreadGrantKeyBadge } from "../../devtools/ThreadGrantKeyBadge";
import { ApprovalCountdown } from "../ApprovalCountdown";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveWorkingStartedAt } from "../Sidebar.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SidebarThreadHostPressureIcon } from "./SidebarThreadHostPressure";
import {
  SidebarDraftIndicator,
  SidebarPinIndicator,
  SidebarRowTitle,
  SidebarThreadMetaLine,
  SidebarTitleLineIcons,
} from "./SidebarThreadRowBadges";
import {
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  SidebarDropDestinationBadge,
  SnoozeMenuButton,
  ThreadJobProgressLeaf,
  TopStatusIcon,
} from "./SidebarThreadRowControls";
import {
  RelativeTimeLabel,
  SidebarThreadTooltip,
  WorkingDuration,
} from "./SidebarThreadRowTooltip";
import { buildSortableRootProps, type SidebarThreadRowProps } from "./SidebarThreadRowModel";
import type { SidebarThreadRowState } from "./useSidebarThreadRowState";

export function SidebarThreadRowCard({
  props,
  state,
  rowRef,
}: {
  props: SidebarThreadRowProps;
  state: SidebarThreadRowState;
  rowRef: (row: HTMLElement | null) => (() => void) | undefined;
}) {
  const gt = useGT();
  const { thread, sortable } = props;
  const sortableRootProps = buildSortableRootProps(sortable);
  return (
    <li
      data-thread-item={state.threadKey}
      {...sortableRootProps}
      {...(state.fileDropHandlers ?? {})}
      // The hints are the rendered heights inside py-0.5. Revealing the open thread measures rows
      // that have not rendered yet, so a hint off by a pixel lands it a pixel short per row above.
      className={cn(
        "list-none py-0.5 [content-visibility:auto] [contain-intrinsic-size:auto_78px]",
        state.metaLineEmpty && "[contain-intrinsic-size:auto_60px]",
        sortable?.isDragging && "relative z-20",
      )}
    >
      <Tooltip disabled={props.isRenaming || state.snoozeMenuOpen || sortable?.isDragging}>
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
              data-testid="sidebar-row-card"
              aria-busy={state.isRegeneratingTitle || undefined}
              className={state.rowSurfaceClassName}
              onClick={state.handleClick}
              onDoubleClick={state.handleDoubleClick}
              onKeyDown={state.handleKeyDown}
              onContextMenu={state.handleContextMenu}
            />
          }
        >
          <div
            className={cn(
              "relative z-10 h-[4.875rem] px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
              state.metaLineEmpty && "h-auto",
            )}
          >
            <div className="flex h-5 min-w-0 items-center gap-1.5">
              <SidebarDraftIndicator threadId={thread.id} hasUnsentDraft={state.hasUnsentDraft} />
              {props.project ? (
                <ProjectFavicon project={props.project} className="size-4 shrink-0" />
              ) : null}
              {/* Left of the status slot, the pin would slide when hover swaps the
                label for the wider row controls. */}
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
              {props.projectDisplayName ? (
                <span
                  className={cn("min-w-0 flex-1 truncate font-normal text-secondary-label text-xs")}
                >
                  {props.projectDisplayName}
                </span>
              ) : (
                <span className="flex-1" />
              )}
              {sortable?.isDragging ? (
                <SidebarDropDestinationBadge verb={state.destinationVerb} />
              ) : (
                <span
                  className={cn(
                    "group/sidebar-status-slot relative ml-auto flex h-5 min-w-8 shrink-0 items-stretch justify-end text-xs",
                    props.sweepAction !== null && "hidden",
                    state.jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                  )}
                >
                  <span
                    className={cn(
                      state.isWokeStatus
                        ? "pointer-events-auto"
                        : "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:absolute group-has-[:focus-visible]/sidebar-status-slot:right-0 group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0 group-any-hover/sidebar-row:opacity-0",
                      "flex items-center self-center justify-self-end tabular-nums text-secondary-label",
                      state.snoozeMenuOpen && "pointer-events-none absolute right-0 opacity-0",
                    )}
                  >
                    {state.topStatus ? (
                      state.isWokeStatus ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label={gt("Dismiss Woke notification")}
                                onClick={state.handleAcknowledgeWokeClick}
                                className={cn(
                                  "inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                  state.topStatus.className,
                                )}
                              >
                                <AlarmClockIcon aria-hidden className="size-4 shrink-0" />
                                <span role="status">{state.topStatus.label}</span>
                              </button>
                            }
                          />
                          <TooltipPopup side="top">
                            <T>Dismiss Woke notification</T>
                          </TooltipPopup>
                        </Tooltip>
                      ) : (
                        <span
                          className={cn(
                            "inline-flex min-w-0 items-center gap-1 font-medium",
                            state.topStatus.className,
                          )}
                        >
                          <TopStatusIcon icon={state.topStatus.icon} className="size-4" />
                          {/* Not a live region: a collapsed sidebar is inert, so
                            BackgroundThreadAnnouncer and the open thread's
                            timeline speak status changes instead. */}
                          <span className="max-w-24 truncate">{state.topStatus.label}</span>
                          {state.topStatus.icon === "shipping" ||
                          state.topStatus.icon === "deploying" ? (
                            <span aria-hidden>
                              <WorkingDuration
                                environmentId={thread.environmentId}
                                startedAt={
                                  state.jobStatus?.startedAt ?? resolveWorkingStartedAt(thread)
                                }
                              />
                            </span>
                          ) : state.topStatus.icon === "job" && state.jobStatus ? (
                            <span aria-hidden className="inline-flex items-center gap-1">
                              {state.jobStatus.hasProgress ? (
                                <ThreadJobProgressLeaf
                                  environmentId={thread.environmentId}
                                  jobId={state.jobStatus.jobId}
                                />
                              ) : null}
                              <WorkingDuration
                                environmentId={thread.environmentId}
                                startedAt={
                                  state.jobStatus.startedAt ?? resolveWorkingStartedAt(thread)
                                }
                              />
                            </span>
                          ) : state.status === "preparing" || state.status === "working" ? (
                            <span aria-hidden>
                              <WorkingDuration
                                environmentId={thread.environmentId}
                                startedAt={resolveWorkingStartedAt(thread)}
                              />
                            </span>
                          ) : state.status === "waiting" ? (
                            <span aria-hidden>
                              <WorkingDuration
                                environmentId={thread.environmentId}
                                startedAt={thread.latestRun?.completedAt ?? null}
                              />
                            </span>
                          ) : state.status === "approval" && state.approvalExpiresAt ? (
                            <span aria-hidden>
                              <ApprovalCountdown expiresAt={state.approvalExpiresAt} />
                            </span>
                          ) : null}
                        </span>
                      )
                    ) : (
                      <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
                    )}
                  </span>
                  {props.settlementSupported || state.showSnoozeButton || state.hasUnsentDraft ? (
                    <span
                      className={cn(
                        // Mouse clicks leave Settle focused; focus-within would pin controls over
                        // the status label after the pointer leaves. Use focus-visible instead.
                        "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:static group-any-hover/sidebar-row:opacity-100",
                        state.snoozeMenuOpen && "pointer-events-auto static opacity-100",
                      )}
                    >
                      {state.hasUnsentDraft ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label={gt("Discard draft")}
                                onClick={state.handleDiscardDraftClick}
                                className="inline-flex cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                              />
                            }
                          >
                            <XIcon className="size-3.5" />
                          </TooltipTrigger>
                          <TooltipPopup side="top">
                            <T>Discard draft</T>
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                      {state.showSnoozeButton ? (
                        <SnoozeMenuButton
                          open={state.snoozeMenuOpen}
                          onOpenChange={state.setSnoozeMenuOpen}
                          onSnooze={state.handleSnoozePreset}
                          timestampFormat={props.timestampFormat}
                          environmentId={thread.environmentId}
                        />
                      ) : null}
                      {props.settlementSupported ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                aria-label={gt("Settle thread")}
                                onClick={state.handleSettleClick}
                                onPointerDown={state.handleActionPointerDown}
                                className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                              />
                            }
                          >
                            <CheckIcon className="size-3.5" />
                            <T>Settle</T>
                          </TooltipTrigger>
                          <TooltipPopup>
                            <T>Settle thread</T>
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                    </span>
                  ) : null}
                  {state.jumpHintLabel ? <JumpHintBadge label={state.jumpHintLabel} /> : null}
                </span>
              )}
              {props.sweepAction !== null ? (
                <SidebarDropDestinationBadge verb={state.destinationVerb} />
              ) : null}
            </div>
            <div className="mt-1 flex min-w-0 items-center gap-1.5">
              <SidebarRowTitle
                thread={thread}
                variant={props.variant}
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
              {state.isRegeneratingTitle ? (
                <span role="status" className="sr-only">
                  <T>Regenerating title</T>
                </span>
              ) : null}
              {state.metaLineEmpty ? (
                <SidebarTitleLineIcons
                  thread={thread}
                  providerEntryByInstanceId={props.providerEntryByInstanceId}
                />
              ) : null}
            </div>
            {!state.metaLineEmpty ? (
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
          </div>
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
