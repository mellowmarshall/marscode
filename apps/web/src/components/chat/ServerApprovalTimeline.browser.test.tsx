import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadPendingApprovalOption } from "@t3tools/client-runtime/state/thread-requests";
import { type LegendListRef } from "@legendapp/list/react";
import * as DateTime from "effect/DateTime";
import { createRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { fakeTimers, render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";
import { type PendingApproval } from "../../session-logic";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-12-09T13:02:12.352Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:server-approval-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "dark",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
    canOperateThread: true,
  };
}

function messageEntry(
  id: string,
  role: "user" | "assistant",
  text: string,
  runId: RunId | null,
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  };
}

function serverApprovalWorkEntry(
  requestId: RuntimeRequestId,
  prompt: string,
  reason: string,
  options: ReadonlyArray<ThreadPendingApprovalOption>,
  ordinal: number,
): Entry {
  const now = DateTime.makeUnsafe(Date.parse(CREATED_AT));
  const turnItemId = TurnItemId.make(`turn-item:${requestId}`);
  return {
    id: turnItemId,
    kind: "work",
    createdAt: CREATED_AT,
    entry: {
      id: turnItemId,
      createdAt: CREATED_AT,
      label: "Ship Queue · example_app",
      detail: prompt,
      tone: "tool",
      itemType: "approval_request",
      requestKind: "command",
      runId: null,
      projectedItem: {
        position: ordinal,
        visibility: "local",
        sourceThreadId: ThreadId.make("thread-dep"),
        sourceItemId: turnItemId,
        item: {
          id: turnItemId,
          threadId: ThreadId.make("thread-dep"),
          runId: null,
          nodeId: NodeId.make(`node:${requestId}`),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal,
          status: "waiting",
          title: "Ship Queue · example_app",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "approval_request",
          requestId,
          requestKind: "command",
          prompt,
          reason,
          appName: "Ship Queue · example_app",
          options,
        },
      },
    },
  } as Entry;
}

const FIXED_DEP_EXPIRES_ISO = "2026-12-09T13:11:57.352Z";
const FIXED_GUARD_EXPIRES_ISO = "2026-12-09T13:06:12.352Z";

describe("ServerApprovalTimeline browser rendering (#653)", () => {
  it("pins a pending server approval card visibly in the timeline footer with countdown and all primary buttons, even when its turn item sits before Run 1 or mid-run before a tall reply", async () => {
    using _timers = fakeTimers({ now: new Date(CREATED_AT) });
    const requestId = RuntimeRequestId.make(
      "server-approval:dep:example_app:checkout:abc123:example_app:report1:1796818819:boot:1",
    );
    const options: ReadonlyArray<ThreadPendingApprovalOption> = [
      {
        decision: "decline",
        label: "Defer (24h)",
        tone: "warning",
        inlinePrimary: true,
      },
      {
        decision: "accept",
        label: "Update",
        tone: "success",
        inlinePrimary: true,
      },
    ];
    const prompt = "Dependency hold · example_app:report1";
    const reason =
      "2 updates blocking ship: dex v2.42.0→v2.46.1, rust 1.95-bookworm→1.100-bookworm · Update to fix, or defer 24h to ship.";
    const expiresAt = FIXED_DEP_EXPIRES_ISO;

    const run1 = RunId.make("run-1");
    const run2 = RunId.make("run-2");
    const filler = Array.from(
      { length: 18 },
      (_, i) => `Line ${i + 1}: build summary detail.`,
    ).join("\n\n");
    const entries: Entry[] = [
      // Reproduces the legacy ordinal=1 placement before Run 1; must still render at the bottom with no duplicate.
      serverApprovalWorkEntry(requestId, prompt, reason, options, 1),
      messageEntry("u1", "user", "Ship initial feature", run1),
      messageEntry("a1", "assistant", filler, run1),
      messageEntry("u2", "user", "try again", run2),
      messageEntry("a2", "assistant", "Job 2521 is paused on the dependency gate.", run2),
    ];

    const approval: PendingApproval = {
      requestId,
      requestKind: "command",
      createdAt: CREATED_AT,
      expiresAt,
      detail: prompt,
      reason,
      appName: "Ship Queue · example_app",
      options,
      responseCapability: "live",
    };

    const onRespond = vi.fn(async () => undefined);
    const container = document.createElement("div");
    container.style.cssText = "height: 700px; width: 900px; display: flex; flex-direction: column;";

    await using screen = await render(
      <MessagesTimeline
        {...baseProps()}
        timelineEntries={entries}
        pendingApprovals={[approval]}
        // Even if the typing guard attempts to hold it, server approvals must remain visible.
        heldApprovalRequestIds={new Set([requestId])}
        onRespondToApproval={onRespond}
      />,
      { container },
    );

    const approvalRows = container.querySelectorAll('[data-v2-item-type="approval_request"]');
    expect(approvalRows.length).toBe(1);

    await expect.element(screen.getByText(prompt)).toBeVisible();
    await expect.element(screen.getByText("Waiting for approval")).toBeVisible();
    await expect.element(screen.getByText("9m 45s")).toBeVisible();

    const deferBtn = screen.getByRole("button", { name: "Defer (24h)" });
    const upgradeBtn = screen.getByRole("button", { name: "Update" });
    await expect.element(deferBtn).toBeVisible();
    await expect.element(upgradeBtn).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "More approval options" }))
      .not.toBeInTheDocument();

    await userEvent.click(upgradeBtn);
    expect(onRespond).toHaveBeenCalledWith(requestId, "accept");

    await userEvent.click(deferBtn);
    expect(onRespond).toHaveBeenCalledWith(requestId, "decline");
  });

  it("renders a server guard approval card with all 3 primary buttons on an empty System Approvals thread", async () => {
    using _timers = fakeTimers({ now: new Date(CREATED_AT) });
    const requestId = RuntimeRequestId.make("server-approval:guard:req-guard-1");
    const options: ReadonlyArray<ThreadPendingApprovalOption> = [
      { decision: "decline", label: "Deny", tone: "muted", inlinePrimary: true },
      { decision: "accept", label: "Approve once", tone: "success", inlinePrimary: true },
      {
        decision: "acceptForSession",
        label: "Approve for worktree (30m)",
        tone: "info",
        inlinePrimary: true,
      },
    ];
    const approval: PendingApproval = {
      requestId,
      requestKind: "command",
      createdAt: CREATED_AT,
      expiresAt: FIXED_GUARD_EXPIRES_ISO,
      detail: "git push --force-with-lease origin feat",
      reason: "Protected branch update",
      appName: "Host guard (git) · /worktree",
      options,
      responseCapability: "live",
    };

    const onRespond = vi.fn(async () => undefined);
    const container = document.createElement("div");
    container.style.cssText = "height: 600px; width: 900px; display: flex; flex-direction: column;";

    await using screen = await render(
      <MessagesTimeline
        {...baseProps()}
        timelineEntries={[]}
        pendingApprovals={[approval]}
        onRespondToApproval={onRespond}
      />,
      { container },
    );

    await expect
      .element(screen.getByText("Send a message to start the conversation."))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("git push --force-with-lease origin feat")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Deny" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Approve once" })).toBeVisible();
    const worktreeBtn = screen.getByRole("button", { name: "Approve for worktree (30m)" });
    await expect.element(worktreeBtn).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "More approval options" }))
      .not.toBeInTheDocument();

    await userEvent.click(worktreeBtn);
    expect(onRespond).toHaveBeenCalledWith(requestId, "acceptForSession");
  });

  it("renders a server approval decision notice as an inline system notification row rather than a user chat message bubble (#678)", async () => {
    using _timers = fakeTimers({ now: new Date(CREATED_AT) });
    const now = DateTime.makeUnsafe(Date.parse(CREATED_AT));
    const run1 = RunId.make("run-notify-1");
    const noticeId = TurnItemId.make(
      "turn-item:message:dep-decision%3Aserver-approval%3Adep%3Aexample%3A1%3Abranch_upgrade",
    );
    const noticeSummary = "Ship Queue: Update approved for this branch";
    const noticeDetail =
      "Ship Queue dependency hold (example:r1): the owner chose Update for the blocked dependencies in this branch.";
    const notificationItem = {
      id: noticeId,
      threadId: ThreadId.make("thread-dep"),
      runId: run1,
      nodeId: NodeId.make("node:run:1:root"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1_000_002,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "notification" as const,
      source: { kind: "system" as const },
      outcome: "completed" as const,
      summary: noticeSummary,
      detail: noticeDetail,
    };
    const entries: Entry[] = [
      messageEntry("u-notify-1", "user", "Ship this branch", run1),
      {
        id: noticeId,
        kind: "work",
        createdAt: CREATED_AT,
        entry: {
          id: noticeId,
          createdAt: CREATED_AT,
          runId: run1,
          label: noticeSummary,
          tone: "info",
          itemType: "notification",
          structuredPayload: notificationItem,
          projectedItem: {
            position: 1_000_002,
            visibility: "local",
            sourceThreadId: ThreadId.make("thread-dep"),
            sourceItemId: noticeId,
            item: notificationItem,
          },
        },
      } as Entry,
      messageEntry("a-notify-1", "assistant", "Applying the dependency update now.", run1),
    ];

    const container = document.createElement("div");
    container.style.cssText = "height: 600px; width: 900px; display: flex; flex-direction: column;";

    await using screen = await render(
      <MessagesTimeline {...baseProps()} timelineEntries={entries} pendingApprovals={[]} />,
      { container },
    );

    await expect.element(screen.getByText(noticeSummary)).toBeVisible();
    const userBubbles = [...container.querySelectorAll('[data-message-role="user"]')];
    expect(userBubbles).toHaveLength(1);
    expect(userBubbles[0]?.textContent).toContain("Ship this branch");
    expect(userBubbles[0]?.textContent).not.toContain("Ship Queue");
  });
});
