import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  EnvironmentId,
  isServerApprovalRequestId,
  ThreadId,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";

export interface GlobalServerApprovalEntry {
  readonly thread: ScopedThreadRef;
  readonly threadTitle: string;
  readonly approval: ThreadPendingApproval;
}

export interface ApprovalNavigationRouteLike {
  readonly name: string;
  readonly params?: unknown;
}

export interface ApprovalNavigationStateLike {
  readonly index: number;
  readonly routes: ReadonlyArray<ApprovalNavigationRouteLike>;
}

export const activeApprovalRouteThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.withLabel("mobile-active-approval-route-thread"),
);

function readRouteStringParam(value: unknown): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

export function resolveActiveApprovalRouteThread(
  state: ApprovalNavigationStateLike | undefined,
): ScopedThreadRef | null {
  if (!state) return null;
  const topRoute = state.routes[state.index];
  if (!topRoute) return null;
  if (topRoute.name !== "Thread" && topRoute.name !== "ThreadInspectorFullscreen") {
    return null;
  }
  const params =
    topRoute.params !== null && typeof topRoute.params === "object"
      ? (topRoute.params as {
          readonly draft?: unknown;
          readonly environmentId?: unknown;
          readonly threadId?: unknown;
        })
      : null;
  if (!params) return null;
  if (topRoute.name === "Thread" && params.draft !== undefined && params.draft !== null) {
    return null;
  }
  const environmentId = readRouteStringParam(params.environmentId);
  const threadId = readRouteStringParam(params.threadId);
  if (environmentId === null || threadId === null) return null;
  return {
    environmentId: EnvironmentId.make(environmentId),
    threadId: ThreadId.make(threadId),
  };
}

export function parseThreadRouteFromPathname(pathname: string): ScopedThreadRef | null {
  const cleanPath = pathname.split(/[?#]/, 1)[0] ?? "";
  const match = /^\/threads\/([^/?#]+)\/([^/?#]+)\/?$/.exec(cleanPath);
  if (!match?.[1] || !match[2]) return null;
  try {
    const environmentId = decodeURIComponent(match[1]);
    const threadId = decodeURIComponent(match[2]);
    if (environmentId.length === 0 || threadId.length === 0) return null;
    return {
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    };
  } catch {
    return null;
  }
}

export function setActiveApprovalRouteThread(next: ScopedThreadRef | null): void {
  const current = appAtomRegistry.get(activeApprovalRouteThreadAtom);
  if (current?.environmentId === next?.environmentId && current?.threadId === next?.threadId) {
    return;
  }
  appAtomRegistry.set(activeApprovalRouteThreadAtom, next);
}

export function setActiveApprovalRoutePathname(pathname: string): void {
  setActiveApprovalRouteThread(parseThreadRouteFromPathname(pathname));
}

interface PendingApprovalThreadSummary {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
}

export function createGlobalServerApprovalsAtom(input: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
}) {
  let previousThreads: ReadonlyArray<PendingApprovalThreadSummary> = [];
  const pendingApprovalThreadsAtom = Atom.make((get) => {
    const next: PendingApprovalThreadSummary[] = [];
    for (const thread of get(input.threadShellsAtom)) {
      if (thread.archivedAt != null || !thread.hasPendingApprovals) continue;
      next.push({
        environmentId: thread.environmentId,
        id: thread.id,
        title: thread.title,
      });
    }
    if (
      next.length === previousThreads.length &&
      next.every((item, idx) => {
        const old = previousThreads[idx]!;
        return (
          old.environmentId === item.environmentId && old.id === item.id && old.title === item.title
        );
      })
    ) {
      return previousThreads;
    }
    previousThreads = next;
    return next;
  }).pipe(Atom.withLabel("mobile-global-server-approval-threads"));

  let previous: ReadonlyArray<GlobalServerApprovalEntry> = [];
  return Atom.make((get) => {
    const entries: GlobalServerApprovalEntry[] = [];
    for (const thread of get(pendingApprovalThreadsAtom)) {
      const ref: ScopedThreadRef = { environmentId: thread.environmentId, threadId: thread.id };
      const approvals = get(input.pendingRequestsAtom(ref))?.approvals ?? [];
      for (const approval of approvals) {
        if (!isServerApprovalRequestId(approval.requestId)) continue;
        entries.push({
          thread: ref,
          threadTitle: thread.title,
          approval,
        });
      }
    }
    entries.sort((left, right) => {
      const timeCmp = left.approval.createdAt.localeCompare(right.approval.createdAt);
      if (timeCmp !== 0) return timeCmp;
      return left.approval.requestId.localeCompare(right.approval.requestId);
    });
    if (
      entries.length === previous.length &&
      entries.every((entry, idx) => {
        const old = previous[idx]!;
        return (
          old.approval === entry.approval &&
          old.threadTitle === entry.threadTitle &&
          old.thread.environmentId === entry.thread.environmentId &&
          old.thread.threadId === entry.thread.threadId
        );
      })
    ) {
      return previous;
    }
    previous = entries;
    return entries;
  }).pipe(Atom.withLabel("mobile-global-server-approvals"));
}

export function selectOffscreenServerApprovals(
  entries: ReadonlyArray<GlobalServerApprovalEntry>,
  activeThread: ScopedThreadRef | null,
): ReadonlyArray<GlobalServerApprovalEntry> {
  if (activeThread === null) return entries;
  return entries.filter(
    (entry) =>
      entry.thread.environmentId !== activeThread.environmentId ||
      entry.thread.threadId !== activeThread.threadId,
  );
}

export function buildServerApprovalThreadHref(thread: ScopedThreadRef): string {
  return `/threads/${encodeURIComponent(String(thread.environmentId))}/${encodeURIComponent(String(thread.threadId))}`;
}

export function hasUnseenServerApproval(
  entries: ReadonlyArray<GlobalServerApprovalEntry>,
  dismissedIds: ReadonlySet<RuntimeRequestId>,
): boolean {
  return entries.some((entry) => !dismissedIds.has(entry.approval.requestId));
}

export function mergeDismissedServerApprovalIds(
  previous: ReadonlySet<RuntimeRequestId>,
  allEntries: ReadonlyArray<GlobalServerApprovalEntry>,
  dismissedNow: ReadonlyArray<GlobalServerApprovalEntry>,
): ReadonlySet<RuntimeRequestId> {
  const liveIds = new Set(allEntries.map((entry) => entry.approval.requestId));
  const next = new Set<RuntimeRequestId>();
  for (const id of previous) {
    if (liveIds.has(id)) next.add(id);
  }
  for (const entry of dismissedNow) {
    if (liveIds.has(entry.approval.requestId)) {
      next.add(entry.approval.requestId);
    }
  }
  return next;
}

export function reopenDismissedServerApprovalIds(
  previous: ReadonlySet<RuntimeRequestId>,
  allEntries: ReadonlyArray<GlobalServerApprovalEntry>,
  visibleEntries: ReadonlyArray<GlobalServerApprovalEntry>,
): ReadonlySet<RuntimeRequestId> {
  const liveIds = new Set(allEntries.map((entry) => entry.approval.requestId));
  const toReopen = new Set(visibleEntries.map((entry) => entry.approval.requestId));
  const next = new Set<RuntimeRequestId>();
  for (const id of previous) {
    if (liveIds.has(id) && !toReopen.has(id)) {
      next.add(id);
    }
  }
  return next;
}

export function selectActiveServerApprovalIndex(
  entries: ReadonlyArray<GlobalServerApprovalEntry>,
  selectedRequestId: RuntimeRequestId | null,
  dismissedIds: ReadonlySet<RuntimeRequestId>,
): number {
  if (entries.length === 0) return -1;
  if (selectedRequestId !== null) {
    const explicitIndex = entries.findIndex(
      (entry) => entry.approval.requestId === selectedRequestId,
    );
    if (explicitIndex >= 0) return explicitIndex;
  }
  const firstUnseenIndex = entries.findIndex(
    (entry) => !dismissedIds.has(entry.approval.requestId),
  );
  return firstUnseenIndex >= 0 ? firstUnseenIndex : 0;
}
