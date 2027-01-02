import {
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
} from "@t3tools/client-runtime/state/thread-sort";
import { T } from "gt-react";
import { Fragment, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { ThreadGrantKeyBadge } from "../../devtools/ThreadGrantKeyBadge";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { ThreadTerminalStatusButton, ThreadWorktreeIndicator } from "../ThreadStatusIndicators";
import { MiddleTruncate } from "../ui/middle-truncate";
import { formatWorktreePathForDisplay } from "../../worktreeCleanup";
import {
  SidebarCompactBranch,
  SidebarDraftIndicator,
  SidebarIconLabel,
  SidebarIssueBadge,
  SidebarPinIndicator,
  SidebarPullRequestBadge,
  SidebarRowStatusNode,
  SidebarRowTitle,
  SidebarSubagentsBadge,
} from "./SidebarThreadRowBadges";
import {
  DIMMED_PROJECT_ICON_CLASS_NAME,
  LINE_BADGE_ROOM_CLASS_NAME,
  SidebarDropDestinationBadge,
} from "./SidebarThreadRowControls";
import {
  resolveSidebarThreadRowLines,
  resolveSidebarTitlePlacement,
  sidebarCardHeightRem,
  type SidebarThreadRowProps,
} from "./SidebarThreadRowModel";
import {
  RelativeTimeLabel,
  SidebarProviderStack,
  SidebarThreadTooltip,
} from "./SidebarThreadRowTooltip";
import { SidebarThreadHostPressureIcon } from "./SidebarThreadHostPressure";
import type { SidebarThreadRowState } from "./useSidebarThreadRowState";
import {
  sidebarRowItemFlexClassName,
  type SidebarRowItemId,
  type SidebarRowToken,
  type SidebarRowVisibleLine,
} from "./sidebarRowLayout";

export function buildSidebarThreadRowLines(
  props: SidebarThreadRowProps,
  state: SidebarThreadRowState,
) {
  const { thread, variant, variantAction } = props;
  const { gt, checkoutThread, checkoutIsRepo, layout } = state;
  const projectIconFallbacks = props.projectIconFallbacks ?? [];
  const detailsTooltip = (
    <SidebarThreadTooltip
      thread={checkoutThread}
      project={props.project}
      projectIconFallbacks={projectIconFallbacks}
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
      terminalProcessCount={state.runningTerminalIds.length}
    />
  );
  const dragDestination =
    state.destinationVerb !== null ? (
      <SidebarDropDestinationBadge verb={state.destinationVerb} />
    ) : null;
  const { titleStretches, titleWraps, titleLine, titleGrows } = resolveSidebarTitlePlacement(
    layout,
    variant,
  );
  const title = (
    <SidebarRowTitle
      props={props}
      state={state}
      titleStretches={titleStretches}
      titleWraps={titleWraps}
    />
  );
  // The line folds on rows with no pull request or issues, so each badge stays null here.
  const prBadge =
    state.prBadgeShape?.kind === "stack" || state.pr || state.currentLinkedPr ? (
      <SidebarPullRequestBadge props={props} state={state} />
    ) : null;
  const issueBadge =
    (thread.issues?.length ?? 0) > 0 ? <SidebarIssueBadge props={props} state={state} /> : null;
  const terminalStatusIcon = (
    <ThreadTerminalStatusButton
      threadRef={state.threadRef}
      terminalIds={state.runningTerminalIds}
      onThreadActivate={props.onThreadActivate}
    />
  );
  const draftIndicator = state.hasUnsentDraft ? (
    <SidebarDraftIndicator threadId={thread.id} />
  ) : null;
  const sortable = props.sortable;
  const showPin =
    props.isPinned && (!sortable?.isDragging || (props.dragOverPinned && props.dropVerb === null));
  const pinIndicator = showPin ? (
    <SidebarPinIndicator
      canUnpin={props.pinningSupported && state.canOperateThread && !sortable?.isDragging}
      onUnpin={state.handleUnpinClick}
    />
  ) : null;
  const hostPressureIcon = (
    <SidebarThreadHostPressureIcon environmentId={thread.environmentId} threadId={thread.id} />
  );
  const grantKeyBadge = props.preview ? null : (
    <ThreadGrantKeyBadge environmentId={thread.environmentId} threadId={thread.id} />
  );
  const environmentIcon = (
    <EnvironmentMachineIcon
      aria-hidden
      kind={props.environmentMachine}
      className="size-3.5 shrink-0 text-icon-muted"
    />
  );
  // Components are created here rather than in itemNode, where the compiler cannot cache them:
  // a fresh element would re-render each one whenever the row does.
  const projectFavicon = props.project ? (
    <ProjectFavicon
      project={props.project}
      fallbackProjects={projectIconFallbacks}
      className={cn(
        "size-4 shrink-0",
        variant === "outline" &&
          variantAction === "unsettle" &&
          `transition-opacity ${DIMMED_PROJECT_ICON_CLASS_NAME}`,
      )}
    />
  ) : null;
  const compactEnvironment =
    props.environmentLabel === null ? null : (
      <SidebarIconLabel label={props.environmentLabel}>{environmentIcon}</SidebarIconLabel>
    );
  const worktreePath = props.project?.isScratch
    ? null
    : checkoutThread.worktreePath?.trim() || null;
  const compactBranch = (
    <SidebarCompactBranch thread={checkoutThread} isScratchProject={props.project?.isScratch} />
  );
  const worktreeIndicator = worktreePath ? (
    <ThreadWorktreeIndicator thread={checkoutThread} />
  ) : null;
  const branchLabel =
    checkoutThread.branch ||
    (worktreePath
      ? checkoutIsRepo === false
        ? formatWorktreePathForDisplay(worktreePath)
        : gt`Detached HEAD`
      : null);
  const branchName = branchLabel ? <MiddleTruncate value={branchLabel} showTitle={false} /> : null;
  const providerIcon = (
    <SidebarProviderStack
      thread={thread}
      providerEntryByInstanceId={props.providerEntryByInstanceId}
    />
  );
  const activityTime = <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />;
  const runningSubagents = thread.runningSubagentCount ?? 0;
  const subagentsBadge = state.isCaptain ? (
    state.captainCountsLabel !== null && state.captainBadgeCount > 0 ? (
      <SidebarSubagentsBadge
        count={state.captainBadgeCount}
        label={state.captainCountsLabel}
        tabularNums
      />
    ) : null
  ) : runningSubagents > 0 ? (
    <SidebarSubagentsBadge count={runningSubagents} />
  ) : null;
  const statusNode =
    state.pendingSync || state.topStatus !== null ? (
      <SidebarRowStatusNode props={props} state={state} />
    ) : null;
  const regeneratingStatus = state.isRegeneratingTitle ? (
    <span role="status" className="sr-only">
      <T>Regenerating title</T>
    </span>
  ) : null;
  const itemNode = (token: SidebarRowToken): ReactNode => {
    switch (token.id) {
      case "projectIcon":
        return projectFavicon;
      case "projectName":
        return props.projectDisplayName ? (
          <span
            className={cn(
              "truncate font-normal text-secondary-label text-xs",
              sidebarRowItemFlexClassName(token, titleStretches),
            )}
            dir={textDirection(props.projectDisplayName)}
          >
            {props.projectDisplayName}
          </span>
        ) : null;
      case "environment":
        if (props.environmentLabel === null) return null;
        return token.form === "compact" ? (
          compactEnvironment
        ) : (
          <span
            className={cn(
              "flex items-center gap-1.5 text-secondary-label text-xs",
              sidebarRowItemFlexClassName(token, titleStretches),
            )}
          >
            {environmentIcon}
            <span className="min-w-0 truncate" dir={textDirection(props.environmentLabel)}>
              {props.environmentLabel}
            </span>
          </span>
        );
      case "branch":
        if (!checkoutThread.branch && !worktreePath) return null;
        return token.form === "compact" ? (
          compactBranch
        ) : (
          <span
            className={cn(
              "flex items-center gap-1.5 text-secondary-label text-xs",
              sidebarRowItemFlexClassName(token, titleStretches),
            )}
          >
            {worktreeIndicator}
            <span className="flex min-w-0">{branchName}</span>
          </span>
        );
      case "terminals":
        return state.runningTerminalIds.length > 0 ? terminalStatusIcon : null;
      case "subagents":
        return subagentsBadge;
      case "pullRequest":
        return prBadge;
      case "issues":
        return issueBadge;
      case "agents":
        return (
          <span aria-hidden className="pointer-events-none inline-flex shrink-0 items-center gap-1">
            {providerIcon}
          </span>
        );
      case "spacer":
        return (
          <span
            className={cn(
              sidebarRowItemFlexClassName(token, titleStretches),
              // An empty spacer still adds a gap, which would cut a truncated title short.
              variant === "card" && "-ml-1.5",
            )}
          />
        );
      case "time":
        return (
          // Inline, the status shrinks last rather than spilling, and its icon matches the line's text.
          <span className="min-w-0 shrink-[0.01] truncate text-secondary-label text-xs tabular-nums *:align-top [&_svg]:size-3.5">
            {statusNode ?? activityTime}
          </span>
        );
      case "title":
        return (
          <>
            {title}
            {regeneratingStatus}
          </>
        );
    }
  };
  // Each item is built once per render, though line folding asks for it before the line draws it.
  const builtNodes = new Map<string, ReactNode>();
  const nodeFor = (token: SidebarRowToken) => {
    if (!builtNodes.has(token.key)) builtNodes.set(token.key, itemNode(token));
    return builtNodes.get(token.key) ?? null;
  };
  const renderLine = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens
      .map((token) => ({ token, node: nodeFor(token) }))
      .filter((item) => item.node !== null)
      .map((item) => <Fragment key={item.token.key}>{item.node}</Fragment>);
  const inFolderVariant = variant !== "card" && variant !== "slim";
  const resolvedLines = resolveSidebarThreadRowLines({
    layout,
    variant,
    titleLine,
    hasContent: (token) => nodeFor(token) !== null,
  });
  const middleFolds = resolvedLines.middle === null;
  const bottomFolds = resolvedLines.bottom === null;
  const tokensFor = (line: SidebarRowVisibleLine) => resolvedLines[line] ?? [];
  // A time that ends the top line sits in the status slot, where hover swaps it for row controls.
  // Read from the layout: agents folded in from another line join after it.
  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  const timeInStatusSlot = slotTime !== undefined;
  // A hidden time leaves the status in the corner, so a status never goes missing.
  const statusInSlot = timeInStatusSlot || layout.hidden.some((token) => token.id === "time");
  const topTokens = tokensFor("top").filter((token) => token !== slotTime);
  // The pin sits after a leading project icon, where it sat before the line could be arranged.
  const leadingTopTokens = topTokens[0]?.id === "projectIcon" ? 1 : 0;
  const metaLine = bottomFolds ? null : (
    <div
      className={cn(
        // A kept line holds its height with nothing on it.
        "mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 overflow-x-clip text-secondary-label text-xs",
        // Clipped across only: the line can be shorter than the badge's reach below the icon.
        LINE_BADGE_ROOM_CLASS_NAME,
        titleLine === "bottom" &&
          !inFolderVariant &&
          (titleWraps ? (titleGrows ? "min-h-5 items-start" : "h-10 items-start") : "h-5"),
      )}
    >
      {renderLine(tokensFor("bottom"))}
    </div>
  );
  const captainLineNode =
    state.captainLine === null ? null : (
      <div
        className="mt-0.5 h-4 truncate text-sidebar-foreground/75 text-xs leading-4"
        dir={textDirection(state.captainLine.text)}
      >
        {state.captainLine.text}
      </div>
    );
  // Matches the rendered height so content-visibility reserves the right space before a row paints.
  // A growing title is hinted at one line: a card that has not painted yet can be one line short.
  // Summed in px at the 16px default, then set in rem so the card grows with the interface font
  // size like its contents do.
  const cardHeight = `${sidebarCardHeightRem({
    middleFolds,
    bottomFolds,
    titleLine,
    reservesWrappedTitle: titleWraps && !titleGrows,
    captainLine: state.captainLine !== null,
  })}rem`;
  return {
    detailsTooltip,
    dragDestination,
    title,
    regeneratingStatus,
    issueBadge,
    terminalStatusIcon,
    draftIndicator,
    pinIndicator,
    hostPressureIcon,
    grantKeyBadge,
    projectFavicon,
    statusNode,
    titleWraps,
    titleLine,
    titleGrows,
    middleFolds,
    topLeading: renderLine(topTokens.slice(0, leadingTopTokens)),
    topRest: renderLine(topTokens.slice(leadingTopTokens)),
    titleLineItems: renderLine(tokensFor("middle")),
    metaLine,
    captainLineNode,
    cardHeight,
    timeInStatusSlot,
    statusInSlot,
    shows: (id: SidebarRowItemId) => !layout.hidden.some((token) => token.id === id),
    rowTimestamp:
      variantAction === "unsettle"
        ? resolveSettledThreadTimestamp(thread)
        : resolveThreadActivityTimestamp(thread),
  };
}

export type SidebarThreadRowLines = ReturnType<typeof buildSidebarThreadRowLines>;
