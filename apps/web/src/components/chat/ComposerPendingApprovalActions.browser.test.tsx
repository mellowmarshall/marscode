import type { ThreadPendingApprovalOption } from "@t3tools/client-runtime/state/thread-requests";
import { RuntimeRequestId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";

const DEPLOY_OPTIONS: ReadonlyArray<ThreadPendingApprovalOption> = [
  { decision: "decline", label: "Skip", tone: "muted", inlinePrimary: true },
  { decision: "acceptForSession", label: "Deploy Test", tone: "info", inlinePrimary: true },
  {
    decision: "accept",
    label: "Deploy Both (Test -> Prod)",
    tone: "success",
    inlinePrimary: true,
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
        presentation="composer"
        requestId={requestId}
        isResponding={false}
        canRespond={true}
        options={DEPLOY_OPTIONS}
        onRespondToApproval={onRespond}
      />,
    );

    await expect.element(screen.getByRole("button", { name: "Skip" })).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Deploy Test" })).toBeEnabled();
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
});
