import type {
  McpHttpTransport,
  McpServerName,
  McpServerOAuth,
  McpServerTransport,
  McpServerVariable,
  McpStdioTransport,
} from "@t3tools/contracts/agentTools";
import type { HostStateMcpEntry } from "@t3tools/contracts/hostState";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type * as Path from "effect/Path";

import {
  hasPlaintextCredentialArgs,
  isShellOrInlineEvalCommand,
  PLAIN_HEADER_REF,
} from "./PeerMcpSyncArgs.ts";
import { isSyncableHttpUrl, NON_EMPTY_ENV_FALLBACK_REF, PLAIN_ENV_REF } from "./PeerMcpSyncUrl.ts";

export const MAX_SYNC_MCP_SERVERS = 64;

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:$/;
const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]/;

function hasParentTraversal(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).some((segment) => segment === "..");
}

function isPortableStdioCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0 || trimmed !== command || trimmed.includes("\0")) return false;
  if (trimmed === "." || trimmed === "..") return false;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const rest = trimmed
      .slice(2)
      .replace(/[\\/]+/g, "/")
      .replace(/^\/+|\/+$/g, "");
    return rest.length > 0 && !hasParentTraversal(rest);
  }
  if (trimmed.startsWith("~")) return false;
  if (trimmed.startsWith("//")) return false;
  if (trimmed.startsWith("/") || WINDOWS_ABSOLUTE_PATH.test(trimmed)) {
    return !hasParentTraversal(trimmed);
  }
  return !trimmed.includes("/") && !trimmed.includes("\\") && !trimmed.includes(":");
}

export function normalizeHomePrefix(value: string, homeDir: string): string {
  const trimmedHome = homeDir.replace(/[\\/]+$/, "");
  if (trimmedHome.length === 0 || WINDOWS_DRIVE_ROOT.test(trimmedHome)) return value;
  const isWindowsHome = WINDOWS_ABSOLUTE_PATH.test(homeDir);
  if (isWindowsHome) {
    const normHome = trimmedHome.replaceAll("\\", "/");
    const normVal = value.replaceAll("\\", "/");
    const lowerHome = normHome.toLowerCase();
    const lowerVal = normVal.toLowerCase();
    if (lowerVal === lowerHome) return "~";
    if (lowerVal.startsWith(`${lowerHome}/`)) {
      const rest = normVal.slice(normHome.length + 1).replace(/^\/+/, "");
      return rest.length === 0 ? "~" : `~/${rest}`;
    }
    return value;
  }
  if (value === trimmedHome) return "~";
  if (value.startsWith(`${trimmedHome}/`) || value.startsWith(`${trimmedHome}\\`)) {
    const rest = value
      .slice(trimmedHome.length + 1)
      .replaceAll("\\", "/")
      .replace(/^\/+/, "");
    return rest.length === 0 ? "~" : `~/${rest}`;
  }
  return value;
}

export function expandSyncHomePath(
  value: string,
  homeDir: string,
  pathService: Pick<Path.Path, "join">,
): string | null {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    const segments = value
      .slice(2)
      .split(/[\\/]+/)
      .filter((segment) => segment.length > 0 && segment !== ".");
    if (segments.some((segment) => segment === "..")) return null;
    return segments.length === 0 ? homeDir : pathService.join(homeDir, ...segments);
  }
  return value;
}

function sanitizePortableVariables(
  variables: ReadonlyArray<McpServerVariable>,
  kind: "env" | "header",
): ReadonlyArray<McpServerVariable> | null {
  const allowedValue = kind === "header" ? PLAIN_HEADER_REF : PLAIN_ENV_REF;
  const sanitized: Array<McpServerVariable> = [];
  for (const variable of variables) {
    if (variable.sensitive || variable.valueRedacted === true || variable.storedAs !== undefined) {
      return null;
    }
    if (variable.value !== "" && !allowedValue.test(variable.value)) {
      return null;
    }
    sanitized.push({
      name: variable.name,
      value: variable.value,
      sensitive: false,
    });
  }
  return sanitized;
}

function sanitizePortableOAuth(
  oauth: McpServerOAuth | undefined,
): McpServerOAuth | null | undefined {
  if (oauth === undefined) return undefined;
  if (NON_EMPTY_ENV_FALLBACK_REF.test(oauth.clientId)) return null;
  if (oauth.issuer !== undefined && !isSyncableHttpUrl(oauth.issuer)) return null;
  if (oauth.tokenEndpoint !== undefined && !isSyncableHttpUrl(oauth.tokenEndpoint)) return null;
  const secret = oauth.clientSecret;
  if (secret !== undefined) {
    if (secret.sensitive || secret.valueRedacted === true || secret.storedAs !== undefined) {
      return null;
    }
    if (secret.value !== "" && !PLAIN_ENV_REF.test(secret.value)) return null;
  }
  return {
    clientId: oauth.clientId,
    ...(oauth.issuer === undefined ? {} : { issuer: oauth.issuer }),
    ...(oauth.tokenEndpoint === undefined ? {} : { tokenEndpoint: oauth.tokenEndpoint }),
    ...(secret === undefined
      ? {}
      : {
          clientSecret: {
            value: secret.value,
            sensitive: false,
          },
        }),
  };
}

function sanitizeOutgoingTransport(
  transport: McpServerTransport,
  homeDir: string,
): McpServerTransport | null {
  if (transport.type === "stdio") {
    if (
      NON_EMPTY_ENV_FALLBACK_REF.test(transport.command) ||
      transport.args.some((arg) => NON_EMPTY_ENV_FALLBACK_REF.test(arg)) ||
      isShellOrInlineEvalCommand(transport.command, transport.args) ||
      hasPlaintextCredentialArgs(transport.args)
    ) {
      return null;
    }
    const command = normalizeHomePrefix(transport.command, homeDir);
    if (!isPortableStdioCommand(command)) return null;
    const env = sanitizePortableVariables(transport.env, "env");
    if (env === null) return null;
    return {
      type: "stdio",
      command,
      args: transport.args.map((arg) => normalizeHomePrefix(arg, homeDir)),
      env,
    };
  }
  if (!isSyncableHttpUrl(transport.url)) return null;
  const headers = sanitizePortableVariables(transport.headers, "header");
  if (headers === null) return null;
  const oauth = sanitizePortableOAuth(transport.oauth);
  if (oauth === null) return null;
  return {
    type: "http",
    url: transport.url,
    headers,
    ...(oauth === undefined ? {} : { oauth }),
  };
}

export function sanitizeIncomingMcpTransport(
  transport: McpServerTransport,
  homeDir: string,
  pathService: Pick<Path.Path, "join">,
): McpServerTransport | null {
  if (transport.type === "stdio") {
    if (
      NON_EMPTY_ENV_FALLBACK_REF.test(transport.command) ||
      transport.args.some((arg) => NON_EMPTY_ENV_FALLBACK_REF.test(arg)) ||
      isShellOrInlineEvalCommand(transport.command, transport.args) ||
      hasPlaintextCredentialArgs(transport.args)
    ) {
      return null;
    }
    if (!isPortableStdioCommand(transport.command)) return null;
    const command = expandSyncHomePath(transport.command, homeDir, pathService);
    if (command === null || !isPortableStdioCommand(command)) return null;
    const args: Array<string> = [];
    for (const arg of transport.args) {
      const expanded = expandSyncHomePath(arg, homeDir, pathService);
      if (expanded === null) return null;
      args.push(expanded);
    }
    const env = sanitizePortableVariables(transport.env, "env");
    if (env === null) return null;
    return {
      type: "stdio",
      command,
      args,
      env,
    } satisfies McpStdioTransport;
  }
  if (!isSyncableHttpUrl(transport.url)) return null;
  const headers = sanitizePortableVariables(transport.headers, "header");
  if (headers === null) return null;
  const oauth = sanitizePortableOAuth(transport.oauth);
  if (oauth === null) return null;
  return {
    type: "http",
    url: transport.url,
    headers,
    ...(oauth === undefined ? {} : { oauth }),
  } satisfies McpHttpTransport;
}

export function collectSyncableMcpServers(
  settings: Pick<ServerSettings, "mcpServers" | "eagerMcpServers">,
  homeDir: string,
): ReadonlyArray<HostStateMcpEntry> {
  const eagerSet = new Set<string>(settings.eagerMcpServers);
  const entries: Array<HostStateMcpEntry> = [];
  const sortedNames = Object.keys(settings.mcpServers).toSorted();
  for (const rawName of sortedNames) {
    if (entries.length >= MAX_SYNC_MCP_SERVERS) break;
    const name = rawName as McpServerName;
    const server = settings.mcpServers[name];
    if (server === undefined || !server.enabled) continue;
    const transport = sanitizeOutgoingTransport(server.transport, homeDir);
    if (transport === null) continue;
    entries.push({
      name,
      transport,
      ...(transport.type === "stdio" && eagerSet.has(name) ? { eager: true } : {}),
    });
  }
  return entries;
}
