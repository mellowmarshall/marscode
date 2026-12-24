import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  type OrchestratorMcpTaskRole,
  type ResolvedMcpServer,
  type ThreadToolOverrides,
  mcpServerTransportSummary,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  applyThreadToolOverrides,
  isSkillDisabled,
  isT3McpServer,
  mcpServerStartsEagerly,
} from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";

const AGENT_MCP_WILDCARD = "*";

export interface ResolveAgentToolsOptions {
  readonly delegatedRole?: OrchestratorMcpTaskRole | undefined;
  readonly knownAgentMcpServers?: ReadonlyArray<string> | undefined;
}

function resolveAgentMcpPolicy(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  delegatedRole?: OrchestratorMcpTaskRole,
): {
  readonly wildcardOff: boolean;
  readonly explicitStates: ReadonlyMap<string, boolean>;
} {
  let wildcardOff = settings.disabledAgentMcpServers.includes(AGENT_MCP_WILDCARD);
  const explicitStates = new Map<string, boolean>();
  for (const name of settings.disabledAgentMcpServers) {
    if (name !== AGENT_MCP_WILDCARD) explicitStates.set(name, true);
  }
  const applyLayer = (entries: Readonly<Record<string, boolean>> | undefined, invert = false) => {
    if (entries === undefined) return;
    if (Object.hasOwn(entries, AGENT_MCP_WILDCARD)) {
      const nextWildcardOff = invert ? !entries[AGENT_MCP_WILDCARD]! : entries[AGENT_MCP_WILDCARD]!;
      wildcardOff = nextWildcardOff;
      if (nextWildcardOff) {
        for (const [name, off] of explicitStates) {
          if (!off) explicitStates.delete(name);
        }
      }
    }
    for (const [name, value] of Object.entries(entries)) {
      if (name !== AGENT_MCP_WILDCARD) explicitStates.set(name, invert ? !value : value);
    }
  };
  applyLayer(
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.disabledAgentMcpServers,
  );
  applyLayer(
    delegatedRole === undefined ? undefined : settings.disabledAgentMcpServersByRole[delegatedRole],
  );
  applyLayer(threadOverrides?.agentMcpServers, true);
  return { wildcardOff, explicitStates };
}

export function usesAgentMcpWildcard(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  delegatedRole?: OrchestratorMcpTaskRole,
): boolean {
  return resolveAgentMcpPolicy(settings, projectId, threadOverrides, delegatedRole).wildcardOff;
}

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  options?: ResolveAgentToolsOptions,
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(
    resolveProjectSettings(settings, projectId).settings,
    threadOverrides,
  );
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, { transport }]) => ({
      name,
      transport,
      ...(transport.type === "stdio" && mcpServerStartsEagerly(settings, projectId, name)
        ? { eager: true }
        : {}),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  const { wildcardOff, explicitStates } = resolveAgentMcpPolicy(
    settings,
    projectId,
    threadOverrides,
    options?.delegatedRole,
  );
  const offNames = new Set<string>();
  for (const [name, off] of explicitStates) {
    if (off) offNames.add(name);
  }
  if (wildcardOff) {
    for (const name of options?.knownAgentMcpServers ?? []) {
      if (name !== AGENT_MCP_WILDCARD && explicitStates.get(name) !== false) {
        offNames.add(name);
      }
    }
  }
  // A server T3 itself gives the agent has its own switch; the list only reaches the agent's own.
  const agentServersOff = [...offNames].filter((name) => !isT3McpServer(settings, name));
  return agentTools(servers, effective.disabledSkills, agentServersOff);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  const fingerprint =
    servers.length === 0 && disabledSkills.length === 0 && disabledAgentMcpServers.length === 0
      ? ""
      : JSON.stringify({ servers, disabledSkills, disabledAgentMcpServers });
  return {
    servers,
    disabledSkills,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    fingerprint,
  };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
}): AgentToolsList {
  const project = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}
