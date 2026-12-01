/** Per-repository policy exception card with guards, dependencies, overall playbook, and section toggles. */
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Switch } from "../components/ui/switch";
import { resolveCanonicalPlaybookSections, type PlaybookExceptionSection } from "./guardAuditTypes";

export interface RepoExceptionState {
  readonly guardsEnabled: boolean;
  readonly dependenciesEnabled: boolean;
  readonly hygieneEnforced: boolean;
  readonly playbookEntries: Readonly<Record<string, string>>;
}

export function analyzeRepoPlaybook(playbookEntries: Readonly<Record<string, string>>) {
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

export function PolicyExceptionRepoCard({
  repo,
  state,
  sections,
  isPlaybookRepo,
  wildcardHygieneEnforced = false,
  isExpanded,
  disabled,
  confirmWildcardGuards,
  confirmWildcardPlaybook,
  onToggleExpand,
  onConfirmWildcardGuardsChange,
  onConfirmWildcardPlaybookChange,
  onToggle,
}: {
  readonly repo: string;
  readonly state: RepoExceptionState;
  readonly sections: ReadonlyArray<PlaybookExceptionSection>;
  readonly isPlaybookRepo: boolean;
  readonly wildcardHygieneEnforced?: boolean;
  readonly isExpanded: boolean;
  readonly disabled: boolean;
  readonly confirmWildcardGuards: boolean;
  readonly confirmWildcardPlaybook: boolean;
  readonly onToggleExpand: () => void;
  readonly onConfirmWildcardGuardsChange: (next: boolean) => void;
  readonly onConfirmWildcardPlaybookChange: (next: boolean) => void;
  readonly onToggle: (
    repo: string,
    scope: "guards" | "playbook" | "dependencies" | "hygiene",
    key: string,
    enabled: boolean,
  ) => void;
}) {
  const gt = useGT();
  const { waivedSections, extraRuleKeys, wildcardKey } = analyzeRepoPlaybook(state.playbookEntries);
  const activeWaiverCount = wildcardKey
    ? sections.length + extraRuleKeys.length
    : waivedSections.size + extraRuleKeys.length;
  const hasAnyWaiver = state.guardsEnabled || state.dependenciesEnabled || activeWaiverCount > 0;
  const inheritedWildcardHygiene = repo !== "*" && wildcardHygieneEnforced;
  const isHygieneEffective = state.hygieneEnforced || inheritedWildcardHygiene;

  return (
    <div data-exception-repo={repo} className="rounded-lg border border-border bg-card/60">
      <button
        type="button"
        aria-expanded={isExpanded}
        className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-sm hover:bg-muted/30"
        onClick={onToggleExpand}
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
          {isPlaybookRepo ? (
            <Badge size="sm" variant="outline">
              <T>Playbook</T>
            </Badge>
          ) : null}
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
          {isHygieneEffective ? (
            <Badge size="sm" variant="info">
              <T>Public hygiene</T>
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
                  <T>Host guards & ship-queue</T>
                </div>
                <div className="font-mono text-2xs text-muted-foreground">guards</div>
              </div>
              <Switch
                checked={!state.guardsEnabled}
                disabled={disabled}
                aria-label={gt("Enforce host guards for {repo}", { repo })}
                onCheckedChange={(checked) => {
                  const nextEnforced = Boolean(checked);
                  if (repo === "*" && !nextEnforced) {
                    onConfirmWildcardGuardsChange(true);
                    return;
                  }
                  onConfirmWildcardGuardsChange(false);
                  onToggle(repo, "guards", "guards", !nextEnforced);
                }}
              />
            </div>
            {repo === "*" && confirmWildcardGuards && !state.guardsEnabled ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 text-xs">
                <span className="text-warning-foreground">
                  <T>Disable host guards for every repository on this host?</T>
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => onConfirmWildcardGuardsChange(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={disabled}
                    onClick={() => {
                      onConfirmWildcardGuardsChange(false);
                      onToggle("*", "guards", "guards", true);
                    }}
                  >
                    <T>Confirm disable all</T>
                  </Button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">
                <T>Renovate dependency gate</T>
              </div>
              <div className="font-mono text-2xs text-muted-foreground">dependencies</div>
            </div>
            <Switch
              checked={!state.dependenciesEnabled}
              disabled={disabled}
              aria-label={gt("Enforce Renovate dependency gate for {repo}", { repo })}
              onCheckedChange={(checked) => {
                onToggle(repo, "dependencies", "dependencies", !Boolean(checked));
              }}
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">
                <T>Public hygiene (private repo)</T>
              </div>
              <div className="font-mono text-2xs text-muted-foreground">
                {repo === "*"
                  ? gt("hygiene · enforce on all private repos")
                  : inheritedWildcardHygiene
                    ? gt("hygiene · enforced via * (all repos)")
                    : gt("hygiene · public repos always enforced")}
              </div>
            </div>
            <Switch
              checked={isHygieneEffective}
              disabled={disabled || inheritedWildcardHygiene}
              aria-label={gt("Enforce public hygiene for {repo}", { repo })}
              onCheckedChange={(checked) => {
                onToggle(repo, "hygiene", "hygiene", Boolean(checked));
              }}
            />
          </div>

          <div
            className={
              wildcardKey
                ? "space-y-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2"
                : "space-y-2 rounded-md border border-border/60 bg-muted/20 px-3 py-2"
            }
          >
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground">
                  {wildcardKey ? (
                    <T>All playbook sections disabled</T>
                  ) : (
                    <T>Playbook enforcement (all sections)</T>
                  )}
                </div>
                <div className="font-mono text-2xs text-muted-foreground">
                  {wildcardKey ?? "playbook.*"}
                </div>
              </div>
              <Switch
                checked={!wildcardKey}
                disabled={disabled}
                aria-label={gt("Enforce all playbook sections for {repo}", { repo })}
                onCheckedChange={(checked) => {
                  const nextEnforced = Boolean(checked);
                  if (repo === "*" && !nextEnforced) {
                    onConfirmWildcardPlaybookChange(true);
                    return;
                  }
                  onConfirmWildcardPlaybookChange(false);
                  onToggle(repo, "playbook", wildcardKey ?? "*", !nextEnforced);
                }}
              />
            </div>
            {repo === "*" && confirmWildcardPlaybook && !wildcardKey ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 text-xs">
                <span className="text-warning-foreground">
                  <T>Disable every playbook section for every repository on this host?</T>
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => onConfirmWildcardPlaybookChange(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={disabled}
                    onClick={() => {
                      onConfirmWildcardPlaybookChange(false);
                      onToggle("*", "playbook", "*", true);
                    }}
                  >
                    <T>Confirm disable all</T>
                  </Button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <div className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
              <T>Playbook sections</T>
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
              {sections.map((sec) => {
                const isEnforced = !wildcardKey && !waivedSections.has(sec.key);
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
                      checked={isEnforced}
                      disabled={disabled || Boolean(wildcardKey)}
                      aria-label={gt("Enforce {section} for {repo}", {
                        section: sec.key,
                        repo,
                      })}
                      onCheckedChange={(checked) => {
                        onToggle(repo, "playbook", sec.key, !Boolean(checked));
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
                    <span className="truncate font-mono text-xs text-foreground">{ruleKey}</span>
                    <Switch
                      checked={false}
                      disabled={disabled}
                      aria-label={gt("Enforce {section} for {repo}", {
                        section: ruleKey,
                        repo,
                      })}
                      onCheckedChange={(checked) => {
                        if (checked) onToggle(repo, "playbook", ruleKey, false);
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
}
