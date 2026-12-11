import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../test/render";
import type { ShipQueueDepRepoSummary } from "./devtoolsShipQueueTypes";
import { ShipQueueDepsStrip } from "./ShipQueueDepsStrip";

const { fetchDevtoolsJsonSpy } = vi.hoisted(() => ({
  fetchDevtoolsJsonSpy: vi.fn(),
}));

vi.mock("./devtoolsClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsClient")>();
  return {
    ...actual,
    fetchDevtoolsJson: (...args: unknown[]) => fetchDevtoolsJsonSpy(...args),
  };
});

const ENV_ID = "local" as EnvironmentId;

function makeSummary(overrides: Partial<ShipQueueDepRepoSummary>): ShipQueueDepRepoSummary {
  return {
    repo: "acme_demo",
    reportId: "acme_demo:rep1",
    status: "pending",
    scannedAt: 1_796_650_000,
    active: false,
    holding: false,
    pendingCount: 5,
    waitingCount: 1,
    heldCount: 0,
    failedCount: 0,
    attemptId: null,
    attemptStatus: null,
    decisionKind: null,
    decisionUntil: null,
    error: null,
    updates: [],
    ...overrides,
  };
}

describe("ShipQueueDepsStrip", () => {
  it("hides non-holding pending and incomplete repos while showing holding and active/failed attempt rows", async () => {
    const repos: ReadonlyArray<ShipQueueDepRepoSummary> = [
      makeSummary({ repo: "acme_quiet_pending", holding: false, pendingCount: 12 }),
      makeSummary({
        repo: "acme_quiet_incomplete",
        holding: false,
        status: "incomplete",
        pendingCount: 0,
        failedCount: 3,
        error: "3 dependency lookup(s) failed",
      }),
      makeSummary({ repo: "acme_holding", holding: true, pendingCount: 4 }),
      makeSummary({
        repo: "acme_auto_preparing",
        holding: false,
        attemptId: "acme_auto_preparing:tok1",
        attemptStatus: "preparing",
      }),
      makeSummary({
        repo: "acme_auto_failed_same_report",
        reportId: "acme_auto_failed_same_report:rep1",
        holding: false,
        attemptId: "acme_auto_failed_same_report:tok2",
        attemptStatus: "failed",
        attemptAuto: true,
        attemptReportId: "acme_auto_failed_same_report:rep1",
        attemptError: "ci step=ship_ci exit=1",
      }),
      makeSummary({
        repo: "acme_auto_failed_rescanned",
        reportId: "acme_auto_failed_rescanned:rep2",
        holding: false,
        attemptId: "acme_auto_failed_rescanned:tok3",
        attemptStatus: "failed",
        attemptAuto: true,
        attemptReportId: "acme_auto_failed_rescanned:rep1",
        attemptError: "ci step=ship_ci exit=1",
      }),
      makeSummary({
        repo: "acme_holding_failed",
        reportId: "acme_holding_failed:rep1",
        holding: true,
        pendingCount: 1,
        attemptId: "acme_holding_failed:tok4",
        attemptStatus: "failed",
        attemptReportId: "acme_holding_failed:rep1",
        attemptError: "Renovate exited 0 without producing an update bundle",
      }),
    ];

    await using _screen = await render(
      <ShipQueueDepsStrip
        environmentId={ENV_ID}
        repos={repos}
        scanningRepos={{}}
        decidingRepos={{}}
        onError={() => {}}
      />,
    );

    await expect.element(page.getByText("acme_holding", { exact: true })).toBeVisible();
    await expect.element(page.getByText("acme_auto_preparing")).toBeVisible();
    await expect.element(page.getByText("acme_auto_failed_same_report")).toBeVisible();
    await expect.element(page.getByText("acme_auto_failed_rescanned")).toBeVisible();
    await expect.element(page.getByText("acme_holding_failed")).toBeVisible();
    const sameReportRow = Array.from(document.querySelectorAll("div")).find(
      (el) =>
        el.textContent?.includes("acme_auto_failed_same_report") &&
        el.querySelectorAll("button").length > 0 &&
        !el.textContent?.includes("acme_holding"),
    );
    expect(sameReportRow?.textContent).toContain("Rescan");
    expect(sameReportRow?.textContent).not.toContain("Defer (24h)");
    expect(sameReportRow?.textContent).not.toContain("Approve");

    const rescannedRow = Array.from(document.querySelectorAll("div")).find(
      (el) =>
        el.textContent?.includes("acme_auto_failed_rescanned") &&
        el.querySelectorAll("button").length > 0 &&
        !el.textContent?.includes("acme_holding"),
    );
    expect(rescannedRow?.textContent).toContain("Defer (24h)");
    expect(rescannedRow?.textContent).toContain("Approve");

    const holdingFailedRow = Array.from(document.querySelectorAll("div")).find(
      (el) =>
        el.textContent?.includes("acme_holding_failed") &&
        el.querySelectorAll("button").length > 0 &&
        !el.textContent?.includes("acme_auto_preparing"),
    );
    expect(holdingFailedRow?.textContent).toContain("Defer (24h)");
    expect(holdingFailedRow?.textContent).toContain("Rescan");
    expect(holdingFailedRow?.textContent).not.toContain("Approve");

    expect(document.body.textContent).not.toContain("acme_quiet_pending");
    expect(document.body.textContent).not.toContain("acme_quiet_incomplete");
  });

  it("shows non-holding repos with active OSV vulnerabilities and displays the CVE badge and package hint", async () => {
    const repos: ReadonlyArray<ShipQueueDepRepoSummary> = [
      makeSummary({
        repo: "acme_vuln_clean_updates",
        status: "clean",
        holding: false,
        pendingCount: 0,
        waitingCount: 0,
        vulnerabilityCount: 2,
        vulnerabilities: [
          {
            id: "GHSA-mh32-jxcr-mh9f",
            aliases: ["CVE-2026-126361"],
            packageName: "astro",
            packageVersion: "7.3.5",
            ecosystem: "npm",
            sourcePath: "pnpm-lock.yaml",
            maxSeverity: "6.3",
          },
          {
            id: "GHSA-r3h5-4585-7x3w",
            aliases: ["CVE-2026-126364"],
            packageName: "astro",
            packageVersion: "7.3.5",
            ecosystem: "npm",
            sourcePath: "pnpm-lock.yaml",
          },
        ],
      }),
    ];

    await using _screen = await render(
      <ShipQueueDepsStrip
        environmentId={ENV_ID}
        repos={repos}
        scanningRepos={{}}
        decidingRepos={{}}
        onError={() => {}}
      />,
    );

    await expect.element(page.getByText("acme_vuln_clean_updates")).toBeVisible();
    await expect.element(page.getByText("2 CVE")).toBeVisible();
    expect(document.body.textContent).toContain("astro (CVE-2026-126361)");
  });

  it("hides Approve on checkout-scoped holds, labels Defer (24h) & ship, and forwards checkout on Rescan", async () => {
    fetchDevtoolsJsonSpy.mockReset();
    fetchDevtoolsJsonSpy.mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: true, data: { started: true } },
    });
    const repos: ReadonlyArray<ShipQueueDepRepoSummary> = [
      makeSummary({
        repo: "acme_branch",
        reportId: "acme_branch:chk1",
        reportScope: "checkout",
        checkoutPath: "/worktrees/acme/wt-branch",
        holding: true,
        status: "pending",
        pendingCount: 1,
      }),
    ];
    await using _screen = await render(
      <ShipQueueDepsStrip
        environmentId={ENV_ID}
        repos={repos}
        scanningRepos={{}}
        decidingRepos={{}}
        onError={() => {}}
      />,
    );
    await expect.element(page.getByText("Branch")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Defer (24h) & ship" })).toBeVisible();
    expect(document.body.textContent).not.toContain("Approve");

    await userEvent.click(page.getByRole("button", { name: "Rescan" }));
    expect(fetchDevtoolsJsonSpy).toHaveBeenCalledWith(ENV_ID, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "dep",
        action: "scan",
        repo: "acme_branch",
        checkout: "/worktrees/acme/wt-branch",
      },
    });
  });

  it("hides Approve and offers Defer (24h) on a holding failed non-auto attempt even after reportId advances", async () => {
    const repos: ReadonlyArray<ShipQueueDepRepoSummary> = [
      makeSummary({
        repo: "acme_failed_rescan",
        reportId: "acme_failed_rescan:rep2",
        holding: true,
        status: "pending",
        pendingCount: 1,
        attemptId: "acme_failed_rescan:failtok1",
        attemptStatus: "failed",
        attemptReportId: "acme_failed_rescan:rep1",
        attemptAuto: false,
        attemptError: "CI failed on dependency update branch",
      }),
    ];
    await using _screen = await render(
      <ShipQueueDepsStrip
        environmentId={ENV_ID}
        repos={repos}
        scanningRepos={{}}
        decidingRepos={{}}
        onError={() => {}}
      />,
    );
    await expect.element(page.getByText("acme_failed_rescan")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Defer (24h)" })).toBeVisible();
    expect(document.body.textContent).not.toContain("Approve");
  });
});
