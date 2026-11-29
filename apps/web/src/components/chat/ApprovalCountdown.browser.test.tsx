import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type { ContextType } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import type { ChildThreadDevtoolsApproval } from "../../devtools/threadApprovals";
import type { PendingApproval } from "../../session-logic";
import { ChildThreadApprovals } from "./ChildThreadApprovals";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { TimelineRowCtx } from "./timelineRowContext";

const FIXED_NOW_ISO = "2026-11-28T20:00:00.000Z";
const FIXED_EXPIRES_ISO = "2026-11-28T20:03:05.000Z";

function makeContext(): ContextType<typeof TimelineRowCtx> {
  return {
    respondingRequestIds: [],
    canOperateThread: true,
    onRespondToApproval: async () => undefined,
  } as unknown as ContextType<typeof TimelineRowCtx>;
}

function makeApproval(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    requestId: RuntimeRequestId.make("devtools:guard:req-inline-1"),
    requestKind: "command",
    createdAt: FIXED_NOW_ISO,
    detail: "git push --force",
    responseCapability: "live",
    ...overrides,
  };
}

describe("TimelinePendingApprovalRow countdown", () => {
  it("renders a live countdown next to Waiting for approval when expiresAt is present", async () => {
    using _timers = fakeTimers({ now: new Date(FIXED_NOW_ISO) });
    await using _screen = await render(
      <TimelineRowCtx value={makeContext()}>
        <TimelinePendingApprovalRow approval={makeApproval({ expiresAt: FIXED_EXPIRES_ISO })} />
      </TimelineRowCtx>,
    );
    await expect.element(page.getByText("Waiting for approval")).toBeVisible();
    const countdown = page.getByTestId("approval-countdown");
    await expect.element(countdown).toBeVisible();
    expect(countdown.element().textContent).toBe("3m 5s");
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(countdown.element().textContent).toBe("3m 4s");
  });

  it("falls back cleanly without a countdown when expiresAt is absent", async () => {
    await using _screen = await render(
      <TimelineRowCtx value={makeContext()}>
        <TimelinePendingApprovalRow approval={makeApproval()} />
      </TimelineRowCtx>,
    );
    await expect.element(page.getByText("Waiting for approval")).toBeVisible();
    expect(document.querySelector("[data-testid='approval-countdown']")).toBeNull();
  });
});

describe("ChildThreadApprovals devtools countdown", () => {
  it("renders a live ticking countdown on a child devtools approval banner", async () => {
    using _timers = fakeTimers({ now: new Date(FIXED_NOW_ISO) });
    const envId = EnvironmentId.make("env-local");
    const parentThreadId = ThreadId.make("thread-parent");
    const childThreadId = ThreadId.make("thread-child");
    const reqId = RuntimeRequestId.make("devtools:guard:req-child-1");
    const childExpiresAt = "2026-11-28T20:05:00.000Z";
    const childItem: ChildThreadDevtoolsApproval = {
      childThreadId,
      childTitle: "Worker child",
      entry: {
        kind: "guard",
        requestId: reqId,
        guard: {
          requestId: "req-child-1",
          guard: "git",
          command: ["git", "push", "--force"],
          cwd: "/workspace/example-repo",
          threadId: childThreadId,
          pid: 1234,
          argvSha256: "a".repeat(64),
          refusal: "force push blocked",
          proposedReason: "owner approval required",
          session: "session-child",
          createdAt: FIXED_NOW_ISO,
          expiresAt: childExpiresAt,
        },
        scanning: false,
        deciding: false,
        busy: false,
        approval: makeApproval({
          requestId: reqId,
          expiresAt: childExpiresAt,
        }),
      },
    };
    await using _screen = await render(
      <ChildThreadApprovals
        threadRef={{ environmentId: envId, threadId: parentThreadId }}
        devtoolsApprovals={[childItem]}
        onRespondToDevtoolsApproval={async () => ({ ok: true })}
      />,
    );
    await expect.element(page.getByText("Approval needed from Worker child")).toBeVisible();
    const countdown = page.getByTestId("approval-countdown");
    await expect.element(countdown).toBeVisible();
    expect(countdown.element().textContent).toBe("5m 0s");
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(countdown.element().textContent).toBe("4m 59s");
  });
});
