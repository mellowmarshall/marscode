import { useAtomMount } from "@effect/atom-react";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  formatWorkingDurationLabel,
  resolveThreadProviderStack,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { isAntigravityInstanceId } from "@t3tools/shared/antigravityPool";
import { formatModelSlugName } from "@t3tools/shared/model";
import {
  ArrowRightLeftIcon,
  CircleAlertIcon,
  FolderGit2Icon,
  GitBranchIcon,
  TerminalIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { useSyncExternalStore } from "react";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { visibleClock } from "~/lib/visibleClock";
import { textDirection } from "~/textDirection";
import { useNowMinute } from "../../hooks/useNowMinute";
import type { MessageResolver } from "../../i18n/messages";
import { shouldShowInstanceBadge, type ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { vcsBranchRevalidation, vcsEnvironment } from "../../state/vcs";
import type { SidebarThreadSummary } from "../../types";
import { formatWorktreePathForDisplay } from "../../worktreeCleanup";
import { resolveLocalCheckoutBranchMismatch } from "../BranchToolbar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { useRetainedValue, withoutRemovedCheckout } from "../Sidebar.logic";
import { ThreadHoverCard } from "../ThreadHoverCard";
import {
  ThreadPullRequestsMiniList,
  type TerminalStatusIndicator,
} from "../ThreadStatusIndicators";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { MiddleTruncate } from "../ui/middle-truncate";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarThreadHostPressureLine } from "./SidebarThreadHostPressure";

// The fields thread rows show. Provider status pushes refresh `checkedAt`,
// status and auth on every provider; leaving those out keeps each
// environment's map, and every memoized row, stable across them.
export type SidebarProviderEntry = Pick<
  ProviderInstanceEntry,
  | "instanceId"
  | "driverKind"
  | "enabled"
  | "displayName"
  | "initials"
  | "accentColor"
  | "isPooledAntigravity"
  | "acpRegistryAgentId"
  | "acpRegistryIconUrl"
  | "models"
>;

export function PendingSyncLabel() {
  return (
    <SharedTooltipTrigger
      render={<span />}
      label={
        <>
          <T>Waiting to sync with its environment</T>
        </>
      }
    >
      <T>Pending</T>
    </SharedTooltipTrigger>
  );
}

// Subscribes to the minute tick itself, so only the label re-renders each
// minute. The minute is passed as the clock so it is the formatter's input.
export function RelativeTimeLabel(props: { timestamp: string | null }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return props.timestamp === null
    ? null
    : formatCompactRelativeTime(props.timestamp, m, Date.parse(`${nowMinute}:00.000Z`));
}

export function WorkingDuration(props: { environmentId: EnvironmentId; startedAt: string | null }) {
  const startedMs = props.startedAt !== null ? Date.parse(props.startedAt) : Number.NaN;
  if (Number.isNaN(startedMs)) return null;
  return <WorkingDurationLabel environmentId={props.environmentId} startedMs={startedMs} />;
}

// Self-ticking on the shared clock, keeping the snapshot stable until the displayed duration changes.
function WorkingDurationLabel(props: { environmentId: EnvironmentId; startedMs: number }) {
  const readShownMs = () =>
    workingDurationShownMs(
      toServerClock(props.environmentId, secondTick.getSnapshot()) - props.startedMs,
    );
  const clock = visibleClock(secondTick, useOwnerWindow());
  const shownMs = useSyncExternalStore(clock.subscribe, readShownMs, readShownMs);
  const messages = useMessages();
  return <span className="tabular-nums">{formatWorkingDurationLabel(shownMs, messages)}</span>;
}

function terminalProcessLabel(count: number, resolve: MessageResolver): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} terminal process running`,
        other: part`${{ count }} terminal processes running`,
      },
    )}`,
  );
}

export function useSidebarThreadGitAndModel(params: {
  thread: SidebarThreadSummary;
  project: EnvironmentProject | null;
  leaseLiveStatus: boolean;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
}) {
  const { thread, project, leaseLiveStatus, providerEntryByInstanceId } = params;
  const gitCwd = thread.worktreePath ?? project?.workspaceRoot ?? null;
  const branchTarget =
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? { environmentId: thread.environmentId, cwd: gitCwd }
      : null;
  const gitStatus = useEnvironmentQuery(
    branchTarget === null
      ? null
      : vcsEnvironment.branch({
          environmentId: branchTarget.environmentId,
          input: { cwd: branchTarget.cwd },
        }),
  );
  useAtomMount(vcsBranchRevalidation(branchTarget));
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const checkoutThread = withoutRemovedCheckout(thread, visibleGitStatus, project);
  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    providerEntry.isPooledAntigravity !== true &&
    shouldShowInstanceBadge(providerEntry, providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : formatModelSlugName(thread.modelSelection.model);

  return {
    checkoutThread,
    checkoutIsRepo: visibleGitStatus?.isRepo ?? null,
    branchMismatch,
    modelInstanceId,
    providerEntry,
    showInstanceBadge,
    modelLabel,
  };
}

const THREAD_PROVIDER_STACK_PRIOR_LIMIT = 2;

function hasPooledAntigravity(
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>,
): boolean {
  for (const entry of providerEntryByInstanceId.values()) {
    if (entry.isPooledAntigravity === true) return true;
  }
  return false;
}

function isPooledAntigravityInstanceId(
  instanceId: string,
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>,
  poolingActive: boolean,
): boolean {
  if (!poolingActive) return false;
  const entry = providerEntryByInstanceId.get(instanceId);
  if (entry !== undefined) {
    return entry.isPooledAntigravity === true || entry.driverKind === "antigravity";
  }
  return isAntigravityInstanceId([], instanceId);
}

function resolveCollapsedPriorHistory(
  history: ReadonlyArray<string>,
  currentInstanceId: string,
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>,
): ReadonlyArray<string> {
  const poolingActive = hasPooledAntigravity(providerEntryByInstanceId);
  if (!poolingActive) {
    return history.filter((instanceId) => instanceId !== currentInstanceId);
  }
  const currentIsAgy = isPooledAntigravityInstanceId(
    currentInstanceId,
    providerEntryByInstanceId,
    true,
  );
  const collapsed: string[] = [];
  let seenAgyIndex = -1;
  for (const instanceId of history) {
    if (instanceId === currentInstanceId) continue;
    if (isPooledAntigravityInstanceId(instanceId, providerEntryByInstanceId, true)) {
      if (currentIsAgy) continue;
      if (seenAgyIndex >= 0) {
        collapsed[seenAgyIndex] = instanceId;
      } else {
        seenAgyIndex = collapsed.length;
        collapsed.push(instanceId);
      }
      continue;
    }
    collapsed.push(instanceId);
  }
  return collapsed;
}

export function SidebarProviderStack(props: {
  thread: SidebarThreadSummary;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
}) {
  const stack = resolveThreadProviderStack(props.thread);
  const currentInstanceId = stack[stack.length - 1]!;
  const currentEntry = props.providerEntryByInstanceId.get(currentInstanceId) ?? null;
  if (currentEntry === null) return null;
  const poolingActive = hasPooledAntigravity(props.providerEntryByInstanceId);
  const showInstanceBadge =
    currentEntry.isPooledAntigravity !== true &&
    shouldShowInstanceBadge(currentEntry, props.providerEntryByInstanceId.values());
  const current = (
    <ProviderInstanceIcon
      driverKind={currentEntry.driverKind}
      displayName={currentEntry.displayName}
      accentColor={currentEntry.accentColor}
      acpRegistryAgentId={currentEntry.acpRegistryAgentId}
      acpRegistryIconUrl={currentEntry.acpRegistryIconUrl}
      showBadge={showInstanceBadge}
      badgeText={currentEntry.initials}
      size="compact"
      iconClassName="opacity-60"
    />
  );
  const priorStack = resolveCollapsedPriorHistory(
    props.thread.providerInstanceHistory,
    currentInstanceId,
    props.providerEntryByInstanceId,
  ).slice(-THREAD_PROVIDER_STACK_PRIOR_LIMIT);
  if (priorStack.length === 0) {
    return <span className="inline-flex shrink-0 items-center">{current}</span>;
  }
  return (
    <span className="inline-flex shrink-0 items-center">
      {priorStack.map((instanceId) => {
        const entry = props.providerEntryByInstanceId.get(instanceId);
        if (
          entry === undefined &&
          isPooledAntigravityInstanceId(instanceId, props.providerEntryByInstanceId, poolingActive)
        ) {
          return (
            <ProviderInstanceIcon
              key={instanceId}
              className="-mr-1.5 [mask-image:radial-gradient(circle_at_0.78125rem_50%,transparent_0.5625rem,black_0.59375rem)]"
              driverKind={ProviderDriverKind.make("antigravity")}
              displayName="Antigravity"
              iconClassName="size-3 opacity-35 grayscale"
            />
          );
        }
        if (entry === undefined) return null;
        return (
          <ProviderInstanceIcon
            key={instanceId}
            // The next icon overlaps this one. The mask cuts a circle around that icon's whole box
            // out of it, in rem so the cut follows the interface font size.
            className="-mr-1.5 [mask-image:radial-gradient(circle_at_0.78125rem_50%,transparent_0.5625rem,black_0.59375rem)]"
            driverKind={entry.driverKind}
            displayName={entry.displayName}
            acpRegistryAgentId={entry.acpRegistryAgentId}
            acpRegistryIconUrl={entry.acpRegistryIconUrl}
            iconClassName="size-3 opacity-35 grayscale"
          />
        );
      })}
      {current}
    </span>
  );
}

export function SidebarThreadTooltip({
  thread,
  project,
  projectIconFallbacks = [],
  projectDisplayName,
  environmentLabel,
  environmentMachine,
  providerEntry,
  providerEntryByInstanceId,
  showInstanceBadge,
  modelInstanceId,
  modelLabel,
  branchMismatch,
  terminalStatus,
  terminalProcessCount,
}: {
  thread: SidebarThreadSummary;
  project: ProjectFaviconProject | null;
  projectIconFallbacks?: ReadonlyArray<ProjectFaviconProject> | undefined;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntry: SidebarProviderEntry | null;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  showInstanceBadge: boolean;
  modelInstanceId: string;
  modelLabel: string;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
  terminalStatus: TerminalStatusIndicator | null;
  terminalProcessCount: number;
}) {
  const driverKind = providerEntry?.driverKind ?? null;
  const worktreePath = thread.worktreePath?.trim();
  const poolingActive = hasPooledAntigravity(providerEntryByInstanceId);
  const previousProviderNames = resolveCollapsedPriorHistory(
    thread.providerInstanceHistory,
    modelInstanceId,
    providerEntryByInstanceId,
  ).map((instanceId) => {
    const entry = providerEntryByInstanceId.get(instanceId);
    if (entry !== undefined) return entry.displayName;
    if (isPooledAntigravityInstanceId(instanceId, providerEntryByInstanceId, poolingActive)) {
      return "Antigravity";
    }
    return instanceId;
  });
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const gt = useGT();
  const m = useMessages();
  return (
    <ThreadHoverCard
      title={thread.title}
      footer={
        supportsMultiplePullRequests &&
        thread.pullRequests.some((link) => link.source !== "stack-dismissed") ? (
          <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
            <ThreadPullRequestsMiniList
              environmentId={thread.environmentId}
              projectId={thread.projectId}
              pullRequests={thread.pullRequests}
            />
          </div>
        ) : null
      }
    >
      {thread.captain?.status ? (
        <div className="text-foreground/75" dir={textDirection(thread.captain.status)}>
          {thread.captain.status}
        </div>
      ) : null}
      {projectDisplayName ? (
        <div className="flex min-w-0 items-center gap-2">
          {project ? (
            <ProjectFavicon
              project={project}
              fallbackProjects={projectIconFallbacks}
              className="size-3 shrink-0"
            />
          ) : null}
          <div
            className="min-w-0 truncate text-foreground/75"
            dir={textDirection(projectDisplayName)}
          >
            {projectDisplayName}
          </div>
        </div>
      ) : null}
      {environmentLabel ? (
        <div className="flex min-w-0 items-center gap-2">
          <EnvironmentMachineIcon
            kind={environmentMachine}
            className="size-3 shrink-0 stroke-muted-foreground"
          />
          <div
            className="min-w-0 truncate text-foreground/75"
            dir={textDirection(environmentLabel)}
          >
            {environmentLabel}
          </div>
        </div>
      ) : null}
      {thread.branch ? (
        <div className="flex min-w-0 items-center gap-2">
          <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
          <MiddleTruncate value={thread.branch} className="flex" />
        </div>
      ) : null}
      {worktreePath ? (
        <div className="flex min-w-0 items-center gap-2">
          <FolderGit2Icon className="size-3 shrink-0 stroke-muted-foreground" />
          <MiddleTruncate value={formatWorktreePathForDisplay(worktreePath)} className="flex" />
        </div>
      ) : null}
      <SidebarThreadHostPressureLine environmentId={thread.environmentId} threadId={thread.id} />
      {branchMismatch ? (
        <div className="flex min-w-0 items-start gap-2 text-warning">
          <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
          <div className="min-w-0 flex-1 wrap-break-word">
            <T>You're currently checked out on another branch.</T>
          </div>
        </div>
      ) : null}
      {driverKind ? (
        <div className="flex min-w-0 items-center gap-2">
          <ProviderInstanceIcon
            driverKind={driverKind}
            displayName={
              providerEntry?.displayName ?? thread.runtime?.providerName ?? modelInstanceId
            }
            accentColor={providerEntry?.accentColor}
            acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
            acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
            showBadge={showInstanceBadge && providerEntry?.accentColor !== undefined}
            badgeContent="none"
            badgeClassName="h-2 min-w-2 px-0"
            iconClassName="size-3 shrink-0 opacity-60"
          />
          <div className="min-w-0 truncate text-foreground/75">
            {showInstanceBadge && providerEntry
              ? `${modelLabel} · ${providerEntry.displayName}`
              : modelLabel}
          </div>
        </div>
      ) : null}
      {previousProviderNames.length > 0 ? (
        <div className="flex min-w-0 items-center gap-2">
          <ArrowRightLeftIcon className="size-3 shrink-0 stroke-muted-foreground" />
          <div className="min-w-0 truncate text-foreground/75">
            <T>
              Handed off from <Var>{previousProviderNames.join(", ")}</Var>
            </T>
          </div>
        </div>
      ) : null}
      {terminalStatus ? (
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon aria-hidden className={cn("size-3 shrink-0", terminalStatus.colorClass)} />
          <div className="min-w-0 truncate text-foreground/75">
            {terminalProcessLabel(terminalProcessCount, m)}
          </div>
        </div>
      ) : null}
      {thread.runtime?.lastError ? (
        <div
          className={cn(
            "flex min-w-0 items-center gap-2",
            thread.runtime.lastErrorClass === "usage_limit" ? "text-warning" : "text-error",
          )}
        >
          <CircleAlertIcon className="size-3 shrink-0 stroke-current" />
          <div className="min-w-0 truncate">
            {thread.runtime.lastErrorClass === "usage_limit"
              ? gt`Usage limit reached`
              : gt`Error occurred`}
          </div>
        </div>
      ) : null}
    </ThreadHoverCard>
  );
}
