import { EnvironmentId } from "@t3tools/contracts";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const fetchSpy = vi.fn();

vi.mock("./devtoolsClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsClient")>();
  return {
    ...actual,
    fetchDevtoolsJson: (...args: unknown[]) => fetchSpy(...args),
  };
});

import "~/index.css";
import { act, render } from "../../test/render";
import { applyGuardBrokerEvent, clearPendingGuardsForEnv } from "./devtoolsStore";
import { SYSTEM_OVERRIDE_SESSION } from "@t3tools/client-runtime/state/devtools-approvals";
import { SYSTEM_APPROVAL_SESSION, SystemApprovalDialog } from "./SystemApprovalDialog";

const ENV = EnvironmentId.make("env-local");

function makeGuardReq(overrides: Partial<PendingGuardRequest> = {}): PendingGuardRequest {
  return {
    requestId: "t3r_sys_1",
    guard: "owner-check",
    command: ["ship-queue", "hosts", "root-provision", "wsl-worker", "abc123def456", "pdftoppm"],
    argvSha256: "a".repeat(64),
    cwd: "/tmp/ship-queue",
    refusal:
      "Root apt package install needed on CI host wsl-worker (pdftoppm). Approve to run automatically on this host: ssh wsl-worker /mnt/c/Windows/System32/wsl.exe -d Ubuntu -u root -e /usr/bin/apt-get install -y poppler-utils",
    proposedReason: "Install cataloged CI apt tools (pdftoppm) on wsl-worker for demo-repo",
    threadId: "",
    session: SYSTEM_APPROVAL_SESSION,
    pid: 1234,
    createdAt: "2026-12-04T00:00:00.000Z",
    expiresAt: "2099-01-01T00:05:00.000Z",
    bundleEligible: false,
    wholeCommitGates: [],
    ...overrides,
  };
}

describe("SystemApprovalDialog", () => {
  it("excludes orphan external requests, renders ship-queue-system approvals, and resolves approve/deny", async () => {
    fetchSpy.mockReset();
    clearPendingGuardsForEnv(ENV);

    const screen = await render(<SystemApprovalDialog />);

    // Orphan external request (threadId === "" with non-system session) and thread-scoped requests stay excluded.
    await act(async () => {
      applyGuardBrokerEvent(ENV, "Local", {
        type: "snapshot",
        pending: [
          makeGuardReq({ requestId: "t3r_orphan", session: "external-cli", threadId: "" }),
          makeGuardReq({ requestId: "t3r_thread", session: "agent", threadId: "thread-1" }),
        ],
      });
    });
    await expect.element(page.getByTestId("system-approval-dialog")).not.toBeInTheDocument();

    // Two trusted ship-queue-system requests open the modal immediately.
    const req1 = makeGuardReq({ requestId: "t3r_sys_1" });
    const req2 = makeGuardReq({
      requestId: "t3r_sys_2",
      command: [
        "ship-queue",
        "hosts",
        "root-provision",
        "linux-guest",
        "def456abc123",
        "tesseract",
      ],
      proposedReason: "Install cataloged CI apt tools (tesseract) on linux-guest for demo-repo",
      refusal:
        "Root apt package install needed on CI host linux-guest (tesseract). Approve to run automatically on this host: ssh linux-guest /usr/bin/sudo -n /usr/bin/apt-get install -y tesseract-ocr",
    });

    await act(async () => {
      applyGuardBrokerEvent(ENV, "Local", { type: "pending_added", request: req1 });
      applyGuardBrokerEvent(ENV, "Local", { type: "pending_added", request: req2 });
    });

    await expect.element(page.getByTestId("system-approval-dialog")).toBeVisible();
    await expect.element(page.getByText("System root approval needed")).toBeVisible();
    await expect.element(page.getByTestId("approval-countdown")).toBeVisible();
    await expect.element(page.getByText("1 / 2")).toBeVisible();
    await expect.element(page.getByText(/poppler-utils/)).toBeVisible();

    // First click hits an error -> stays open and displays alert.
    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 500,
      data: { ok: false, error: "broker temporarily unavailable" },
      error: "broker temporarily unavailable",
    });
    await userEvent.click(page.getByRole("button", { name: "Approve once" }));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("broker temporarily unavailable");

    // Retry approve succeeds -> resolves req1 and advances to req2 (clearing error).
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true } });
    await userEvent.click(page.getByRole("button", { name: "Approve once" }));

    expect(fetchSpy).toHaveBeenLastCalledWith(
      ENV,
      "/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: {
          kind: "guard",
          requestId: "t3r_sys_1",
          decision: "approve",
          scope: "once",
          reason: req1.proposedReason,
        },
      }),
    );

    await expect.element(page.getByText(/tesseract-ocr/)).toBeVisible();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

    // Deny req2 -> sends deny and closes modal.
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true } });
    await userEvent.click(page.getByRole("button", { name: "Deny" }));

    expect(fetchSpy).toHaveBeenLastCalledWith(
      ENV,
      "/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: {
          kind: "guard",
          requestId: "t3r_sys_2",
          decision: "deny",
          reason: "Denied by owner in T3 Code",
        },
      }),
    );
    await expect.element(page.getByTestId("system-approval-dialog")).not.toBeInTheDocument();

    // Threadless auto_deps OSV waiver (threadId === "ship-queue-system") also surfaces in SystemApprovalDialog.
    const osvReq = makeGuardReq({
      requestId: "t3r_auto_osv_1",
      guard: "ship-queue",
      threadId: SYSTEM_APPROVAL_SESSION,
      session: SYSTEM_APPROVAL_SESSION,
      jobId: "job-2327",
      osvAdvisories: ["GHSA-1111-2222-3333"],
      proposedReason: "Waive unwaived OSV advisory for auto_deps job",
      refusal: "Unwaived OSV advisory GHSA-1111-2222-3333",
    });
    await act(async () => {
      applyGuardBrokerEvent(ENV, "Local", { type: "pending_added", request: osvReq });
    });
    await expect.element(page.getByText("OSV advisory waiver needed")).toBeVisible();
    await expect.element(page.getByText("GHSA-1111-2222-3333")).toBeVisible();
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true } });
    await userEvent.click(page.getByRole("button", { name: "Waive advisories" }));
    expect(fetchSpy).toHaveBeenLastCalledWith(
      ENV,
      "/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: {
          kind: "guard",
          requestId: "t3r_auto_osv_1",
          decision: "approve",
          scope: "once",
          reason: osvReq.proposedReason,
        },
      }),
    );
    await expect.element(page.getByTestId("system-approval-dialog")).not.toBeInTheDocument();

    // Detached same-UID agent blocking once request (session === "system-override") surfaces cleanly.
    const detachedReq = makeGuardReq({
      requestId: "t3r_detached_1",
      guard: "gh",
      command: ["gh", "pr", "comment", "42", "--body", "LGTM"],
      threadId: "",
      session: SYSTEM_OVERRIDE_SESSION,
      proposedReason: "Post review comment from detached CLI agent",
      refusal: "gh pr comment requires owner override",
    });
    await act(async () => {
      applyGuardBrokerEvent(ENV, "Local", { type: "pending_added", request: detachedReq });
    });
    await expect.element(page.getByText("Detached agent approval needed")).toBeVisible();
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true } });
    await userEvent.click(page.getByRole("button", { name: "Approve once" }));
    expect(fetchSpy).toHaveBeenLastCalledWith(
      ENV,
      "/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: {
          kind: "guard",
          requestId: "t3r_detached_1",
          decision: "approve",
          scope: "once",
          reason: detachedReq.proposedReason,
        },
      }),
    );
    await expect.element(page.getByTestId("system-approval-dialog")).not.toBeInTheDocument();
    await screen.unmount();
  });
});
