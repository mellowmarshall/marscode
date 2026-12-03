/** Per-repo Auto-Deploy toggle controls for `default` and `test` targets (production is always blocked). */
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { RocketIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { fetchDevtoolsJson } from "./devtoolsClient";

export type AutoDeployEnv = "default" | "test";

export interface DeployAutoRule {
  readonly repo: string;
  readonly env: AutoDeployEnv;
  readonly enabledAt: string;
  readonly enabledVia: string;
}

export interface KnownDeployAutoTarget {
  readonly repo: string;
  readonly env: AutoDeployEnv;
  readonly command?: string | undefined;
}

export interface DeployAutoPayload {
  readonly path: string | null;
  readonly rules: ReadonlyArray<DeployAutoRule>;
  readonly knownTargets: ReadonlyArray<KnownDeployAutoTarget>;
}

interface MergedTargetRow {
  readonly key: string;
  readonly repo: string;
  readonly env: AutoDeployEnv;
  readonly enabled: boolean;
  readonly enabledAt?: string | undefined;
  readonly command?: string | undefined;
}

function mergeTargetRows(payload: DeployAutoPayload | null): ReadonlyArray<MergedTargetRow> {
  if (!payload) return [];
  const byKey = new Map<string, MergedTargetRow>();
  for (const target of payload.knownTargets) {
    const key = `${target.repo}\0${target.env}`;
    byKey.set(key, {
      key,
      repo: target.repo,
      env: target.env,
      enabled: false,
      ...(target.command ? { command: target.command } : {}),
    });
  }
  for (const rule of payload.rules) {
    const key = `${rule.repo}\0${rule.env}`;
    const existing = byKey.get(key);
    byKey.set(key, {
      key,
      repo: rule.repo,
      env: rule.env,
      enabled: true,
      enabledAt: rule.enabledAt,
      ...(existing?.command ? { command: existing.command } : {}),
    });
  }
  return Array.from(byKey.values()).toSorted(
    (a, b) =>
      Number(b.enabled) - Number(a.enabled) ||
      a.repo.localeCompare(b.repo) ||
      a.env.localeCompare(b.env),
  );
}

export function DeployAutoSettingsSection({
  environmentId,
  deployAuto,
  loading = false,
  loadError = false,
  onDeployAutoChange,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly deployAuto: DeployAutoPayload | null;
  readonly loading?: boolean | undefined;
  readonly loadError?: boolean | undefined;
  readonly onDeployAutoChange: (next: DeployAutoPayload) => void;
}) {
  const gt = useGT();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const rows = mergeTargetRows(deployAuto);

  const handleToggle = (row: MergedTargetRow) => {
    if (!environmentId || busyKey !== null) return;
    const nextEnabled = !row.enabled;
    setBusyKey(row.key);
    void fetchDevtoolsJson<DeployAutoPayload & { readonly ok?: boolean; readonly error?: string }>(
      environmentId,
      "/guards/deploy-auto",
      {
        method: "POST",
        body: { repo: row.repo, env: row.env, enabled: nextEnabled },
      },
    )
      .then((res) => {
        if (res.ok && res.data && Array.isArray(res.data.rules)) {
          onDeployAutoChange({
            path: res.data.path ?? null,
            rules: res.data.rules,
            knownTargets: Array.isArray(res.data.knownTargets) ? res.data.knownTargets : [],
          });
          toastManager.add({
            type: "success",
            title: nextEnabled
              ? gt("Auto-deploy enabled for {repo} ({env})", { repo: row.repo, env: row.env })
              : gt("Auto-deploy turned off for {repo} ({env})", { repo: row.repo, env: row.env }),
          });
        } else {
          toastManager.add({
            type: "error",
            title: res.data?.error ?? res.error ?? gt("Could not update auto-deploy setting"),
          });
        }
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  return (
    <div className="space-y-3 p-3 sm:p-4" data-testid="security-deploy-auto">
      <p className="text-xs text-muted-foreground">
        {gt(
          "Declared deploy steps require manual approval by default. Enable Auto per repository for default or test targets to run after merge without prompting. Production targets are always blocked from auto-deploy.",
        )}
      </p>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-border/60 bg-muted/20 px-4 py-5 text-sm text-muted-foreground">
          {deployAuto === null
            ? loadError
              ? gt("Could not load auto-deploy settings.")
              : loading
                ? gt("Loading auto-deploy targets…")
                : gt(
                    "No eligible deploy targets found yet. Click Auto on a default or test deploy approval card to enable auto-deploy for a repository.",
                  )
            : gt(
                "No eligible deploy targets found yet. Click Auto on a default or test deploy approval card to enable auto-deploy for a repository.",
              )}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.map((row) => (
            <div
              key={row.key}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-3.5 py-2.5 text-sm"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <RocketIcon
                  aria-hidden
                  className={
                    row.enabled
                      ? "mt-0.5 size-4 shrink-0 text-success"
                      : "mt-0.5 size-4 shrink-0 text-muted-foreground"
                  }
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground wrap-anywhere">{row.repo}</span>
                    <span className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                      {row.env}
                    </span>
                    <span
                      className={
                        row.enabled
                          ? "rounded-sm bg-success/15 px-1.5 py-0.5 font-mono text-2xs text-success"
                          : "rounded-sm bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
                      }
                    >
                      {row.enabled ? gt("Auto") : gt("Manual")}
                    </span>
                  </div>
                  {row.command ? (
                    <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                      {row.command}
                    </div>
                  ) : null}
                </div>
              </div>
              <Button
                size="xs"
                variant={row.enabled ? "outline" : "success-outline"}
                disabled={!environmentId || busyKey !== null}
                onClick={() => handleToggle(row)}
              >
                {row.enabled ? gt("Turn off") : gt("Enable Auto")}
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
