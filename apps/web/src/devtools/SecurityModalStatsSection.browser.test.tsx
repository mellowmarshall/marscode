import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const { mockFetchDevtoolsJson } = vi.hoisted(() => ({
  mockFetchDevtoolsJson: vi.fn(),
}));

vi.mock("./devtoolsClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsClient")>();
  return {
    ...actual,
    fetchDevtoolsJson: mockFetchDevtoolsJson,
  };
});

import "~/index.css";
import { render } from "../../test/render";
import {
  SecurityModalStatsSection,
  type SecurityModalRollupPayload,
} from "./SecurityModalStatsSection";

const ENV = EnvironmentId.make("env-local");

const SAMPLE_ROLLUP: SecurityModalRollupPayload = {
  windowHours: 168,
  generatedAt: "2026-11-28T20:00:00.000Z",
  total: 5,
  byKind: [
    {
      modalKind: "guard",
      total: 3,
      approved: 2,
      denied: 1,
      submitted: 0,
      timeout: 0,
      cancelled: 0,
      pending: 0,
      avgResponseMs: 4_200,
    },
    {
      modalKind: "secret",
      total: 1,
      approved: 0,
      denied: 0,
      submitted: 1,
      timeout: 0,
      cancelled: 0,
      pending: 0,
      avgResponseMs: 9_000,
    },
    {
      modalKind: "provider_approval",
      total: 1,
      approved: 0,
      denied: 0,
      submitted: 0,
      timeout: 1,
      cancelled: 0,
      pending: 0,
      avgResponseMs: 300_000,
    },
  ],
  topTriggers: [
    {
      modalKind: "guard",
      sourceKey: "git",
      bundleKind: "command",
      total: 3,
      approved: 2,
      denied: 1,
      submitted: 0,
      timeout: 0,
      cancelled: 0,
      pending: 0,
      latestSummary: "git push --force",
      lastRequestedAt: "2026-11-28T19:30:00.000Z",
    },
  ],
  repeatStreaks: [
    {
      modalKind: "guard",
      sourceKey: "git",
      threadId: "thread-noisy-1234",
      sessionId: "",
      count: 3,
      lastRequestedAt: "2026-11-28T19:30:00.000Z",
    },
  ],
  dailyCounts: [{ day: "2026-11-28", guard: 3, secret: 1, providerApproval: 1, total: 5 }],
};

describe("SecurityModalStatsSection (#57)", () => {
  it("renders summary counts, top triggers, repeat streaks, and switches time windows", async () => {
    mockFetchDevtoolsJson.mockReset();
    mockFetchDevtoolsJson.mockImplementation(async (_envId: EnvironmentId, path: string) => {
      if (path.includes("windowHours=24")) {
        return {
          ok: true,
          status: 200,
          data: {
            ...SAMPLE_ROLLUP,
            windowHours: 24,
            total: 0,
            topTriggers: [],
            repeatStreaks: [],
            dailyCounts: [],
          },
          error: null,
        };
      }
      if (path.includes("windowHours=720")) {
        return { ok: false, status: 500, data: null, error: "Database unavailable" };
      }
      return { ok: true, status: 200, data: SAMPLE_ROLLUP, error: null };
    });

    await using _screen = await render(<SecurityModalStatsSection environmentId={ENV} />);
    await expect.element(page.getByText("Top prompt triggers")).toBeVisible();
    await expect.element(page.getByText("git push --force")).toBeVisible();
    await expect.element(page.getByText("Repeated prompts by thread")).toBeVisible();
    await expect.element(page.getByText("thread-noisy")).toBeVisible();

    await page.getByRole("button", { name: "24h" }).click();
    await expect
      .element(page.getByText("No approval or secret modals recorded in this time window."))
      .toBeVisible();

    await page.getByRole("button", { name: "30d" }).click();
    await expect.element(page.getByText("Could not load prompt statistics.")).toBeVisible();
  });
});
