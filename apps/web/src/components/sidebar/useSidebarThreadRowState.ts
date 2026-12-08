import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import {
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useMessages } from "gt-react";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { useThreadHasUnsentDraft } from "../../composerDraftStore";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useShowSidebarJobStatus } from "../../devtools/devtoolsPreferences";
import { useThreadJobStatus } from "../../devtools/jobs/jobsStore";
import { useThreadDevtoolsApprovalStatus } from "../../devtools/useThreadDevtoolsApprovals";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { useRightPanelStore } from "../../rightPanelStore";
import { useSidebarLinkedIssueState } from "../../state/issues";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { parseTimestampDate } from "../../timestampFormat";
import { useUiStateStore } from "../../uiStateStore";
import {
  hasUnseenCompletion,
  resolveSidebarRowAccessibility,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  setFileDragActive,
  shouldRecedeSidebarThread,
  useSidebarRowSubscriptionLease,
  type SidebarDropVerb,
} from "../Sidebar.logic";
import type { SnoozePreset } from "../Sidebar.snooze";
import {
  prStatusIndicator,
  resolveThreadPullRequestBadge,
  terminalStatusFromRunningIds,
  useLinkedThreadPullRequest,
} from "../ThreadStatusIndicators";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import {
  buildSidebarRowSurfaceClassName,
  resolveSidebarTopStatus,
  type SidebarThreadRowProps,
} from "./SidebarThreadRowModel";
import { useSidebarThreadGitAndModel } from "./SidebarThreadRowTooltip";

export function useSidebarThreadRowState(props: SidebarThreadRowProps) {
  const messages = useMessages();
  const {
    isRenaming,
    onContextMenu,
    onAcknowledgeWoke,
    onFileDropThreads,
    onSettle,
    onActionSweepStart,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    onUnpin,
    readOpensPullRequestsInRightPanel,
    thread,
    variant,
    variantAction,
  } = props;
  const scopedThread = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(scopedThread);
  const canOperateThread = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const { leaseLiveStatus, rowRef: leaseRowRef } = useSidebarRowSubscriptionLease(props.isActive);
  const { revealRef } = props;
  const attachRowElement = (row: HTMLElement | null) => {
    const stopReveal = row === null ? undefined : revealRef?.(row, threadKey);
    const releaseLease = leaseRowRef(row);
    if (!stopReveal) return releaseLease;
    return () => {
      stopReveal();
      releaseLease?.();
    };
  };
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const openPrLink = useOpenPrLink();
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds, messages);
  const terminalProcessCount = runningTerminalIds.length;
  const hasUnsentDraft = useThreadHasUnsentDraft(scopedThread) && !props.isRouteThread;
  const handleDiscardDraftClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    discardComposerDraft(scopedThread);
  };

  const linkedPullRequestStatus = useLinkedThreadPullRequest(
    thread.environmentId,
    thread.linkedPullRequest,
    leaseLiveStatus,
    thread.pullRequests,
    thread.branchPullRequest,
  );
  const {
    checkoutThread,
    branchMismatch,
    modelInstanceId,
    providerEntry,
    showInstanceBadge,
    modelLabel,
  } = useSidebarThreadGitAndModel({
    thread,
    project: props.project,
    leaseLiveStatus,
    providerEntryByInstanceId: props.providerEntryByInstanceId,
  });
  const pr = linkedPullRequestStatus?.pr ?? null;
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const currentLinkedPr = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
    : null;

  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const devtoolsApproval = useThreadDevtoolsApprovalStatus({
    environmentId: thread.environmentId,
    threadId: thread.id,
    enabled: leaseLiveStatus,
  });
  const baseStatus = resolveSidebarRowStatus({ ...thread, lastVisitedAt });
  const status =
    devtoolsApproval.hasApproval && baseStatus !== "approval" && baseStatus !== "input"
      ? "approval"
      : baseStatus;
  const approvalExpiresAt =
    status === "approval" && baseStatus !== "approval" ? devtoolsApproval.earliestExpiresAt : null;
  const [showSidebarJobStatus] = useShowSidebarJobStatus();
  const jobStatus = useThreadJobStatus({
    environmentId: thread.environmentId,
    threadId: thread.id,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    gitCwd: props.project?.workspaceRoot ?? thread.worktreePath ?? null,
    enabled: showSidebarJobStatus && variant !== "slim" && leaseLiveStatus,
  });
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = props.wokeAt === null ? null : parseTimestampDate(props.wokeAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  const shouldRecede = shouldRecedeSidebarThread({
    status,
    isUnread,
    isWoke,
    isActive: props.isActive,
    isSelected,
  });
  const topStatus = resolveSidebarTopStatus({
    resolve: messages,
    status,
    thread,
    jobStatus,
    isWoke,
    isUnread,
  });
  const isWokeStatus = topStatus?.icon === "woke";
  const prStatus = prStatusIndicator(pr, linkedPullRequestStatus?.sourceControlProvider, messages);

  const handleClick = (event: ReactMouseEvent) => {
    onThreadClick(event, scopedThread);
  };
  const handleAcknowledgeWokeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (props.wokeAt === null) return;
    onAcknowledgeWoke(scopedThread, props.wokeAt);
  };
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    onContextMenu(scopedThread, { x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
  };
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (
      event.key === "F2" &&
      !isRenaming &&
      readEnvironmentScope(scopedThread.environmentId, AuthOrchestrationOperateScope)
    ) {
      event.preventDefault();
      onStartRename(scopedThread, thread.title);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onThreadActivate(scopedThread);
  };
  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (
      !readEnvironmentScope(scopedThread.environmentId, AuthOrchestrationOperateScope) ||
      isRenaming ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if ((event.target as HTMLElement).closest("button, a, input")) return;
    event.preventDefault();
    onStartRename(scopedThread, thread.title);
  };
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = onFileDropThreads
    ? makeWorkspaceFileDropHandlers({
        setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
        addFiles: (files) => {
          onFileDropThreads(scopedThread, files);
        },
        addFolders: () => {},
      })
    : null;
  const handleSettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onSettle(scopedThread);
  };
  const handleActionPointerDown = (event: ReactPointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.stopPropagation();
    onActionSweepStart(scopedThread, variantAction, event.nativeEvent);
  };
  const handleUnsettleClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnsettle(scopedThread);
  };
  const handleUnsnoozeClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnsnooze(scopedThread);
  };
  const handleUnpinClick = (event: ReactMouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onUnpin(scopedThread);
  };
  const handleSnoozePreset = (preset: Pick<SnoozePreset, "snoozedUntil">) => {
    onSnooze(scopedThread, preset);
  };
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // The React Compiler caches render results on their inputs, so a clock read
  // here would stay frozen until `thread` changes and a queued-turn gate would
  // never reopen. The gate's clock is state, reset with the thread.
  const [snoozeGateClock, setSnoozeGateClock] = useState(() => ({
    thread,
    now: new Date().toISOString(),
  }));
  if (snoozeGateClock.thread !== thread) {
    // oxlint-disable-next-line react/purity -- Reseeds the snooze gate clock only in the render-phase adjustment that runs when the thread changes.
    setSnoozeGateClock({ thread, now: new Date().toISOString() });
  }
  const snoozeGateNow = snoozeGateClock.now;
  const snoozeGateExpiryMs = hasQueuedTurnStart(thread, { now: snoozeGateNow })
    ? Date.parse(thread.latestUserMessageAt ?? "") + QUEUED_TURN_START_GRACE_MS
    : Number.NaN;
  // A gate still closed past its expiry is held by runtime status, not time,
  // so no clock tick can open it.
  const snoozeGateOpensAt =
    Number.isFinite(snoozeGateExpiryMs) && snoozeGateExpiryMs > Date.parse(snoozeGateNow)
      ? snoozeGateExpiryMs + 50
      : null;
  const snoozeGateOpened = useDeadlinePassed(snoozeGateOpensAt);
  if (snoozeGateOpened && snoozeGateOpensAt !== null) {
    setSnoozeGateClock({ thread, now: new Date(snoozeGateOpensAt).toISOString() });
  }
  const showSnoozeButton =
    canOperateThread && props.snoozeSupported && canSnooze(thread, { now: snoozeGateNow });
  // Closing here, not just masking, keeps the menu from reopening when the button returns.
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  const jumpHintLabel = snoozeMenuOpen ? null : props.jumpLabel;
  const handlePrClick = (event: ReactMouseEvent<HTMLElement>, targetUrl?: string) => {
    const url = targetUrl ?? pr?.url ?? currentLinkedPr?.url;
    if (!url) return;
    const showInRightPanel = targetUrl !== undefined || readOpensPullRequestsInRightPanel();
    const openedInRightPanel = openPrLink(event, url, showInRightPanel ? scopedThread : undefined);
    if (openedInRightPanel && showInRightPanel && !props.isRouteThread) {
      onThreadActivate(scopedThread);
    }
  };

  const rowSurfaceClassName = buildSidebarRowSurfaceClassName({
    variantAction,
    isActive: props.isActive,
    isSelected,
    sweepAction: props.sweepAction,
    hasUnsentDraft,
    shouldRecede,
    status,
    isFileDragOver,
    isDragging: Boolean(props.sortable?.isDragging),
  });
  const destinationVerb: SidebarDropVerb | null = props.sortable?.isDragging
    ? props.dropVerb
    : props.sweepAction === "unsnooze"
      ? "wake"
      : props.sweepAction;
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel: topStatus?.label ?? null,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });
  const prBadgeShape = supportsMultiplePullRequests
    ? resolveThreadPullRequestBadge(thread.pullRequests)
    : null;
  const hasPrBadge = prBadgeShape?.kind === "stack" || pr !== null || currentLinkedPr !== null;
  const openLinkedItems = () => {
    useRightPanelStore.getState().open(scopedThread, "pull-requests");
    if (!props.isRouteThread) onThreadActivate(scopedThread);
  };
  const issueState = useSidebarLinkedIssueState(
    thread.environmentId,
    leaseLiveStatus ? thread.issues : undefined,
  );
  const hasIssueBadge = Boolean(thread.issues?.[0]);
  const showPin =
    props.isPinned &&
    (!props.sortable?.isDragging || (props.dragOverPinned && props.dropVerb === null));
  const canUnpin = props.pinningSupported && canOperateThread && !props.sortable?.isDragging;
  // Only the trailing icons would remain, so the row moves them to the title line instead.
  const metaLineEmpty =
    props.environmentLabel === null &&
    !hasPrBadge &&
    !hasIssueBadge &&
    runningTerminalIds.length === 0;

  return {
    attachRowElement,
    data: {
      scopedThread,
      threadKey,
      isRegeneratingTitle,
      runningTerminalIds,
      terminalStatus,
      terminalProcessCount,
      hasUnsentDraft,
      checkoutThread,
      branchMismatch,
      modelInstanceId,
      providerEntry,
      showInstanceBadge,
      modelLabel,
      isUnread,
      status,
      approvalExpiresAt,
      jobStatus,
      isWoke,
      shouldRecede,
      topStatus,
      isWokeStatus,
      prStatus,
      prBadgeShape,
      hasPrBadge,
      prNumber: pr?.number ?? currentLinkedPr?.number,
      prUrl: pr?.url ?? currentLinkedPr?.url,
      issueState,
      showPin,
      canUnpin,
      metaLineEmpty,
      snoozeMenuOpen,
      setSnoozeMenuOpen,
      showSnoozeButton,
      jumpHintLabel,
      rowSurfaceClassName,
      fileDropHandlers,
      destinationVerb,
      accessibility,
      openLinkedItems,
      handleClick,
      handleAcknowledgeWokeClick,
      handleContextMenu,
      handleKeyDown,
      handleDoubleClick,
      handleDiscardDraftClick,
      handleSettleClick,
      handleActionPointerDown,
      handleUnsettleClick,
      handleUnsnoozeClick,
      handleUnpinClick,
      handleSnoozePreset,
      handlePrClick,
    },
  };
}

export type SidebarThreadRowState = ReturnType<typeof useSidebarThreadRowState>["data"];
