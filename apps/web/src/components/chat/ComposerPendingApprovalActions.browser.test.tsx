import type { ThreadPendingApprovalOption } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ContextType } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { TimelineRowCtx } from "./timelineRowContext";

const DEPLOY_OPTIONS: ReadonlyArray<ThreadPendingApprovalOption> = [
  {
    decision: "decline",
    label: "Skip",
    tone: "muted",
    inlinePrimary: true,
    tooltip: "Skip deploy for this merge; the PR stays merged.",
  },
  {
    decision: "acceptForSession",
    label: "Deploy Test",
    tone: "info",
    inlinePrimary: true,
    tooltip: "Run: scripts/ship/ship-steps.sh deploy-test",
  },
  {
    decision: "accept",
    label: "Deploy Both (Test -> Prod)",
    tone: "success",
    inlinePrimary: true,
    tooltip:
      "1. scripts/ship/ship-steps.sh deploy-test -> 2. scripts/ship/ship-steps.sh deploy-prod",
  },
  {
    decision: "acceptAlways",
    label: "Deploy Prod",
    tone: "warning",
    inlinePrimary: true,
    disabled: true,
    warning: "Deploy Test before Prod.",
  },
];

describe("ComposerPendingApprovalActions deploy buttons", () => {
  it("renders all color-coded deploy buttons inline without hiding options in an overflow menu, disables blocked Prod, and forwards clicks", async () => {
    const onRespond = vi.fn(async () => undefined);
    const requestId = RuntimeRequestId.make("devtools:guard:req-deploy-browser");
    await using screen = await render(
      <ComposerPendingApprovalActions
        environmentId={EnvironmentId.make("env-1")}
        presentation="composer"
        requestId={requestId}
        isResponding={false}
        canRespond={true}
        options={DEPLOY_OPTIONS}
        onRespondToApproval={onRespond}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Skip" })).toBeEnabled();
    await expect
      .element(screen.getByRole("button", { name: "Deploy Test" }))
      .toHaveAttribute("aria-description", "Run: scripts/ship/ship-steps.sh deploy-test");
    await expect
      .element(screen.getByRole("button", { name: "Deploy Both (Test -> Prod)" }))
      .toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Deploy Prod" })).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "More approval options" }))
      .not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Deploy Both (Test -> Prod)" }).click();
    expect(onRespond).toHaveBeenCalledWith(requestId, "accept");

    await screen.getByRole("button", { name: "Deploy Test" }).click();
    expect(onRespond).toHaveBeenCalledWith(requestId, "acceptForSession");

    await screen.getByRole("button", { name: "Skip" }).click();
    expect(onRespond).toHaveBeenCalledWith(requestId, "decline");
  });

  it("renders toned deploy buttons on a dedicated row in TimelinePendingApprovalRow and forwards clicks", async () => {
    const onRespond = vi.fn(async () => undefined);
    const requestId = RuntimeRequestId.make("devtools:guard:req-deploy-timeline");
    const ctx = {
      respondingRequestIds: [],
      canOperateThread: true,
      onRespondToApproval: onRespond,
    } as unknown as ContextType<typeof TimelineRowCtx>;
    await using screen = await render(
      <TimelineRowCtx value={ctx}>
        <TimelinePendingApprovalRow
          approval={{
            requestId,
            requestKind: "command",
            createdAt: "2026-11-30T12:00:00.000Z",
            detail: "acme/demo @ 4f91a2c (origin/main) · PR #281",
            appName: "Post-merge deploy approval",
            reason: "Prod unlocks once Test passes for 4f91a2c.",
            options: DEPLOY_OPTIONS,
            responseCapability: "live",
          }}
        />
      </TimelineRowCtx>,
    );

    await expect.element(screen.getByText("Waiting for approval")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Deploy Test" })).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Deploy Prod" })).toBeDisabled();
    await screen.getByRole("button", { name: "Deploy Both (Test -> Prod)" }).click();
    expect(onRespond).toHaveBeenCalledWith(requestId, "accept");
  });
});
