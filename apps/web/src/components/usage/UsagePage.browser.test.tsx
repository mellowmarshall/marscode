import {
  selectEnvironmentUsage,
  type EnvironmentUsageStatus,
} from "@t3tools/client-runtime/state/usage-selection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { enumerateDays } from "@t3tools/shared/usageFormat";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { UsageOverview } from "./UsagePage";

const ARCHIVE_UNREACHABLE_MESSAGE =
  "Archive directory is temporarily unreachable; showing cached usage.";

const SHOWN_WINDOW: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-12-18"),
  untilDay: UsageDay.make("2026-12-24"),
  timeZone: "UTC",
  resolution: "day",
};

const DAYS = enumerateDays(SHOWN_WINDOW.sinceDay, SHOWN_WINDOW.untilDay);

function makeSummary(input: {
  readonly hostId: string;
  readonly volumeId: string;
  readonly status: "ok" | "partial";
  readonly message: string | null;
}): UsageSummary {
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-12-24T20:00:00.000Z",
    timeZone: "UTC",
    sinceDay: SHOWN_WINDOW.sinceDay,
    untilDay: SHOWN_WINDOW.untilDay,
    buckets: [
      {
        day: UsageDay.make("2026-12-24"),
        provider: "claude",
        model: "claude-sonnet-4",
        totals: {
          uncachedInputTokens: 1_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 500,
          reasoningTokens: 0,
        },
        costUsd: 0.05,
        cacheSavingsUsd: 0,
        costSource: "modelPriced",
        records: 3,
        unpricedRecords: 0,
        sessions: 2,
      },
    ],
    sources: [
      {
        fingerprint: {
          hostId: input.hostId,
          provider: "claude",
          resolvedHomePath: `/archive/${input.hostId}/claude`,
          volumeId: input.volumeId,
        },
        status: input.status,
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 2,
        message: input.message,
      },
    ],
    pricing: {
      status: "fresh",
      source: "https://example.test/rates.json",
      fetchedAt: "2026-12-24T20:00:00.000Z",
      knownModels: 1,
    },
    scanDurationMs: 10,
  };
}

function makeEnvironment(input: {
  readonly id: string;
  readonly label: string;
  readonly status: "ok" | "partial";
  readonly message: string | null;
}): EnvironmentUsageStatus {
  return {
    environmentId: EnvironmentId.make(input.id),
    label: input.label,
    pinned: false,
    isPending: false,
    canReadDiagnostics: true,
    accessRequests: [],
    isConnected: true,
    error: null,
    summary: makeSummary({
      hostId: input.id,
      volumeId: `${input.id}-vol`,
      status: input.status,
      message: input.message,
    }),
  };
}

function renderOverview(
  environments: readonly EnvironmentUsageStatus[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind> = new Set(),
) {
  const { selectedEnvironments, merged } = selectEnvironmentUsage(
    environments,
    selectedEnvironmentIds,
    hiddenProviders,
  );
  return render(
    <UsageOverview
      merged={merged}
      shownWindow={SHOWN_WINDOW}
      hour12={false}
      days={DAYS}
      hours={[]}
      showingKept={false}
      metric="tokens"
      selectedEnvironments={selectedEnvironments}
      hiddenProviders={hiddenProviders}
      refreshingUsage={false}
      showChatGptSharing={false}
      onSelectModel={() => {}}
    />,
  );
}

describe("UsageOverview environment source warnings", () => {
  const environments = [
    makeEnvironment({
      id: "workstation",
      label: "Workstation",
      status: "ok",
      message: null,
    }),
    makeEnvironment({
      id: "macbook",
      label: "MacBook Air",
      status: "partial",
      message: ARCHIVE_UNREACHABLE_MESSAGE,
    }),
  ];

  it("prefixes source warnings with the affected environment when multiple environments are selected", async () => {
    await using screen = await renderOverview(environments, null);

    await expect
      .element(screen.getByText(`MacBook Air: ${ARCHIVE_UNREACHABLE_MESSAGE}`, { exact: true }))
      .toBeVisible();
  });

  it("omits warnings when filtered to a healthy environment and omits the prefix for a single affected environment", async () => {
    await using healthyScreen = await renderOverview(
      environments,
      new Set([EnvironmentId.make("workstation")]),
    );
    await expect
      .element(healthyScreen.getByText(ARCHIVE_UNREACHABLE_MESSAGE))
      .not.toBeInTheDocument();

    await using singleAffectedScreen = await renderOverview(
      environments,
      new Set([EnvironmentId.make("macbook")]),
    );
    await expect
      .element(singleAffectedScreen.getByText(ARCHIVE_UNREACHABLE_MESSAGE, { exact: true }))
      .toBeVisible();
    await expect
      .element(
        singleAffectedScreen.getByText(`MacBook Air: ${ARCHIVE_UNREACHABLE_MESSAGE}`, {
          exact: true,
        }),
      )
      .not.toBeInTheDocument();
  });

  it("omits warnings for hidden providers", async () => {
    await using screen = await renderOverview(environments, null, new Set(["claude"]));
    await expect.element(screen.getByText(ARCHIVE_UNREACHABLE_MESSAGE)).not.toBeInTheDocument();
  });
});
