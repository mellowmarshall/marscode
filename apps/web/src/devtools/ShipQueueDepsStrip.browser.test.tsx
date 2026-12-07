import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import type { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../test/render";
import type { ShipQueueDepRepoSummary } from "./devtoolsShipQueueTypes";
import { ShipQueueDepsStrip } from "./ShipQueueDepsStrip";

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

    await expect.element(page.getByText("acme_holding")).toBeVisible();
    await expect.element(page.getByText("acme_auto_preparing")).toBeVisible();
    await expect.element(page.getByText("acme_auto_failed_same_report")).toBeVisible();
    await expect.element(page.getByText("acme_auto_failed_rescanned")).toBeVisible();
    const sameReportRow = Array.from(document.querySelectorAll("div")).find(
      (el) =>
        el.textContent?.includes("acme_auto_failed_same_report") &&
        el.querySelectorAll("button").length > 0 &&
        !el.textContent?.includes("acme_holding"),
    );
    expect(sameReportRow?.textContent).toContain("Rescan");
    expect(sameReportRow?.textContent).not.toContain("Reject (24h)");
    expect(sameReportRow?.textContent).not.toContain("Approve");

    const rescannedRow = Array.from(document.querySelectorAll("div")).find(
      (el) =>
        el.textContent?.includes("acme_auto_failed_rescanned") &&
        el.querySelectorAll("button").length > 0 &&
        !el.textContent?.includes("acme_holding"),
    );
    expect(rescannedRow?.textContent).toContain("Reject (24h)");
    expect(rescannedRow?.textContent).toContain("Approve");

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
});
