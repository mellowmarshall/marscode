import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  captainCounts,
  captainCountsText,
  captainRowLine,
  captainRowStatus,
  captainWork,
  type CaptainWorker,
  withCaptainRequests,
} from "@t3tools/client-runtime/state/captain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenCompletion,
  shouldRecedeThreadListRow,
} from "@t3tools/client-runtime/state/thread-status";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import {
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useSharedThreadPullRequestBadge } from "~/state/pullRequests";
import { useThreadHasUnsentDraft } from "../../composerDraftStore";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useShowSidebarJobStatus } from "../../devtools/devtoolsPreferences";
import { useThreadJobStatus } from "../../devtools/jobs/jobsStore";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import { useRightPanelStore } from "../../rightPanelStore";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import {
  captainRequestThreadsAtom,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { parseTimestampDate } from "../../timestampFormat";
import { useUiStateStore } from "../../uiStateStore";
import {
  resolveSidebarRowAccessibility,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  setFileDragActive,
  useSidebarRowSubscriptionLease,
} from "../Sidebar.logic";
import type { SnoozePreset } from "../Sidebar.snooze";
import {
  prStatusIndicator,
  terminalStatusFromRunningIds,
  useLinkedThreadPullRequestWithSupport,
} from "../ThreadStatusIndicators";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import { resolveThreadStatusPresentation } from "./SidebarThreadRowControls";
import {
  buildSidebarRowSurfaceClassName,
  buildSortableRootProps,
  CAPTAIN_CARD_LAYOUT,
  resolveSidebarTopStatus,
  type SidebarThreadRowProps,
} from "./SidebarThreadRowModel";
import { useSidebarThreadGitAndModel } from "./SidebarThreadRowTooltip";
import { useThreadIntentPrefetch } from "./useThreadIntentPrefetch";

const NO_REQUEST_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const NO_CAPTAIN_WORKERS_ATOM = Atom.make<ReadonlyArray<CaptainWorker>>([]);

const NO_INTENT_PREFETCH = {
  onPointerEnter: undefined,
  onPointerLeave: undefined,
  onPointerDown: undefined,
} as const;

function stopRowEvent(event: ReactMouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}

export function useSidebarThreadRowState(props: SidebarThreadRowProps) {
  const gt = useGT();
  const messages = useMessages();
  const { isRenaming, onThreadActivate, onStartRename, thread, variant, variantAction } = props;
  const isCaptain = !!thread.captain;
  const isCaptainCard = isCaptain && variant === "card";
  const layout = isCaptainCard ? CAPTAIN_CARD_LAYOUT : props.layout;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const canOperateThread = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const canTriageThread = !useEnvironmentScopeDenied(
    thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const pendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const { leaseLiveStatus: leased, rowRef: leaseRowRef } = useSidebarRowSubscriptionLease(
    props.isActive,
  );
  // A preview row draws from its thread alone: its sample checkouts and links don't exist.
  const leaseLiveStatus = leased && !props.preview;
  const { revealRef } = props;
  const rowRef = (row: HTMLElement | null) => {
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
  const hasUnsentDraft = useThreadHasUnsentDraft(props.isRouteThread ? null : threadRef);

  const linkedPullRequestStatus = useLinkedThreadPullRequestWithSupport(
    thread.environmentId,
    thread.linkedPullRequest,
    leaseLiveStatus,
    thread.pullRequests,
    thread.branchPullRequest,
    thread.projectId,
    props.multiplePullRequestsSupported,
  );
  const gitAndModel = useSidebarThreadGitAndModel({
    thread,
    project: props.project,
    leaseLiveStatus,
    providerEntryByInstanceId: props.providerEntryByInstanceId,
  });
  const pr = linkedPullRequestStatus?.pr ?? null;
  const currentLinkedPr = props.multiplePullRequestsSupported
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
    : null;
  const prStatus = prStatusIndicator(pr, linkedPullRequestStatus?.sourceControlProvider, messages);
  const prBadgeShape = useSharedThreadPullRequestBadge(
    thread.environmentId,
    thread.projectId,
    props.multiplePullRequestsSupported ? thread.pullRequests : undefined,
  );

  const captainNeeds = useAtomValue(
    isCaptain ? captainRequestThreadsAtom(threadRef) : NO_REQUEST_THREADS_ATOM,
  );
  const captainThread = withCaptainRequests(thread, captainNeeds);
  const isUnread = hasUnseenCompletion({ ...captainThread, lastVisitedAt });
  const resolvedStatus = resolveSidebarRowStatus({ ...captainThread, lastVisitedAt });
  const captainWorkers = useAtomValue(
    isCaptain ? environmentThreadShells.captainWorkersAtom(threadRef) : NO_CAPTAIN_WORKERS_ATOM,
  );
  const work = captainWork(captainWorkers, captainNeeds);
  const { status, workingSince } = isCaptain
    ? captainRowStatus(resolvedStatus, thread, work)
    : { status: resolvedStatus, workingSince: null };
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
  // One-line rows have no room for it; their hover card has the status.
  const captainLine =
    isCaptainCard || (isCaptain && (variant === "folder-multiline" || variant === "outline"))
      ? captainRowLine(thread, captainNeeds, messages)
      : null;
  const captainThreads = isCaptain ? captainCounts(thread, captainNeeds) : null;
  const captainCountsLabel = captainThreads ? captainCountsText(captainThreads, messages) : null;
  // The line under the title counts them in words while the captain has said nothing.
  const captainBadgeCount = (captainLine ?? captainThreads)?.working ?? 0;
  const shouldRecede =
    !(isCaptain && variant !== "slim") &&
    shouldRecedeThreadListRow({
      status,
      isUnread,
      isWoke,
      isActive: props.isActive,
      isSelected,
    });
  const topStatus =
    status !== resolvedStatus &&
    status !== "connecting" &&
    status !== "reconnecting" &&
    status !== "offline"
      ? resolveThreadStatusPresentation(gt, {
          status,
          goal: false,
          woke: false,
          unread: false,
        })
      : resolveSidebarTopStatus({
          resolve: messages,
          status,
          thread,
          jobStatus,
          isWoke,
          isUnread,
        });

  const threadPrefetch = useThreadIntentPrefetch(threadRef);
  // A preview's sample thread does not exist on the server, so hovering it fetches nothing.
  const intentPrefetch = props.preview ? NO_INTENT_PREFETCH : threadPrefetch;
  const handleClick = (event: ReactMouseEvent) => {
    props.onThreadClick(event, threadRef);
  };
  const wokeAt = isWoke ? props.wokeAt : null;
  const handleDismissWoke =
    wokeAt === null ? null : () => props.onAcknowledgeWoke(threadRef, wokeAt);
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    props.onContextMenu(
      threadRef,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    ) {
      return;
    }
    if (
      event.key === "F2" &&
      !isRenaming &&
      readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
    ) {
      event.preventDefault();
      onStartRename(threadRef, thread.title);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    // Enter held to save a rename keeps repeating on the row, which takes focus back.
    if (!event.repeat) onThreadActivate(threadRef);
  };
  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (
      !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) ||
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
    onStartRename(threadRef, thread.title);
  };
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const { onFileDropThreads } = props;
  const fileDropHandlers = onFileDropThreads
    ? makeWorkspaceFileDropHandlers({
        setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
        addFiles: (files) => {
          onFileDropThreads(threadRef, files);
        },
        addFolders: () => {},
      })
    : null;
  const handleSettleClick = (event: ReactMouseEvent) => {
    stopRowEvent(event);
    props.onSettle(threadRef);
  };
  const handleActionPointerDown = (event: ReactPointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.stopPropagation();
    props.onActionSweepStart(threadRef, variantAction, event.nativeEvent);
  };
  const handleUnsettleClick = (event: ReactMouseEvent) => {
    stopRowEvent(event);
    props.onUnsettle(threadRef);
  };
  const handleUnsnoozeClick = (event: ReactMouseEvent) => {
    stopRowEvent(event);
    props.onUnsnooze(threadRef);
  };
  const handleUnpinClick = (event: ReactMouseEvent) => {
    stopRowEvent(event);
    props.onUnpin(threadRef);
  };
  const handleDiscardDraftClick = (event: ReactMouseEvent) => {
    stopRowEvent(event);
    discardComposerDraft(threadRef);
  };
  const handleSnoozePreset = (preset: Pick<SnoozePreset, "snoozedUntil">) => {
    props.onSnooze(threadRef, preset);
  };
  // Defer each menu root until the first interaction with its row. Keep it
  // mounted from then on so the menu owns the original press and key events.
  const [snoozePrepared, setSnoozePrepared] = useState(false);
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // If the turn isn't queued even at zero message age, no clock reading
  // could make it queued. Skip the clock reset and its extra render as the
  // thread streams. Otherwise keep the clock in state so the compiler can't freeze it.
  const snoozeGateKey = hasQueuedTurnStart(thread, { now: thread.latestUserMessageAt ?? "" })
    ? thread
    : null;
  const [snoozeGateClock, setSnoozeGateClock] = useState(() => ({
    key: snoozeGateKey,
    now: new Date().toISOString(),
  }));
  if (snoozeGateClock.key !== snoozeGateKey) {
    // oxlint-disable-next-line react/purity -- Reseeds the snooze gate clock only in the render-phase adjustment that runs when the thread changes.
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date().toISOString() });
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
    setSnoozeGateClock({ key: snoozeGateKey, now: new Date(snoozeGateOpensAt).toISOString() });
  }
  const showSnoozeButton =
    canTriageThread && props.snoozeSupported && canSnooze(thread, { now: snoozeGateNow });
  // Closing here, not just masking, keeps the menu from reopening when the button returns.
  if (snoozeMenuOpenRaw && !showSnoozeButton) setSnoozeMenuOpen(false);
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  const prepareSnooze =
    showSnoozeButton && !snoozePrepared
      ? (event: ReactPointerEvent | ReactFocusEvent) => {
          if (!("pointerType" in event) || event.pointerType !== "touch") setSnoozePrepared(true);
        }
      : undefined;
  const handleSnoozeOpenChange = (nextOpen: boolean) => {
    if (nextOpen) setSnoozePrepared(true);
    setSnoozeMenuOpen(nextOpen);
  };
  const hasStatusSlotControls = props.settlementSupported || showSnoozeButton || hasUnsentDraft;
  const jumpHintLabel = snoozeMenuOpen ? null : props.jumpLabel;
  const handlePrClick = (event: ReactMouseEvent<HTMLElement>, targetUrl?: string) => {
    const url = targetUrl ?? pr?.url ?? currentLinkedPr?.url;
    if (!url) return;
    const showInRightPanel = targetUrl !== undefined || props.readOpensPullRequestsInRightPanel();
    const openedInRightPanel = openPrLink(event, url, showInRightPanel ? threadRef : undefined);
    if (openedInRightPanel && showInRightPanel && !props.isRouteThread) {
      onThreadActivate(threadRef);
    }
  };
  const openLinkedItems = () => {
    useRightPanelStore.getState().open(threadRef, "pull-requests");
    if (!props.isRouteThread) onThreadActivate(threadRef);
  };

  const sortable = props.sortable;
  const rowSurfaceClassName = buildSidebarRowSurfaceClassName({
    variantAction,
    isActive: props.isActive,
    isSelected,
    sweepAction: props.sweepAction,
    hasUnsentDraft,
    shouldRecede,
    status,
    isFileDragOver,
    isCaptain,
    isCaptainCard,
    isDragging: sortable?.isDragging === true,
  });
  const sortableRootProps = buildSortableRootProps(sortable, props.followsGroupDrag === true);
  const destinationVerb = sortable?.isDragging
    ? props.dropVerb
    : props.sweepAction === "unsnooze"
      ? "wake"
      : props.sweepAction;
  const accessibility = resolveSidebarRowAccessibility({
    title: thread.title,
    statusLabel:
      [pendingSync ? gt`Pending` : topStatus?.label, captainLine?.text]
        .filter(Boolean)
        .join(", ") || null,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  const state = {
    gt,
    isCaptain,
    isCaptainCard,
    layout,
    workingSince,
    captainLine,
    captainCountsLabel,
    captainBadgeCount,
    threadRef,
    threadKey,
    canOperateThread,
    pendingSync,
    leaseLiveStatus,
    isRegeneratingTitle,
    isSelected,
    runningTerminalIds,
    terminalStatus,
    hasUnsentDraft,
    ...gitAndModel,
    pr,
    currentLinkedPr,
    prStatus,
    prBadgeShape,
    isUnread,
    status,
    jobStatus,
    isWoke,
    shouldRecede,
    topStatus,
    intentPrefetch,
    handleClick,
    handleDismissWoke,
    handleContextMenu,
    handleKeyDown,
    handleDoubleClick,
    fileDropHandlers,
    handleSettleClick,
    handleActionPointerDown,
    handleUnsettleClick,
    handleUnsnoozeClick,
    handleUnpinClick,
    handleDiscardDraftClick,
    handleSnoozePreset,
    snoozePrepared,
    prepareSnooze,
    snoozeMenuOpen,
    handleSnoozeOpenChange,
    showSnoozeButton,
    hasStatusSlotControls,
    jumpHintLabel,
    handlePrClick,
    openLinkedItems,
    rowSurfaceClassName,
    sortableRootProps,
    destinationVerb,
    accessibility,
  };
  return { rowRef, state };
}

export type SidebarThreadRowState = ReturnType<typeof useSidebarThreadRowState>["state"];
