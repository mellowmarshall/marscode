import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { omitActivePendingApprovalRows } from "./approvalFeedFilter.ts";
import { requiredScopesForApproval, SERVER_APPROVAL_REQUIRED_SCOPES } from "./approvalScopes.ts";
import {
  makeSharedSheetCoordinator,
  runSharedSheetDismiss,
  type SharedSheetOwner,
} from "../../ui/sharedSheetState.ts";
import {
  buildServerApprovalThreadHref,
  hasUnseenServerApproval,
  mergeDismissedServerApprovalIds,
  reopenDismissedServerApprovalIds,
  selectActiveServerApprovalIndex,
  selectOffscreenServerApprovals,
  type GlobalServerApprovalEntry,
} from "./serverApprovalQueue.ts";

function makeEntry(
  requestId: string,
  threadId = "thread-1",
  createdAt = "2026-12-26T00:00:00.000Z",
): GlobalServerApprovalEntry {
  return {
    thread: {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make(threadId),
    },
    threadTitle: "Ops",
    approval: {
      requestId: RuntimeRequestId.make(requestId),
      createdAt,
      requestKind: "command",
      detail: "rm -rf build",
      responseCapability: "live",
    } as GlobalServerApprovalEntry["approval"],
  };
}

describe("approvalPermissions", () => {
  it("requires all 3 scopes for server-approval requests and 1 scope otherwise", () => {
    expect(SERVER_APPROVAL_REQUIRED_SCOPES).toEqual([
      AuthOrchestrationOperateScope,
      AuthTerminalOperateScope,
      AuthAccessWriteScope,
    ]);
    expect(requiredScopesForApproval(RuntimeRequestId.make("server-approval:req-1"))).toEqual(
      SERVER_APPROVAL_REQUIRED_SCOPES,
    );
    expect(requiredScopesForApproval(RuntimeRequestId.make("req-1"))).toEqual([
      AuthOrchestrationOperateScope,
    ]);
  });
});

describe("serverApprovalQueue", () => {
  it("filters offscreen entries only when viewing that thread directly", () => {
    const a = makeEntry("server-approval:a", "thread-1");
    const b = makeEntry("server-approval:b", "thread-2");
    expect(selectOffscreenServerApprovals([a, b], "Chats", a.thread)).toEqual([a, b]);
    expect(selectOffscreenServerApprovals([a, b], "Thread", a.thread)).toEqual([b]);
    expect(selectOffscreenServerApprovals([a, b], "ThreadReview", b.thread)).toEqual([a]);
    expect(buildServerApprovalThreadHref(a.thread)).toBe("/threads/env-1/thread-1");
  });

  it("tracks dismissed and reopened ids against live entries", () => {
    const a = makeEntry("server-approval:a", "thread-1");
    const b = makeEntry("server-approval:b", "thread-2");
    const dismissed = mergeDismissedServerApprovalIds(new Set(), [a, b], [a]);
    expect(hasUnseenServerApproval([a], dismissed)).toBe(false);
    expect(hasUnseenServerApproval([a, b], dismissed)).toBe(true);
    expect(selectActiveServerApprovalIndex([a, b], null, dismissed)).toBe(1);
    const reopened = reopenDismissedServerApprovalIds(dismissed, [a, b], [a]);
    expect(hasUnseenServerApproval([a], reopened)).toBe(true);
  });
});

describe("approvalFeedFilter", () => {
  it("removes waiting approval_request activities that match active pending approvals", () => {
    const feed = [
      {
        type: "activity-group",
        id: "g1",
        activities: [
          {
            projectedItem: {
              item: {
                type: "approval_request",
                status: "waiting",
                requestId: RuntimeRequestId.make("server-approval:a"),
              },
            },
          },
          {
            projectedItem: {
              item: {
                type: "approval_request",
                status: "completed",
                requestId: RuntimeRequestId.make("server-approval:b"),
              },
            },
          },
        ],
      },
    ] as unknown as Parameters<typeof omitActivePendingApprovalRows>[0];
    const filtered = omitActivePendingApprovalRows(feed, [
      { requestId: RuntimeRequestId.make("server-approval:a") },
    ]);
    expect(filtered).toHaveLength(1);
    const group = filtered[0] as {
      readonly activities: ReadonlyArray<{
        readonly projectedItem: { readonly item: { readonly requestId: string } };
      }>;
    };
    expect(group.activities).toHaveLength(1);
    expect(group.activities[0]!.projectedItem.item.requestId).toBe("server-approval:b");
  });
});

describe("sharedSheetCoordinator", () => {
  it("runs cleanup for displaced owners on Android without changing the new owner or minimizing", () => {
    const sheets = makeSharedSheetCoordinator({ stacked: false });
    const signIn = sheets.claim("mcp-sign-in");
    expect(sheets.owns("mcp-sign-in", signIn.token)).toBe(true);

    const palette = sheets.claim("command-palette");
    expect(sheets.has("mcp-sign-in", signIn.token)).toBe(false);
    expect(sheets.owns("mcp-sign-in", signIn.token)).toBe(false);
    expect(sheets.dismiss("mcp-sign-in", signIn.token)).toEqual({
      changed: false,
      top: palette,
    });
    const observedOwners: Array<SharedSheetOwner | null> = [];
    let displacedDismissed = 0;
    expect(
      runSharedSheetDismiss(
        sheets,
        "mcp-sign-in",
        signIn.token,
        (top) => observedOwners.push(top),
        () => {
          displacedDismissed += 1;
        },
      ),
    ).toBe(true);
    expect(displacedDismissed).toBe(1);
    expect(observedOwners).toEqual([]);
    expect(sheets.getCurrent()).toEqual(palette);

    let activeDismissed = 0;
    expect(
      runSharedSheetDismiss(
        sheets,
        "command-palette",
        palette.token,
        (top) => observedOwners.push(top),
        () => {
          activeDismissed += 1;
        },
      ),
    ).toBe(true);
    expect(activeDismissed).toBe(1);
    expect(observedOwners).toEqual([null]);
    expect(sheets.getCurrent()).toBeNull();
  });

  it("suppresses stale onDismiss when the same owner re-claims after replacement", () => {
    const sheets = makeSharedSheetCoordinator({ stacked: false });
    const first = sheets.claim("mcp-sign-in");
    sheets.claim("command-palette");
    const second = sheets.claim("mcp-sign-in");

    let staleDismissed = 0;
    expect(
      runSharedSheetDismiss(
        sheets,
        "mcp-sign-in",
        first.token,
        () => {},
        () => {
          staleDismissed += 1;
        },
      ),
    ).toBe(false);
    expect(staleDismissed).toBe(0);
    expect(sheets.getCurrent()).toEqual(second);
  });

  it("suppresses stale queue dismissal after rapid reopen without programmatic dismiss", () => {
    const sheets = makeSharedSheetCoordinator({ stacked: false });
    const first = sheets.claim("queue");
    const second = sheets.claim("queue");

    let staleDismissed = 0;
    expect(
      runSharedSheetDismiss(
        sheets,
        "queue",
        first.token,
        () => {},
        () => {
          staleDismissed += 1;
        },
      ),
    ).toBe(false);
    expect(staleDismissed).toBe(0);
    expect(sheets.getCurrent()).toEqual(second);
  });

  it("suppresses stale queue dismissal after rapid programmatic dismiss and reopen", () => {
    const sheets = makeSharedSheetCoordinator({ stacked: false });
    const first = sheets.claim("queue");
    expect(sheets.dismiss("queue")).toEqual({ changed: true, top: null });
    const second = sheets.claim("queue");

    let dismissed = 0;
    expect(
      runSharedSheetDismiss(
        sheets,
        "queue",
        first.token,
        () => {},
        () => {
          dismissed += 1;
        },
      ),
    ).toBe(false);
    expect(dismissed).toBe(0);
    expect(sheets.getCurrent()).toEqual(second);
  });

  it("still runs programmatic onDismiss on Android if a different sheet claims before callback", () => {
    const sheets = makeSharedSheetCoordinator({ stacked: false });
    const palette = sheets.claim("command-palette");
    expect(sheets.dismiss("command-palette")).toEqual({ changed: true, top: null });
    const approval = sheets.claim("server-approval");

    const observedOwners: Array<SharedSheetOwner | null> = [];
    let paletteDismissed = 0;
    expect(
      runSharedSheetDismiss(
        sheets,
        "command-palette",
        palette.token,
        (top) => observedOwners.push(top),
        () => {
          paletteDismissed += 1;
        },
      ),
    ).toBe(true);
    expect(paletteDismissed).toBe(1);
    expect(observedOwners).toEqual([]);
    expect(sheets.getCurrent()).toEqual(approval);
  });

  it("tracks covered sheets on iOS, preserves underlying ownership, and runs programmatic onDismiss", () => {
    const sheets = makeSharedSheetCoordinator({ stacked: true });
    const approval = sheets.claim("server-approval");
    const palette = sheets.claim("command-palette");
    expect(sheets.has("server-approval", approval.token)).toBe(true);
    expect(sheets.owns("server-approval", approval.token)).toBe(false);
    expect(sheets.getCurrent()).toEqual(palette);
    expect(sheets.dismiss("server-approval", approval.token)).toEqual({
      changed: false,
      top: palette,
    });

    expect(sheets.dismiss("command-palette")).toEqual({ changed: true, top: approval });
    expect(sheets.getCurrent()).toEqual(approval);
    expect(sheets.owns("server-approval", approval.token)).toBe(true);

    const observedOwners: Array<SharedSheetOwner | null> = [];
    let paletteDismissed = 0;
    expect(
      runSharedSheetDismiss(
        sheets,
        "command-palette",
        palette.token,
        (top) => observedOwners.push(top),
        () => {
          paletteDismissed += 1;
        },
      ),
    ).toBe(true);
    expect(paletteDismissed).toBe(1);
    expect(observedOwners).toEqual([]);
    expect(sheets.getCurrent()).toEqual(approval);

    let approvalDismissed = 0;
    expect(
      runSharedSheetDismiss(
        sheets,
        "server-approval",
        approval.token,
        (top) => observedOwners.push(top),
        () => {
          approvalDismissed += 1;
        },
      ),
    ).toBe(true);
    expect(approvalDismissed).toBe(1);
    expect(observedOwners).toEqual([null]);
    expect(sheets.getCurrent()).toBeNull();
  });
});
