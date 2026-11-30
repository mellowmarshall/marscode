/** Interactive per-repo and playbook section toggle UI for `~/.local/lib/exceptions.json`. */
import { useState, type FormEvent } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, PlusIcon, ShieldAlertIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { toastManager } from "../components/ui/toast";
import { fetchDevtoolsJson } from "./devtoolsClient";
import {
  FALLBACK_PLAYBOOK_SECTIONS,
  resolveCanonicalPlaybookSections,
  type GuardExceptionsPayload,
  type PlaybookExceptionSection,
} from "./guardAuditTypes";

const REPO_INPUT_RE = /^(?:\*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?)$/;

interface RepoExceptionState {
  readonly guardsEnabled: boolean;
  readonly dependenciesEnabled: boolean;
  readonly playbookEntries: Readonly<Record<string, string>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeToggleValue(value: unknown, fallback: string): string | null {
  if (value === true) return fallback;
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function extractRepoStates(entries: unknown): ReadonlyMap<string, RepoExceptionState> {
  const out = new Map<string, RepoExceptionState>();
  if (!isPlainRecord(entries) || !isPlainRecord(entries.repos)) return out;
  for (const [repo, rawSpec] of Object.entries(entries.repos)) {
    const trimmedRepo = repo.trim();
    if (!trimmedRepo || !isPlainRecord(rawSpec)) continue;
    const guardsVal = normalizeToggleValue(rawSpec.guards, "exempt");
    const dependenciesVal = normalizeToggleValue(rawSpec.dependencies, "exempt");
    const playbookEntries: Record<string, string> = {};
    if (isPlainRecord(rawSpec.playbook)) {
      for (const [key, val] of Object.entries(rawSpec.playbook)) {
        const normalized = normalizeToggleValue(val, "waived");
        if (normalized) playbookEntries[key] = normalized;
      }
    }
    out.set(trimmedRepo.toLowerCase(), {
      guardsEnabled: guardsVal !== null,
      dependenciesEnabled: dependenciesVal !== null,
      playbookEntries,
    });
  }
  return out;
}

function collectDisplayRepos(
  exceptions: GuardExceptionsPayload | null,
  addedRepos: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const byLower = new Map<string, string>();
  const add = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, trimmed);
  };
  if (isPlainRecord(exceptions?.entries) && isPlainRecord(exceptions.entries.repos)) {
    for (const key of Object.keys(exceptions.entries.repos)) add(key);
  }
  for (const known of exceptions?.knownRepos ?? []) add(known);
  for (const added of addedRepos) add(added);

  return Array.from(byLower.values()).toSorted((a, b) => {
    if (a === "*") return -1;
    if (b === "*") return 1;
    return a.localeCompare(b);
  });
}

function analyzeRepoPlaybook(playbookEntries: Readonly<Record<string, string>>) {
  const waivedSections = new Set<string>();
  const extraRuleKeys: string[] = [];
  let wildcardKey: string | null = null;

  for (const key of Object.keys(playbookEntries)) {
    const resolved = resolveCanonicalPlaybookSections(key);
    if (resolved.length === 1 && resolved[0] === "*") {
      wildcardKey = key;
    } else if (resolved.length > 0) {
      for (const sec of resolved) waivedSections.add(sec);
    } else {
      extraRuleKeys.push(key);
    }
  }
  return { waivedSections, extraRuleKeys, wildcardKey };
}

export function PolicyExceptionsSection({
  environmentId,
  exceptions,
  onExceptionsChange,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly exceptions: GuardExceptionsPayload | null;
  readonly onExceptionsChange: (next: GuardExceptionsPayload) => void;
}) {
  const gt = useGT();
  const [newRepo, setNewRepo] = useState("");
  const [addedRepos, setAddedRepos] = useState<ReadonlyArray<string>>([]);
  const [expandedOverrides, setExpandedOverrides] = useState<Readonly<Record<string, boolean>>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmWildcardGuards, setConfirmWildcardGuards] = useState(false);

  const sections: ReadonlyArray<PlaybookExceptionSection> =
    exceptions?.sections && exceptions.sections.length > 0
      ? exceptions.sections
      : FALLBACK_PLAYBOOK_SECTIONS;
  const repoStates = extractRepoStates(exceptions?.entries);
  const repoNames = collectDisplayRepos(exceptions, addedRepos);

  const handleAddRepo = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newRepo.trim();
    if (!trimmed) return;
    if (!REPO_INPUT_RE.test(trimmed) || trimmed.includes("..")) {
      toastManager.add({
        type: "error",
        title: gt("Enter a valid repo slug (e.g. marscode, org/repo, or *)."),
      });
      return;
    }
    const lower = trimmed.toLowerCase();
    const existing = repoNames.find((name) => name.toLowerCase() === lower);
    const targetName = existing ?? trimmed;
    if (!existing) {
      setAddedRepos((prev) => [...prev, trimmed]);
    }
    setExpandedOverrides((prev) => ({ ...prev, [targetName.toLowerCase()]: true }));
    setNewRepo("");
  };

  const handleToggle = (
    repo: string,
    scope: "guards" | "playbook" | "dependencies",
    key: string,
    enabled: boolean,
  ) => {
    if (!environmentId || busyKey !== null) return;
    const toggleId = `${repo}:${scope}:${key}`;
    setBusyKey(toggleId);
    void fetchDevtoolsJson<GuardExceptionsPayload>(environmentId, "/guards/exceptions", {
      method: "POST",
      body: { repo, scope, key, enabled },
    })
      .then((res) => {
        if (res.ok && res.data) {
          onExceptionsChange(res.data);
        } else {
          toastManager.add({
            type: "error",
            title: res.data?.error ?? res.error ?? gt("Could not update policy exception"),
          });
        }
      })
      .catch(() => {
        toastManager.add({
          type: "error",
          title: gt("Could not update policy exception"),
        });
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  return (
    <div className="space-y-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {exceptions?.path
            ? gt("Loaded from {path}", { path: exceptions.path })
            : gt("No exceptions.json file found on this host; toggling a switch will create it.")}
        </p>
      </div>

      <form className="flex flex-wrap items-center gap-2" onSubmit={handleAddRepo}>
        <Input
          size="sm"
          className="min-w-[200px] flex-1 sm:max-w-xs"
          value={newRepo}
          aria-label={gt("Add repository for policy exceptions")}
          placeholder={gt("Add repo (e.g. marscode, org/repo, or *)")}
          onChange={(e) => setNewRepo(e.target.value)}
        />
        <Button size="sm" variant="outline" type="submit" disabled={!newRepo.trim()}>
          <PlusIcon className="mr-1 size-3.5" />
          <T>Add repo</T>
        </Button>
      </form>

      {repoNames.length === 0 ? (
        <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/20 px-4 py-4 text-sm text-muted-foreground">
          <ShieldAlertIcon className="size-4 shrink-0" />
          <span>{gt("No repositories configured. Add a repo above to toggle exceptions.")}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {repoNames.map((repo) => {
            const lower = repo.toLowerCase();
            const state = repoStates.get(lower) ?? {
              guardsEnabled: false,
              dependenciesEnabled: false,
              playbookEntries: {},
            };
            const { waivedSections, extraRuleKeys, wildcardKey } = analyzeRepoPlaybook(
              state.playbookEntries,
            );
            const activeWaiverCount = wildcardKey
              ? sections.length + extraRuleKeys.length
              : waivedSections.size + extraRuleKeys.length;
            const hasAnyWaiver =
              state.guardsEnabled || state.dependenciesEnabled || activeWaiverCount > 0;
            const isExpanded = expandedOverrides[lower] ?? hasAnyWaiver;

            return (
              <div
                key={repo}
                data-exception-repo={repo}
                className="rounded-lg border border-border bg-card/60"
              >
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-sm hover:bg-muted/30"
                  onClick={() =>
                    setExpandedOverrides((prev) => ({ ...prev, [lower]: !isExpanded }))
                  }
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {isExpanded ? (
                      <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate font-mono text-xs font-semibold text-foreground">
                      {repo === "*" ? gt("* (All repos)") : repo}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {state.guardsEnabled ? (
                      <Badge size="sm" variant="warning">
                        <T>Guards exempt</T>
                      </Badge>
                    ) : null}
                    {state.dependenciesEnabled ? (
                      <Badge size="sm" variant="secondary">
                        <T>Deps exempt</T>
                      </Badge>
                    ) : null}
                    {wildcardKey ? (
                      <Badge size="sm" variant="warning">
                        <T>All sections waived</T>
                      </Badge>
                    ) : activeWaiverCount > 0 ? (
                      <Badge size="sm" variant="secondary">
                        {gt("{count} waived", { count: activeWaiverCount })}
                      </Badge>
                    ) : null}
                    {!hasAnyWaiver ? (
                      <span className="text-2xs text-muted-foreground">
                        <T>Enforced</T>
                      </span>
                    ) : null}
                  </div>
                </button>

                {isExpanded ? (
                  <div className="space-y-3 border-t border-border/60 px-3 py-3">
                    <div className="space-y-2 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-foreground">
                            <T>Exempt from host guards & ship-queue</T>
                          </div>
                          <div className="font-mono text-2xs text-muted-foreground">guards</div>
                        </div>
                        <Switch
                          checked={state.guardsEnabled}
                          disabled={!environmentId || busyKey !== null}
                          aria-label={gt("Exempt {repo} from host guards", { repo })}
                          onCheckedChange={(checked) => {
                            const nextEnabled = Boolean(checked);
                            if (repo === "*" && nextEnabled) {
                              setConfirmWildcardGuards(true);
                              return;
                            }
                            setConfirmWildcardGuards(false);
                            handleToggle(repo, "guards", "guards", nextEnabled);
                          }}
                        />
                      </div>
                      {repo === "*" && confirmWildcardGuards && !state.guardsEnabled ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 text-xs">
                          <span className="text-warning-foreground">
                            <T>Exempt every repository on this host from host guards?</T>
                          </span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => setConfirmWildcardGuards(false)}
                            >
                              <T>Cancel</T>
                            </Button>
                            <Button
                              size="xs"
                              variant="destructive"
                              disabled={!environmentId || busyKey !== null}
                              onClick={() => {
                                setConfirmWildcardGuards(false);
                                handleToggle("*", "guards", "guards", true);
                              }}
                            >
                              <T>Confirm exempt all</T>
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-foreground">
                          <T>Exempt from Renovate dependency gate</T>
                        </div>
                        <div className="font-mono text-2xs text-muted-foreground">dependencies</div>
                      </div>
                      <Switch
                        checked={state.dependenciesEnabled}
                        disabled={!environmentId || busyKey !== null}
                        aria-label={gt("Exempt {repo} from Renovate dependency gate", { repo })}
                        onCheckedChange={(checked) => {
                          handleToggle(repo, "dependencies", "dependencies", Boolean(checked));
                        }}
                      />
                    </div>

                    {wildcardKey ? (
                      <div className="flex items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2">
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-foreground">
                            <T>All playbook sections waived</T>
                          </div>
                          <div className="font-mono text-2xs text-muted-foreground">
                            {wildcardKey}
                          </div>
                        </div>
                        <Switch
                          checked
                          disabled={!environmentId || busyKey !== null}
                          aria-label={gt("Waive all playbook sections for {repo}", { repo })}
                          onCheckedChange={(checked) => {
                            if (!checked) handleToggle(repo, "playbook", wildcardKey, false);
                          }}
                        />
                      </div>
                    ) : null}

                    <div className="space-y-1.5">
                      <div className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                        <T>Playbook sections</T>
                      </div>
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                        {sections.map((sec) => {
                          const isWaived = Boolean(wildcardKey) || waivedSections.has(sec.key);
                          return (
                            <div
                              key={sec.key}
                              className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-1.5"
                            >
                              <div className="min-w-0">
                                <div className="truncate text-xs text-foreground">
                                  <span className="mr-1 font-mono text-2xs text-muted-foreground">
                                    §{sec.section}
                                  </span>
                                  {sec.label}
                                </div>
                                <div className="truncate font-mono text-2xs text-muted-foreground">
                                  {sec.key}
                                </div>
                              </div>
                              <Switch
                                checked={isWaived}
                                disabled={
                                  !environmentId || busyKey !== null || Boolean(wildcardKey)
                                }
                                aria-label={gt("Waive {section} for {repo}", {
                                  section: sec.key,
                                  repo,
                                })}
                                onCheckedChange={(checked) => {
                                  handleToggle(repo, "playbook", sec.key, Boolean(checked));
                                }}
                              />
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {extraRuleKeys.length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                          <T>Rule-level waivers</T>
                        </div>
                        <div className="flex flex-col gap-1.5">
                          {extraRuleKeys.map((ruleKey) => (
                            <div
                              key={ruleKey}
                              className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-1.5"
                            >
                              <span className="truncate font-mono text-xs text-foreground">
                                {ruleKey}
                              </span>
                              <Switch
                                checked
                                disabled={!environmentId || busyKey !== null}
                                aria-label={gt("Waive {section} for {repo}", {
                                  section: ruleKey,
                                  repo,
                                })}
                                onCheckedChange={(checked) => {
                                  handleToggle(repo, "playbook", ruleKey, Boolean(checked));
                                }}
                              />
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
