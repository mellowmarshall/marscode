import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ContextType } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import type { PendingApproval } from "../../session-logic";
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
    requestId: RuntimeRequestId.make("server-approval:guard:req-inline-1"),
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
