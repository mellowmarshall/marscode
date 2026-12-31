import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";
import {
  classifyKeepAllResults,
  findLimitedUsageEnvironments,
  UsageRetentionNoticeView,
  type UsageRetentionEntry,
} from "./UsageRetentionNotice";

function makeEntry(
  id: string,
  label: string,
  retention: number | "unlimited" | undefined,
  options?: {
    isConnected?: boolean;
    canWriteSettings?: boolean;
    managedPolicy?: UsageRetentionEntry["managedPolicy"];
  },
): UsageRetentionEntry {
  return {
    environmentId: EnvironmentId.make(id),
    label,
    isConnected: options?.isConnected ?? true,
    retention,
    managedPolicy: options?.managedPolicy ?? null,
    canWriteSettings: options?.canWriteSettings ?? true,
  };
}

it("filters limited environments by window, connection, and managed policy", () => {
  const entries = [
    makeEntry("env-1", "Workstation", 92),
    makeEntry("env-2", "Laptop", "unlimited"),
    makeEntry("env-3", "Offline", 30, { isConnected: false }),
    makeEntry("env-4", "Managed", 92, {
      managedPolicy: { lockedSettings: ["usageHistoryRetentionDays"] },
    }),
    makeEntry("env-5", "ReadOnly", 92, { canWriteSettings: false }),
  ];

  expect(findLimitedUsageEnvironments({ entries, windowDays: 90, isHourly: false })).toEqual([]);
  expect(findLimitedUsageEnvironments({ entries, windowDays: 0, isHourly: true })).toEqual([]);
  expect(findLimitedUsageEnvironments({ entries, windowDays: 0, isHourly: false })).toEqual([
    { environmentId: "env-1", label: "Workstation", retentionDays: 92, canWrite: true },
    { environmentId: "env-4", label: "Managed", retentionDays: 92, canWrite: false },
    { environmentId: "env-5", label: "ReadOnly", retentionDays: 92, canWrite: false },
  ]);
  expect(findLimitedUsageEnvironments({ entries, windowDays: 365, isHourly: false })).toHaveLength(
    3,
  );
});

it("classifies updated, dropped, failed, and interrupted Keep all history results", () => {
  expect(
    classifyKeepAllResults([
      {
        label: "Updated",
        result: { _tag: "Success", value: { usageHistoryRetentionDays: "unlimited" } },
      },
      {
        label: "Dropped",
        result: { _tag: "Success", value: { usageHistoryRetentionDays: 92 } },
      },
      {
        label: "Failed",
        result: { _tag: "Failure", cause: Cause.fail(new Error("boom")) },
      },
      {
        label: "Interrupted",
        result: { _tag: "Failure", cause: Cause.interrupt(1) },
      },
    ]),
  ).toEqual({
    succeeded: true,
    failedLabels: ["Dropped", "Failed"],
  });
});

it("explains limited history for multiple environments and invokes Keep all history", async () => {
  const onKeepAll = vi.fn();
  const limited = findLimitedUsageEnvironments({
    windowDays: 0,
    isHourly: false,
    entries: [makeEntry("env-1", "Workstation", 92), makeEntry("env-2", "Laptop", "unlimited")],
  });

  await using screen = await render(
    <UsageRetentionNoticeView
      limited={limited}
      isSingleEnvironment={false}
      saving={false}
      onKeepAll={onKeepAll}
      settingsAction={<a href="/settings/maintenance#storage-usage-history">Settings</a>}
    />,
  );

  await expect
    .element(
      screen.getByText(
        "Usage history is limited on Workstation (92d). Older archived sessions are excluded.",
      ),
    )
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Keep all history" }));
  expect(onKeepAll).toHaveBeenCalledTimes(1);
});

it("uses singular day wording and hides Keep all history when locked by policy", async () => {
  const limited = findLimitedUsageEnvironments({
    windowDays: 365,
    isHourly: false,
    entries: [
      makeEntry("env-1", "Workstation", 1, {
        managedPolicy: { lockedSettings: ["usageHistoryRetentionDays"] },
      }),
    ],
  });

  await using screen = await render(
    <UsageRetentionNoticeView
      limited={limited}
      isSingleEnvironment={true}
      saving={false}
      onKeepAll={() => {}}
      settingsAction={<a href="/settings/maintenance#storage-usage-history">Settings</a>}
    />,
  );

  await expect
    .element(
      screen.getByText("Usage history is limited to 1 day. Older archived sessions are excluded."),
    )
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Keep all history" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("link", { name: "Settings" })).toBeVisible();
});
