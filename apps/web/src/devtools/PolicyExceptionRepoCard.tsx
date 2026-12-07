/** Per-repository policy exception card with guards, dependencies, overall playbook, and section toggles. */
import type { ReactNode } from "react";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";

import { cn } from "~/lib/utils";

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

const GROUP_LABEL = "text-3xs font-medium tracking-wider text-muted-foreground uppercase";

function ExceptionToggleRow({
  title,
  code,
  waived = false,
  control,
  children,
}: {
  readonly title: ReactNode;
  readonly code: string;
  readonly waived?: boolean;
  readonly control: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className={cn("space-y-2 px-3 py-2 sm:px-4", waived && "bg-warning/8")}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-foreground">{title}</div>
          <div className="truncate font-mono text-2xs text-muted-foreground">{code}</div>
        </div>
        {control}
      </div>
      {children}
    </div>
  );
}

function WildcardConfirm({
  question,
  disabled,
  onCancel,
  onConfirm,
}: {
  readonly question: ReactNode;
  readonly disabled: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-warning/10 px-2.5 py-1.5 text-xs">
      <span className="text-warning-foreground">{question}</span>
      <div className="flex items-center gap-1.5">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" variant="destructive" disabled={disabled} onClick={onConfirm}>
          <T>Confirm disable all</T>
        </Button>
      </div>
    </div>
  );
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
    <div data-exception-repo={repo}>
      <button
        type="button"
        aria-expanded={isExpanded}
        className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2.5 text-left text-sm outline-none transition-colors duration-150 hover:bg-muted/30 focus-visible:bg-muted/30 sm:px-4"
        onClick={onToggleExpand}
      >
        <div className="flex min-w-0 items-center gap-2">
          {isExpanded ? (
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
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
            <span className="inline-flex items-center gap-1.5 text-2xs text-muted-foreground">
              <span aria-hidden className="size-1.5 rounded-full bg-success" />
              <T>Enforced</T>
            </span>
          ) : null}
        </div>
      </button>

      {isExpanded ? (
        <div className="border-t border-border/40 bg-muted/15 pb-3">
          <div className="divide-y divide-border/40 border-b border-border/40">
            <ExceptionToggleRow
              title={<T>Host guards & ship-queue</T>}
              code="guards"
              waived={state.guardsEnabled}
              control={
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
              }
            >
              {repo === "*" && confirmWildcardGuards && !state.guardsEnabled ? (
                <WildcardConfirm
                  question={<T>Disable host guards for every repository on this host?</T>}
                  disabled={disabled}
                  onCancel={() => onConfirmWildcardGuardsChange(false)}
                  onConfirm={() => {
                    onConfirmWildcardGuardsChange(false);
                    onToggle("*", "guards", "guards", true);
                  }}
                />
              ) : null}
            </ExceptionToggleRow>

            <ExceptionToggleRow
              title={<T>Renovate dependency gate</T>}
              code="dependencies"
              waived={state.dependenciesEnabled}
              control={
                <Switch
                  checked={!state.dependenciesEnabled}
                  disabled={disabled}
                  aria-label={gt("Enforce Renovate dependency gate for {repo}", { repo })}
                  onCheckedChange={(checked) => {
                    onToggle(repo, "dependencies", "dependencies", !checked);
                  }}
                />
              }
            />

            <ExceptionToggleRow
              title={<T>Public hygiene (private repo)</T>}
              code={
                repo === "*"
                  ? gt("hygiene · enforce on all private repos")
                  : inheritedWildcardHygiene
                    ? gt("hygiene · enforced via * (all repos)")
                    : gt("hygiene · public repos always enforced")
              }
              control={
                <Switch
                  checked={isHygieneEffective}
                  disabled={disabled || inheritedWildcardHygiene}
                  aria-label={gt("Enforce public hygiene for {repo}", { repo })}
                  onCheckedChange={(checked) => {
                    onToggle(repo, "hygiene", "hygiene", Boolean(checked));
                  }}
                />
              }
            />

            <ExceptionToggleRow
              title={
                wildcardKey ? (
                  <T>All playbook sections disabled</T>
                ) : (
                  <T>Playbook enforcement (all sections)</T>
                )
              }
              code={wildcardKey ?? "playbook.*"}
              waived={Boolean(wildcardKey)}
              control={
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
              }
            >
              {repo === "*" && confirmWildcardPlaybook && !wildcardKey ? (
                <WildcardConfirm
                  question={
                    <T>Disable every playbook section for every repository on this host?</T>
                  }
                  disabled={disabled}
                  onCancel={() => onConfirmWildcardPlaybookChange(false)}
                  onConfirm={() => {
                    onConfirmWildcardPlaybookChange(false);
                    onToggle("*", "playbook", "*", true);
                  }}
                />
              ) : null}
            </ExceptionToggleRow>
          </div>

          <div className="space-y-1 px-1.5 pt-2.5 sm:px-2.5">
            <div className={cn(GROUP_LABEL, "px-1.5")}>
              <T>Playbook sections</T>
            </div>
            <div className="grid grid-cols-1 gap-x-3 gap-y-px sm:grid-cols-2 lg:grid-cols-3">
              {sections.map((sec) => {
                const isEnforced = !wildcardKey && !waivedSections.has(sec.key);
                return (
                  <div
                    key={sec.key}
                    className={cn(
                      "flex items-center justify-between gap-2 rounded-md px-1.5 py-1 transition-colors duration-150",
                      isEnforced ? "hover:bg-muted/50" : "bg-warning/8",
                    )}
                  >
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span className="w-6 shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                        §{sec.section}
                      </span>
                      <span className="truncate text-xs text-foreground">{sec.label}</span>
                      <span className="truncate font-mono text-3xs text-muted-foreground">
                        {sec.key}
                      </span>
                    </div>
                    <Switch
                      size="sm"
                      checked={isEnforced}
                      disabled={disabled || Boolean(wildcardKey)}
                      aria-label={gt("Enforce {section} for {repo}", {
                        section: sec.key,
                        repo,
                      })}
                      onCheckedChange={(checked) => {
                        onToggle(repo, "playbook", sec.key, !checked);
                      }}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {extraRuleKeys.length > 0 ? (
            <div className="space-y-1 px-1.5 pt-2.5 sm:px-2.5">
              <div className={cn(GROUP_LABEL, "px-1.5")}>
                <T>Rule-level waivers</T>
              </div>
              <div className="flex flex-col gap-px">
                {extraRuleKeys.map((ruleKey) => (
                  <div
                    key={ruleKey}
                    className="flex items-center justify-between gap-2 rounded-md bg-warning/8 px-1.5 py-1"
                  >
                    <span className="truncate font-mono text-xs text-foreground">{ruleKey}</span>
                    <Switch
                      size="sm"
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
