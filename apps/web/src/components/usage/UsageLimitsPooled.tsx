import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import {
  buildCombinedPoolBar,
  classifyAccountWindows,
  classifyPoolWindows,
  collectLimitRecoveries,
  windowHealth,
} from "@t3tools/shared/usageLimitsHealth";
import { collectExternalUsageLinks, formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { AlertTriangleIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { OpenAI } from "../Icons";
import { providerClients } from "../settings/providerDriverMeta";
import { Alert, AlertTitle } from "../ui/alert";
import type { UsageAccessPrompt } from "@t3tools/client-runtime/state/usage-access";
import { UsageAccessQuestion } from "./UsageAccessDialog";
import { UsageLimitsAuthRecovery } from "./UsageLimitsAuthRecovery";
import { ExternalUsageMessage, ManageUsageButton } from "./UsageLimitsExternalLinks";
import { type BarInspection, ProviderLimitsCard } from "./UsageLimitsProviderCard";
import { patchUsagePagePreferences, readUsagePagePreferences } from "./usagePagePreferences";

export function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

export function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt`Account ${{ initials: accountInitials(email) }}`}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
  accessPrompts = [],
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
  readonly accessPrompts?: readonly UsageAccessPrompt[];
}) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const [combinedDrivers, setCombinedDrivers] = useState<ReadonlySet<string>>(
    () => new Set(readUsagePagePreferences().combinedLimitDrivers ?? []),
  );
  const [stackedDrivers, setStackedDrivers] = useState<ReadonlySet<string>>(
    () => new Set(readUsagePagePreferences().stackedLimitDrivers ?? []),
  );
  const antigravityPoolingEnabled = [...presentations.values()].some(
    (presentation) =>
      presentation.serverConfig?.settings?.antigravityAccountPoolingEnabled === true,
  );
  const isDriverCombined = (driver: string) =>
    combinedDrivers.has(driver) ||
    (driver === "antigravity" && antigravityPoolingEnabled && !stackedDrivers.has(driver));
  const [accountNames, setAccountNames] = useState<Readonly<Record<string, string>>>(
    () => readUsagePagePreferences().limitAccountNames ?? {},
  );
  const [inspected, setInspected] = useState<BarInspection | null>(null);

  const pools = collectLimitPools(collectLimitAccounts(presentations), now).filter(
    (pool) => classifyPoolWindows(pool).primary !== null,
  );
  const quotaSources = collectHttpQuotaSources(presentations);
  const recoveries = collectLimitRecoveries(presentations);
  const recoveryByDriver = new Map(recoveries.map((group) => [group.driver, group]));
  const poolDrivers = new Set(pools.map((pool) => pool.driver));
  const standaloneRecoveries = recoveries.filter((group) => !poolDrivers.has(group.driver));
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const unplacedLinks = externalLinks.filter(
    (link) => !pools.some((pool) => pool.driver === link.driver),
  );

  // Keep non-provider source errors (e.g. unreachable CLIProxy hub) visible.
  const sourceNotices: string[] = [];
  for (const presentation of presentations.values()) {
    const envLabel = presentation.entry.target.label;
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const subject = presentations.size > 1 ? `${envLabel} · ${source.label}` : source.label;
      if (source.error) sourceNotices.push(`${subject}: ${source.error}`);
      else if (source.accounts.length === 0 && !source.quotaAccounts?.length) {
        sourceNotices.push(gt`${{ source: subject }}: No accounts reported.`);
      }
    }
  }

  const toggleCombined = (driver: string, nextCombined: boolean) => {
    const nextCombinedSet = new Set(combinedDrivers);
    const nextStackedSet = new Set(stackedDrivers);
    if (nextCombined) {
      nextCombinedSet.add(driver);
      nextStackedSet.delete(driver);
    } else {
      nextCombinedSet.delete(driver);
      nextStackedSet.add(driver);
    }
    setCombinedDrivers(nextCombinedSet);
    setStackedDrivers(nextStackedSet);
    patchUsagePagePreferences({
      combinedLimitDrivers: [...nextCombinedSet],
      stackedLimitDrivers: [...nextStackedSet],
    });
  };

  const renameAccount = (accountKey: string, nextName: string) => {
    const next = { ...accountNames };
    if (nextName) next[accountKey] = nextName;
    else delete next[accountKey];
    setAccountNames(next);
    patchUsagePagePreferences({ limitAccountNames: next });
  };

  let aheadOrTight = 0;
  let depleted = 0;
  for (const pool of pools) {
    if (pool.accounts.length > 1 && isDriverCombined(String(pool.driver))) {
      const primary = classifyPoolWindows(pool).primary;
      if (!primary) continue;
      const health = buildCombinedPoolBar(primary, now);
      if (health.level === "off") depleted += 1;
      else if (health.level === "warn" || health.level === "bad") aheadOrTight += 1;
    } else {
      for (const account of pool.accounts) {
        const primary = classifyAccountWindows(account.driver, account.limits.windows).primary;
        if (!primary) continue;
        const health = windowHealth(primary, now);
        if (health.level === "off") depleted += 1;
        else if (health.level === "warn" || health.level === "bad") aheadOrTight += 1;
      }
    }
  }
  const authIssueCount = recoveries.reduce(
    (sum, group) => sum + group.targets.filter((t) => t.reason === "unauthenticated").length,
    0,
  );

  const hasBalances =
    pools.length > 0 ||
    quotaSources.some((source) =>
      source.quotaAccounts?.some((account) => account.windows.length > 0),
    );
  const prompts = hasBalances ? [] : accessPrompts;
  const hasContent =
    hasBalances ||
    standaloneRecoveries.length > 0 ||
    externalLinks.length > 0 ||
    sourceNotices.length > 0;

  return (
    <div className="flex flex-col gap-5">
      {!hasContent && prompts.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}

      {pools.length > 0 || authIssueCount > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {aheadOrTight > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning-surface px-2 py-0.5 text-2xs font-medium text-warning-foreground tabular-nums">
              {gt`${{ count: aheadOrTight }} ahead or low`}
            </span>
          ) : null}
          {depleted > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
              {gt`${{ count: depleted }} depleted`}
            </span>
          ) : null}
          {authIssueCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-2xs font-medium text-destructive-foreground tabular-nums">
              {gt`${{ count: authIssueCount }} need sign-in`}
            </span>
          ) : null}
          {aheadOrTight === 0 && depleted === 0 && authIssueCount === 0 && pools.length > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-success/30 bg-success/10 px-2 py-0.5 text-2xs font-medium text-success-foreground">
              <T>All limits on pace</T>
            </span>
          ) : null}
        </div>
      ) : null}

      {pools.map((pool) => (
        <ProviderLimitsCard
          key={pool.driver}
          pool={pool}
          externalLinks={externalLinks.filter((link) => link.driver === pool.driver)}
          recovery={recoveryByDriver.get(pool.driver)}
          combined={isDriverCombined(String(pool.driver))}
          onToggleCombined={toggleCombined}
          customNames={accountNames}
          onRename={renameAccount}
          now={now}
          inspected={inspected}
          onInspect={setInspected}
        />
      ))}

      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-2">
          <h2 className="text-base font-semibold">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1 border-t border-border/70 py-3">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {showUsed
                        ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                        : gt`${{ remaining }}% left`}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}

      {standaloneRecoveries.map((group) => {
        const label = providerClients.get(group.driver)?.label ?? String(group.driver);
        return (
          <section key={group.driver} className="flex flex-col gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <ProviderInstanceIcon
                driverKind={group.driver}
                displayName={label}
                indicatorBackground="var(--background)"
                className="size-5"
                iconClassName="size-4 text-foreground/80"
              />
              {label}
            </h2>
            <UsageLimitsAuthRecovery group={group} />
          </section>
        );
      })}

      {unplacedLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-semibold">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      {prompts.length > 0 ? <UsageAccessQuestion prompts={prompts} /> : null}

      {sourceNotices.length > 0 ? (
        <Alert variant="warning" controlAlignment="first-line">
          <AlertTriangleIcon />
          {sourceNotices.map((notice) => (
            <AlertTitle key={notice} className="break-words">
              {notice}
            </AlertTitle>
          ))}
        </Alert>
      ) : null}
    </div>
  );
}
