import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { fileDisplayName } from "@t3tools/shared/path";
import { FolderIcon, LayersIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";

import { useSetEnvironmentPinned } from "../../hooks/useEnvironmentPin";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeMenu } from "./SettingsScopeMenu";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import {
  ALL_CHECKOUTS_VALUE,
  ALL_ENVIRONMENTS_VALUE,
  ALL_PROJECTS_VALUE,
  countProjectDisplayNames,
  environmentAxisValue,
  projectAxisValue,
  projectScopeMenuGroups,
  selectCheckoutAxis,
  selectEnvironmentAxis,
  selectProjectAxis,
  settingsScopeCheckoutChoices,
  settingsScopeCheckoutLabel,
  settingsScopeEnvironmentAddress,
  settingsScopeEnvironmentLabel,
  settingsScopeEnvironmentLabels,
  settingsScopeProjectMachines,
} from "./settingsScopeAxis";
import { useAccessEnvironment } from "./useAccessEnvironment";
import { useRenderedSettingsPathname } from "./useRenderedSettingsPathname";

export const SETTINGS_DEVICE_ONLY_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/chat",
  "/settings/diffs",
  "/settings/snap-shot",
  "/settings/connections",
  // DevTools picks its target host/environment on the page itself.
  "/settings/access",
  "/settings/devtools",
  "/settings/about",
  "/settings/open-source-licenses",
]);

interface SettingsScopeMenuProps {
  readonly value: SettingsScopeSearch;
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly environments: readonly EnvironmentPresentation[];
  readonly singleEnvironment: boolean;
  readonly onChange: (next: SettingsScopeSearch) => void;
}

export function SettingsScopeSentence() {
  const scope = useOptionalSettingsScope();
  const pathname = useRenderedSettingsPathname();
  const { environments } = useEnvironments();
  if (pathname === "/settings/access") return <AccessScopeSentence />;
  if (scope === null || SETTINGS_DEVICE_ONLY_PATHS.has(pathname)) return null;
  const props: SettingsScopeMenuProps = {
    value: scope.search,
    singleEnvironment: scope.singleEnvironment,
    groups: scope.groups,
    environments,
    onChange: scope.selectScope,
  };
  const group = scope.groups.find((candidate) => candidate.projectKey === scope.search.project);
  const hasCheckouts = group ? settingsScopeCheckoutChoices(group, scope.search).length > 0 : false;
  const project = <ProjectScopeMenu {...props} />;
  const environment = <EnvironmentScopeMenu {...props} />;
  const checkout = <CheckoutScopeMenu {...props} />;
  const onEnvironment = scope.search.machine || scope.scope.kind === "checkout";
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-3 text-sm text-muted-foreground sm:px-4">
      {onEnvironment && hasCheckouts ? (
        <T context="settings scope sentence; each variable is a menu">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">Applying settings for</span>
            <Var>{project}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">on</span>
            <Var>{environment}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">in</span>
            <Var>{checkout}</Var>
          </span>
        </T>
      ) : onEnvironment ? (
        <T context="settings scope sentence; each variable is a menu">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">Applying settings for</span>
            <Var>{project}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">on</span>
            <Var>{environment}</Var>
          </span>
        </T>
      ) : hasCheckouts ? (
        <T context="settings scope sentence; each variable is a menu">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">Applying settings for</span>
            <Var>{project}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">across</span>
            <Var>{environment}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">in</span>
            <Var>{checkout}</Var>
          </span>
        </T>
      ) : (
        <T context="settings scope sentence; each variable is a menu">
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">Applying settings for</span>
            <Var>{project}</Var>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0">across</span>
            <Var>{environment}</Var>
          </span>
        </T>
      )}
    </p>
  );
}

/** Access has no projects, so a picked one is left alone and not shown. */
function AccessScopeSentence() {
  const { search, selectScope } = useSettingsScope();
  const machine = search.machine === undefined ? null : EnvironmentId.make(search.machine);
  const { candidates } = useAccessEnvironment(machine);
  if (candidates.length < 2) return null;
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-1.5 px-3 text-sm text-muted-foreground sm:px-4">
      <span className="shrink-0">
        <T>Showing access for</T>
      </span>
      <EnvironmentScopeMenu
        value={{ machine: search.machine }}
        groups={[]}
        environments={candidates}
        singleEnvironment={false}
        onChange={(next) => selectScope({ ...search, machine: next.machine })}
      />
    </p>
  );
}

function EnvironmentScopeMenu({
  value,
  groups,
  environments,
  onChange,
  singleEnvironment,
}: SettingsScopeMenuProps) {
  const messages = useMessages();
  const gt = useGT();
  const setEnvironmentPinned = useSetEnvironmentPinned();
  const resolved = resolveSettingsScope(value, groups, environments, messages);
  const environmentValue = environmentAxisValue(
    value,
    resolved.kind === "checkout" ? resolved.environmentId : null,
  );
  const selected = environments.find(
    (environment) => environment.environmentId === environmentValue,
  );
  const project = groups.find((group) => group.projectKey === value.project);
  const memberEnvironmentIds = project
    ? new Set(project.memberProjects.map((member) => member.environmentId))
    : null;
  const options = memberEnvironmentIds
    ? environments.filter((environment) => memberEnvironmentIds.has(environment.environmentId))
    : environments;
  return (
    <SettingsScopeMenu
      ariaLabel={gt`Environment scope`}
      icon={
        selected ? (
          <EnvironmentMachineIcon
            aria-hidden
            kind={resolveEnvironmentMachineKind(selected.serverConfig)}
            className="size-3.5 shrink-0"
          />
        ) : null
      }
      label={
        selected
          ? settingsScopeEnvironmentLabel(selected, environments)
          : environmentValue !== ALL_ENVIRONMENTS_VALUE
            ? gt`Unavailable environment`
            : singleEnvironment
              ? gt`No environments`
              : gt`All environments`
      }
      value={environmentValue}
      onChange={(next) => onChange(selectEnvironmentAxis(value, next))}
      searchLabel={gt`Search environments`}
      allOption={
        singleEnvironment
          ? null
          : {
              value: ALL_ENVIRONMENTS_VALUE,
              label: gt`All environments`,
              icon: <LayersIcon aria-hidden className="size-3.5 shrink-0" />,
            }
      }
      optionValues={options.map((environment) => environment.environmentId)}
      getOptions={() =>
        options.map((environment) => {
          const { primary, secondary } = settingsScopeEnvironmentLabels(environment, environments);
          return {
            value: environment.environmentId,
            label: primary,
            secondary:
              environments.length <= 1
                ? ""
                : secondary || settingsScopeEnvironmentAddress(environment),
            icon: (
              <EnvironmentMachineIcon
                aria-hidden
                kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                className="size-3.5 shrink-0"
              />
            ),
            offline: environment.connection.phase !== "connected",
            pin: {
              name: primary,
              pinned: environment.pinned,
              onToggle: () => setEnvironmentPinned(environment.environmentId, !environment.pinned),
            },
          };
        })
      }
    />
  );
}

function CheckoutScopeMenu({ value, groups, onChange }: SettingsScopeMenuProps) {
  const gt = useGT();
  const group = groups.find((candidate) => candidate.projectKey === value.project);
  const checkouts = group ? settingsScopeCheckoutChoices(group, value) : [];
  if (checkouts.length === 0) return null;
  const selected = checkouts.find((member) => member.physicalProjectKey === value.checkout);
  return (
    <SettingsScopeMenu
      ariaLabel={gt`Checkout scope`}
      icon={<FolderIcon aria-hidden className="size-3.5 shrink-0" />}
      label={
        selected
          ? settingsScopeCheckoutLabel(selected, checkouts)
          : value.checkout
            ? gt`Unavailable checkout`
            : gt`All checkouts`
      }
      value={value.checkout ?? ALL_CHECKOUTS_VALUE}
      onChange={(next) =>
        onChange(
          selectCheckoutAxis(
            value,
            checkouts.find((member) => member.physicalProjectKey === next) ?? null,
          ),
        )
      }
      searchLabel={gt`Search checkouts`}
      allOption={{ value: ALL_CHECKOUTS_VALUE, label: gt`All checkouts` }}
      optionValues={checkouts.map((member) => member.physicalProjectKey)}
      getOptions={() =>
        checkouts.map((member) => ({
          value: member.physicalProjectKey,
          label: fileDisplayName(member.workspaceRoot),
          secondary: member.workspaceRoot,
          offline: member.offline,
        }))
      }
    />
  );
}

function ProjectScopeMenu({ value, groups, environments, onChange }: SettingsScopeMenuProps) {
  const gt = useGT();
  const selected = groups.find((group) => group.projectKey === value.project);
  const filteredGroups = projectScopeMenuGroups(groups, value);
  return (
    <SettingsScopeMenu
      ariaLabel={gt`Project scope`}
      icon={selected ? <ProjectFavicon project={selected} className="size-3.5 shrink-0" /> : null}
      label={selected?.displayName ?? (value.project ? gt`Unavailable project` : gt`All projects`)}
      value={projectAxisValue(value)}
      onChange={(next) => onChange(selectProjectAxis(value, next))}
      searchLabel={gt`Search projects`}
      allOption={{ value: ALL_PROJECTS_VALUE, label: gt`All projects` }}
      optionValues={filteredGroups.map((group) => group.projectKey)}
      getOptions={() => {
        const projects = filteredGroups.map((group) => ({
          group,
          machines: settingsScopeProjectMachines(group, environments, true).join(", "),
        }));
        const nameCounts = countProjectDisplayNames(filteredGroups);
        const nameMachineCounts = new Map<string, number>();
        for (const { group, machines } of projects) {
          const pairKey = `${group.displayName}\0${machines}`;
          nameMachineCounts.set(pairKey, (nameMachineCounts.get(pairKey) ?? 0) + 1);
        }
        return projects.map(({ group, machines }) => {
          const hasSameName = (nameCounts.get(group.displayName) ?? 0) > 1;
          const hasSameNameAndMachines =
            hasSameName && (nameMachineCounts.get(`${group.displayName}\0${machines}`) ?? 0) > 1;
          const location = !hasSameName
            ? environments.length > 1
              ? group.workspaceRoot
              : ""
            : hasSameNameAndMachines
              ? `${machines} · ${group.workspaceRoot}`
              : machines;
          return {
            value: group.projectKey,
            label: group.displayName,
            secondary: group.archived
              ? [gt({ context: "project state" })`Archived`, location].filter(Boolean).join(" · ")
              : location,
            icon: (
              <ProjectFavicon
                project={group}
                className="size-3.5 shrink-0"
                defer={filteredGroups.length > 6}
              />
            ),
            offline: group.offline,
          };
        });
      }}
    />
  );
}
