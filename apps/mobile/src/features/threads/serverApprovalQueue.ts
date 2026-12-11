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

export const activeApprovalRouteThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.withLabel("mobile-active-approval-route-thread"),
);

export function parseThreadRouteFromPathname(pathname: string): ScopedThreadRef | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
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

export function setActiveApprovalRoutePathname(pathname: string): void {
  const next = parseThreadRouteFromPathname(pathname);
  const current = appAtomRegistry.get(activeApprovalRouteThreadAtom);
  if (current?.environmentId === next?.environmentId && current?.threadId === next?.threadId) {
    return;
  }
  appAtomRegistry.set(activeApprovalRouteThreadAtom, next);
}

export function createGlobalServerApprovalsAtom(input: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly pendingRequestsAtom: (ref: ScopedThreadRef) => Atom.Atom<PendingThreadRequests | null>;
}) {
  let previous: ReadonlyArray<GlobalServerApprovalEntry> = [];
  return Atom.make((get) => {
    const entries: GlobalServerApprovalEntry[] = [];
    for (const thread of get(input.threadShellsAtom)) {
      if (!thread.hasPendingApprovals) continue;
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
  });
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
