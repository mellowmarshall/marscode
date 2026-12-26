import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";

export function omitActivePendingApprovalRows(
  feed: ReadonlyArray<ThreadFeedEntry>,
  activePendingApprovals: ReadonlyArray<Pick<ThreadPendingApproval, "requestId">>,
): ReadonlyArray<ThreadFeedEntry> {
  if (activePendingApprovals.length === 0 || feed.length === 0) {
    return feed;
  }
  const activeIds = new Set(activePendingApprovals.map((approval) => approval.requestId));
  let changed = false;
  const next: ThreadFeedEntry[] = [];

  for (const entry of feed) {
    if (entry.type !== "activity-group") {
      next.push(entry);
      continue;
    }
    const hasActiveApproval = entry.activities.some((activity) => {
      const item = activity.projectedItem.item;
      return (
        item.type === "approval_request" &&
        item.status === "waiting" &&
        activeIds.has(item.requestId)
      );
    });
    if (!hasActiveApproval) {
      next.push(entry);
      continue;
    }
    changed = true;
    const remaining = entry.activities.filter((activity) => {
      const item = activity.projectedItem.item;
      return !(
        item.type === "approval_request" &&
        item.status === "waiting" &&
        activeIds.has(item.requestId)
      );
    });
    if (remaining.length > 0) {
      next.push({ ...entry, activities: remaining });
    }
  }

  return changed ? next : feed;
}
