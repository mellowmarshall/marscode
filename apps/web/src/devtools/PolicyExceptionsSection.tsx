/** Interactive per-repo and playbook section toggle UI for `~/.local/lib/exceptions.json`. */
import { useState, type FormEvent } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlusIcon, SearchIcon, ShieldAlertIcon, XIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { toastManager } from "../components/ui/toast";
import { fetchDevtoolsJson } from "./devtoolsClient";
import {
  FALLBACK_PLAYBOOK_SECTIONS,
  type GuardExceptionsPayload,
  type PlaybookExceptionSection,
} from "./guardAuditTypes";
import {
  analyzeRepoPlaybook,
  PolicyExceptionRepoCard,
  type RepoExceptionState,
} from "./PolicyExceptionRepoCard";

const REPO_INPUT_RE = /^(?:\*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?)$/;

type ExceptionRepoFilter = "all" | "playbook" | "waived";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeToggleValue(value: unknown, fallback: string): string | null {
  if (value === true) return fallback;
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

const HYGIENE_DISABLED_VALUES = new Set(["off", "exempt", "false", "disabled", "none"]);

function isHygieneEnforcedValue(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    return Boolean(trimmed) && !HYGIENE_DISABLED_VALUES.has(trimmed);
  }
  return false;
}

function extractRepoStates(entries: unknown): ReadonlyMap<string, RepoExceptionState> {
  const out = new Map<string, RepoExceptionState>();
  if (!isPlainRecord(entries) || !isPlainRecord(entries.repos)) return out;
  for (const [repo, rawSpec] of Object.entries(entries.repos)) {
    const trimmedRepo = repo.trim();
    if (!trimmedRepo || !isPlainRecord(rawSpec)) continue;
    const guardsVal = normalizeToggleValue(rawSpec.guards, "exempt");
    const dependenciesVal = normalizeToggleValue(rawSpec.dependencies, "exempt");
    const hygieneEnforced = isHygieneEnforcedValue(rawSpec.hygiene);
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
      hygieneEnforced,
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
  for (const repo of exceptions?.playbookRepos ?? []) add(repo);
  for (const known of exceptions?.knownRepos ?? []) add(known);
  for (const added of addedRepos) add(added);

  return Array.from(byLower.values()).toSorted((a, b) => {
    if (a === "*") return -1;
    if (b === "*") return 1;
    return a.localeCompare(b);
  });
}

export function PolicyExceptionsSection({
  environmentId,
  exceptions,
  onExceptionsChange,
  defaultFilter = "all",
  showFilterBar = false,
}: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly exceptions: GuardExceptionsPayload | null;
  readonly onExceptionsChange: (next: GuardExceptionsPayload) => void;
  readonly defaultFilter?: ExceptionRepoFilter;
  readonly showFilterBar?: boolean;
}) {
  const gt = useGT();
  const [newRepo, setNewRepo] = useState("");
  const [addedRepos, setAddedRepos] = useState<ReadonlyArray<string>>([]);
  const [expandedOverrides, setExpandedOverrides] = useState<Readonly<Record<string, boolean>>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmWildcardGuards, setConfirmWildcardGuards] = useState(false);
  const [confirmWildcardPlaybook, setConfirmWildcardPlaybook] = useState(false);
  const [filterOverride, setFilterOverride] = useState<ExceptionRepoFilter | null>(null);
  const [query, setQuery] = useState("");

  const sections: ReadonlyArray<PlaybookExceptionSection> =
    exceptions?.sections && exceptions.sections.length > 0
      ? exceptions.sections
      : FALLBACK_PLAYBOOK_SECTIONS;
  const repoStates = extractRepoStates(exceptions?.entries);
  const wildcardHygieneEnforced = repoStates.get("*")?.hygieneEnforced ?? false;
  const repoNames = collectDisplayRepos(exceptions, addedRepos);
  const playbookRepoSet = new Set(
    (exceptions?.playbookRepos ?? []).map((r) => r.trim().toLowerCase()),
  );
  const playbookCount = repoNames.filter((r) => playbookRepoSet.has(r.toLowerCase())).length;
  const filter: ExceptionRepoFilter =
    filterOverride ??
    (defaultFilter === "playbook" && playbookCount === 0 && repoNames.length > 0
      ? "all"
      : defaultFilter);

  const hasWaiverForRepo = (lower: string): boolean => {
    const st = repoStates.get(lower);
    if (!st) return false;
    if (st.guardsEnabled || st.dependenciesEnabled) return true;
    const { waivedSections, extraRuleKeys, wildcardKey } = analyzeRepoPlaybook(st.playbookEntries);
    return Boolean(wildcardKey) || waivedSections.size > 0 || extraRuleKeys.length > 0;
  };

  const trimmedQuery = query.trim().toLowerCase();
  const visibleRepos = repoNames.filter((repo) => {
    const lower = repo.toLowerCase();
    if (filter === "playbook" && !playbookRepoSet.has(lower)) return false;
    if (filter === "waived" && !hasWaiverForRepo(lower)) return false;
    if (trimmedQuery && !lower.includes(trimmedQuery)) return false;
    return true;
  });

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
    setFilterOverride("all");
    setQuery("");
    setExpandedOverrides((prev) => ({ ...prev, [targetName.toLowerCase()]: true }));
    setNewRepo("");
  };

  const handleToggle = (
    repo: string,
    scope: "guards" | "playbook" | "dependencies" | "hygiene",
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

  const waivedCount = repoNames.filter((r) => hasWaiverForRepo(r.toLowerCase())).length;

  return (
    <div className="overflow-hidden rounded-[inherit]">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
        <p className="basis-full text-2xs text-muted-foreground">
          {exceptions?.path
            ? gt("Loaded from {path}", { path: exceptions.path })
            : gt("No exceptions.json file found on this host; toggling a switch will create it.")}
        </p>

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
            <PlusIcon />
            <T>Add repo</T>
          </Button>
        </form>

        {showFilterBar ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-muted/60 p-0.5 text-xs dark:bg-code">
              {(
                [
                  { id: "all", label: gt("All ({count})", { count: repoNames.length }) },
                  { id: "playbook", label: gt("Playbook ({count})", { count: playbookCount }) },
                  { id: "waived", label: gt("Waived ({count})", { count: waivedCount }) },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={filter === item.id}
                  className={
                    filter === item.id
                      ? "cursor-pointer rounded-md bg-card px-2.5 py-1 font-medium text-foreground shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      : "cursor-pointer rounded-md px-2.5 py-1 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  }
                  onClick={() => setFilterOverride(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <div className="flex min-w-[180px] items-center gap-1.5">
              <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <Input
                size="sm"
                className="w-full"
                value={query}
                aria-label={gt("Filter repositories")}
                placeholder={gt("Filter repos…")}
                onChange={(e) => setQuery(e.target.value)}
              />
              {query ? (
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt("Clear repository filter")}
                  onClick={() => setQuery("")}
                >
                  <XIcon className="size-3.5" />
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {visibleRepos.length === 0 ? (
        <div className="flex flex-col items-center gap-2.5 border-t border-border/75 px-4 py-8 text-center text-xs text-muted-foreground">
          <span className="flex size-9 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground/80">
            <ShieldAlertIcon className="size-4" />
          </span>
          <span>
            {repoNames.length === 0
              ? gt("No repositories configured. Add a repo above to toggle exceptions.")
              : gt("No repositories match the current filter.")}
          </span>
        </div>
      ) : (
        <div className="divide-y divide-border/75 border-t border-border/75">
          {visibleRepos.map((repo) => {
            const lower = repo.toLowerCase();
            const state = repoStates.get(lower) ?? {
              guardsEnabled: false,
              dependenciesEnabled: false,
              hygieneEnforced: false,
              playbookEntries: {},
            };
            const isExpanded = expandedOverrides[lower] ?? hasWaiverForRepo(lower);
            return (
              <PolicyExceptionRepoCard
                key={repo}
                repo={repo}
                state={state}
                sections={sections}
                isPlaybookRepo={playbookRepoSet.has(lower)}
                wildcardHygieneEnforced={wildcardHygieneEnforced}
                isExpanded={isExpanded}
                disabled={!environmentId || busyKey !== null}
                confirmWildcardGuards={repo === "*" && confirmWildcardGuards}
                confirmWildcardPlaybook={repo === "*" && confirmWildcardPlaybook}
                onToggleExpand={() =>
                  setExpandedOverrides((prev) => ({ ...prev, [lower]: !isExpanded }))
                }
                onConfirmWildcardGuardsChange={setConfirmWildcardGuards}
                onConfirmWildcardPlaybookChange={setConfirmWildcardPlaybook}
                onToggle={handleToggle}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
