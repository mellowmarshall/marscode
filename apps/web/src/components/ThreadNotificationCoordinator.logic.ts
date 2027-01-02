import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  effectiveSnoozed,
  hasUnseenPermissionDenial,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import { resolveSidebarThreadStatus, type SidebarThreadStatus } from "./Sidebar.logic";

export type ThreadNotificationKind = "input" | "completion";

export interface ThreadNotificationObservation {
  /** Status and request key, or status and run without a request, while the thread needs attention. */
  readonly attention: string | null;
  /** The pending request's id, when it has one; null whenever attention is. */
  readonly requestId: string | null;
  /** The thread is idle and its latest run completed. */
  readonly settled: boolean;
  /** When the latest run completed, if it did. */
  readonly completedAt: number | null;
  /** The latest run answers a background-work progress wake, like a Monitor line. */
  readonly backgroundWake: boolean;
}

export interface ThreadNotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  /** A captain or parent that answers its requests. */
  readonly underParent: boolean;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: SidebarThreadStatus;
}

export function deriveThreadNotificationState(
  environmentId: EnvironmentId,
  rawThread: OrchestrationV2ThreadShell,
  subagentRequest: PendingSubagentRequest | null,
  underParent = false,
): ThreadNotificationState {
  const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
  const sideChat = rawThread.lineage.sideChat === true;
  // A waiting guest must not hide a side chat's result, or answering them announces it again.
  let status = resolveSidebarThreadStatus(
    sideChat ? { ...thread, pendingGuestMessageCount: 0 } : thread,
  );
  if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
  // Requests of a side chat, and of a captain's thread, notify through its parent.
  const needsAttention =
    status === "failed" ||
    status === "limited" ||
    (!sideChat &&
      !underParent &&
      (status === "input" || status === "action" || status === "request" || status === "approval"));
  const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
  // Queued messages become the latest run while a request stays pending, so a request
  // with an id is keyed by that id alone and announces once.
  const attention = !needsAttention
    ? null
    : requestId !== null
      ? `${status}:${requestId}`
      : `${thread.latestRun?.runId ?? ""}:${status}`;
  const completed = status === "ready" && thread.latestRun?.status === "completed";
  const settled =
    completed && (hasUnseenPermissionDenial(thread) || !monitorHoldsWakeCompletion(rawThread));
  const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
  const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
  return {
    raw: rawThread,
    underParent,
    subagentRequest,
    thread,
    status,
    attention,
    requestId,
    settled,
    completedAt: settled ? completedAt : null,
    backgroundWake: rawThread.latestRunBackgroundWake === true,
  };
}

export function threadNotificationTitle(
  kind: ThreadNotificationKind,
  status: SidebarThreadStatus,
  m: MessageResolver = mSource,
): string {
  if (kind === "completion") return m(msg("Thread completed"));
  if (status === "approval") return m(msg("Approval needed"));
  if (status === "limited") return m(msg("Usage limit reached"));
  if (status === "failed") return m(msg("Thread failed"));
  if (status === "request") return m(msg("Guest request"));
  return m(msg("Input needed"));
}

/** Matches the push relay's completion confirmation: a final wake can start right after a progress wake. */
export const RELEASED_COMPLETION_GRACE_MS = 5_000;

/**
 * Whether completion notifications are suppressed by snooze. A completion that landed
 * during the snooze stays suppressed even when its update is processed after the wake.
 */
export function isSnoozedForNotification(
  thread: ThreadSnoozeShell,
  completedAt: number | null,
  now: number,
): boolean {
  if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) return true;
  if (completedAt === null) return false;
  if (thread.snoozedAt != null && completedAt < Date.parse(thread.snoozedAt)) return false;
  return effectiveSnoozed(thread, { now: new Date(completedAt).toISOString() });
}

export function createThreadNotificationGate<Key>(
  notify: (key: Key, kind: ThreadNotificationKind) => void,
) {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map<Key, number>();
  // Wake completions waiting out the grace, by completion time; no timer while paused.
  const releases = new Map<
    Key,
    { readonly at: number; readonly timer: ReturnType<typeof setTimeout> | undefined }
  >();
  const release = (key: Key, at: number) => {
    const timer = setTimeout(() => {
      releases.delete(key);
      handled.set(key, at);
      notify(key, "completion");
    }, RELEASED_COMPLETION_GRACE_MS);
    releases.set(key, { at, timer });
  };
  const skip = (key: Key, at: number | null) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  const cancel = (key: Key) => {
    clearTimeout(releases.get(key)?.timer);
    releases.delete(key);
  };
  // Attention keys with a request id seen since the thread last stopped needing attention.
  const attended = new Map<Key, Set<string>>();
  const attend = (
    key: Key,
    prior: ThreadNotificationObservation | undefined,
    next: ThreadNotificationObservation,
  ): boolean => {
    if (next.attention === null) {
      attended.delete(key);
      return false;
    }
    if (next.requestId === null) return next.attention !== prior?.attention;
    const seen = attended.get(key);
    if (seen?.has(next.attention)) return false;
    if (seen) seen.add(next.attention);
    else attended.set(key, new Set([next.attention]));
    return true;
  };
  return {
    observe(
      key: Key,
      prior: ThreadNotificationObservation | undefined,
      next: ThreadNotificationObservation,
      options: { readonly archived: boolean; readonly quiet: boolean; readonly snoozed: boolean },
    ): void {
      // The grace survives updates that keep the wake's completion; anything else cancels it.
      const pending = releases.get(key);
      const silenced = options.archived || options.quiet || options.snoozed;
      if (pending?.at === next.completedAt && !silenced) {
        if (pending.timer === undefined) release(key, pending.at);
        return;
      }
      cancel(key);
      // The first sighting, archived or snoozed threads, and stopped or silent runs never notify completion.
      if (!prior || silenced) skip(key, next.completedAt);
      const fresh = attend(key, prior, next);
      if (!prior || options.archived) return;
      if (fresh) {
        notify(key, "input");
        return;
      }
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handled.get(key) ?? -Infinity)) return;
      if (next.backgroundWake) {
        release(key, at);
        return;
      }
      handled.set(key, at);
      notify(key, "completion");
    },
    /** Stops grace timers while the snapshot is stale; the next observation restarts or drops them. */
    pause(): void {
      for (const [key, { at, timer }] of releases) {
        clearTimeout(timer);
        releases.set(key, { at, timer: undefined });
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
      for (const key of releases.keys()) if (!keys.has(key)) cancel(key);
      for (const key of attended.keys()) if (!keys.has(key)) attended.delete(key);
    },
    clear(): void {
      for (const key of releases.keys()) cancel(key);
      handled.clear();
      attended.clear();
    },
  };
}
