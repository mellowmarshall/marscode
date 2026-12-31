import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { InfoIcon } from "lucide-react";
import { T, part, plural, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export interface LimitedUsageEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly retentionDays: number;
  readonly canWrite: boolean;
}

export interface UsageRetentionEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isConnected: boolean;
  readonly retention: number | "unlimited" | undefined;
  readonly managedPolicy: Pick<ManagedPolicySummary, "lockedSettings"> | null | undefined;
  readonly canWriteSettings: boolean;
}

export type KeepAllHistoryResult = {
  readonly _tag: "Initial" | "Success" | "Failure";
  readonly value?: Pick<ServerSettings, "usageHistoryRetentionDays">;
  readonly cause?: unknown;
};

export function classifyKeepAllResults(
  results: readonly { readonly label: string; readonly result: KeepAllHistoryResult }[],
): { readonly succeeded: boolean; readonly failedLabels: readonly string[] } {
  let succeeded = false;
  const failedLabels: string[] = [];
  for (const { label, result } of results) {
    if (isAtomCommandInterrupted(result as Parameters<typeof isAtomCommandInterrupted>[0])) {
      continue;
    }
    if (result._tag === "Success" && result.value?.usageHistoryRetentionDays === "unlimited") {
      succeeded = true;
      continue;
    }
    failedLabels.push(label);
  }
  return { succeeded, failedLabels };
}

export function findLimitedUsageEnvironments({
  entries,
  windowDays,
  isHourly,
}: {
  readonly entries: readonly UsageRetentionEntry[];
  readonly windowDays: number;
  readonly isHourly: boolean;
}): readonly LimitedUsageEnvironment[] {
  if (isHourly) return [];
  const limited: LimitedUsageEnvironment[] = [];
  for (const entry of entries) {
    if (!entry.isConnected || typeof entry.retention !== "number") continue;
    if (windowDays !== 0 && windowDays <= entry.retention) continue;
    const locked = isManagedSettingPath(
      entry.managedPolicy ?? undefined,
      "usageHistoryRetentionDays",
    );
    limited.push({
      environmentId: entry.environmentId,
      label: entry.label,
      retentionDays: entry.retention,
      canWrite: !locked && entry.canWriteSettings,
    });
  }
  return limited;
}

export function UsageRetentionNoticeView({
  limited,
  isSingleEnvironment,
  saving,
  onKeepAll,
  settingsAction,
}: {
  readonly limited: readonly LimitedUsageEnvironment[];
  readonly isSingleEnvironment: boolean;
  readonly saving: boolean;
  readonly onKeepAll: () => void;
  readonly settingsAction?: ReactNode;
}) {
  const gt = useGT();
  if (limited.length === 0) return null;

  const hasWritable = limited.some((entry) => entry.canWrite);
  const singleDays = limited[0]!.retentionDays;
  const description = isSingleEnvironment
    ? gt`Usage history is limited to ${plural(
        { count: singleDays },
        {
          one: part`${{ count: singleDays }} day`,
          other: part`${{ count: singleDays }} days`,
        },
      )}. Older archived sessions are excluded.`
    : gt`Usage history is limited on ${{
        machines: limited.map((entry) => `${entry.label} (${entry.retentionDays}d)`).join(", "),
      }}. Older archived sessions are excluded.`;

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-sm text-muted-foreground"
    >
      <p className="flex min-w-0 items-start gap-2">
        <InfoIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span>{description}</span>
      </p>
      <div className="flex shrink-0 items-center gap-2">
        {hasWritable ? (
          <Button size="xs" variant="outline" disabled={saving} onClick={onKeepAll}>
            {saving ? <T>Updating…</T> : <T>Keep all history</T>}
          </Button>
        ) : null}
        {settingsAction}
      </div>
    </div>
  );
}

/** Shows when a requested Usage window extends past a machine's history retention limit. */
export function UsageRetentionNotice({
  selectedEnvironments,
  windowDays,
  isHourly,
  onRefresh,
}: {
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly windowDays: number;
  readonly isHourly: boolean;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const writableIds = useEnvironmentsWithScope(selectedEnvironments, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);

  const limited = findLimitedUsageEnvironments({
    windowDays,
    isHourly,
    entries: selectedEnvironments.map((environment) => {
      const presentation = presentations.get(environment.environmentId);
      return {
        environmentId: environment.environmentId,
        label: environment.label,
        isConnected: environment.isConnected,
        retention: presentation?.serverConfig?.settings?.usageHistoryRetentionDays,
        managedPolicy: presentation?.serverConfig?.managedPolicy,
        canWriteSettings: writableIds.has(environment.environmentId),
      };
    }),
  });

  if (limited.length === 0) return null;

  const writable = limited.filter((entry) => entry.canWrite);
  const keepAllHistory = () => {
    if (saving || writable.length === 0) return;
    setSaving(true);
    void Promise.all(
      writable.map(async (entry) => ({
        label: entry.label,
        result: await updateSettings({
          environmentId: entry.environmentId,
          input: { patch: { usageHistoryRetentionDays: "unlimited" } },
        }),
      })),
    )
      .then((results) => {
        const { succeeded, failedLabels } = classifyKeepAllResults(results);
        if (failedLabels.length > 0) {
          toastManager.add({
            type: "error",
            title: gt`Could not update usage history retention`,
            description: gt`Failed on ${{ machines: failedLabels.join(", ") }}.`,
          });
        }
        if (succeeded) onRefresh();
      })
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <UsageRetentionNoticeView
      limited={limited}
      isSingleEnvironment={selectedEnvironments.length === 1}
      saving={saving}
      onKeepAll={keepAllHistory}
      settingsAction={
        <Link
          to="/settings/maintenance"
          hash="storage-usage-history"
          {...(limited.length === 1 ? { search: { machine: limited[0]!.environmentId } } : {})}
          className="px-1.5 text-xs font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
        >
          <T>Settings</T>
        </Link>
      }
    />
  );
}
