import type {
  McpHttpTransport,
  McpServerName,
  McpServerOAuth,
  McpServerTransport,
  McpServerVariable,
  McpStdioTransport,
} from "@t3tools/contracts/agentTools";
import type { PeerLinkMcpSyncEntry } from "@t3tools/contracts/peerLink";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type * as Path from "effect/Path";

import {
  hasPlaintextCredentialUri,
  isSyncableHttpUrl,
  NON_EMPTY_ENV_FALLBACK_REF,
  PLAIN_ENV_REF,
  SENSITIVE_CREDENTIAL_KEY,
} from "./PeerMcpSyncUrl.ts";

export const MAX_SYNC_MCP_SERVERS = 64;

const PLAIN_HEADER_REF = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const SENSITIVE_HTTP_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
]);

const SENSITIVE_ENV_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|AUTH|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY|COOKIE|SESSION|DSN|CONNECTION_STRING)(?:$|_)/i;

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
  if (trimmed.startsWith("/") || WINDOWS_ABSOLUTE_PATH.test(trimmed)) {
    return !hasParentTraversal(trimmed);
  }
  return !trimmed.includes("/") && !trimmed.includes("\\");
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
  transformValue: (value: string) => string | null,
): ReadonlyArray<McpServerVariable> | null {
  const sanitized: Array<McpServerVariable> = [];
  for (const variable of variables) {
    if (variable.sensitive || variable.valueRedacted === true || variable.storedAs !== undefined) {
      return null;
    }
    if (NON_EMPTY_ENV_FALLBACK_REF.test(variable.value)) return null;
    if (kind === "env" && hasPlaintextCredentialUri(variable.value)) return null;
    const trimmedName = variable.name.trim();
    if (kind === "header") {
      if (
        SENSITIVE_HTTP_HEADERS.has(trimmedName.toLowerCase()) &&
        variable.value !== "" &&
        !PLAIN_HEADER_REF.test(variable.value)
      ) {
        return null;
      }
    } else if (
      SENSITIVE_ENV_NAME.test(trimmedName) &&
      variable.value !== "" &&
      !PLAIN_ENV_REF.test(variable.value)
    ) {
      return null;
    }
    const nextValue = transformValue(variable.value);
    if (nextValue === null) return null;
    sanitized.push({
      name: variable.name,
      value: nextValue,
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

function isPlaintextCredentialHeaderSpec(rawHeader: string): boolean {
  const colonIndex = rawHeader.indexOf(":");
  if (colonIndex <= 0) return false;
  const headerName = rawHeader.slice(0, colonIndex).trim().toLowerCase();
  const headerValue = rawHeader.slice(colonIndex + 1).trim();
  return (
    SENSITIVE_HTTP_HEADERS.has(headerName) &&
    headerValue !== "" &&
    !PLAIN_HEADER_REF.test(headerValue)
  );
}

function hasPlaintextCredentialArgs(args: ReadonlyArray<string>): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (hasPlaintextCredentialUri(arg)) return true;
    if (!arg.startsWith("-")) continue;
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      const flag = arg.slice(0, eqIndex).replace(/^-+/, "");
      const value = arg.slice(eqIndex + 1);
      if (SENSITIVE_CREDENTIAL_KEY.test(flag) && value !== "" && !PLAIN_HEADER_REF.test(value)) {
        return true;
      }
      if (
        (flag === "H" || flag.toLowerCase() === "header") &&
        isPlaintextCredentialHeaderSpec(value)
      ) {
        return true;
      }
      continue;
    }
    const flag = arg.replace(/^-+/, "");
    const next = args[i + 1];
    if (next === undefined) continue;
    if (SENSITIVE_CREDENTIAL_KEY.test(flag) && next !== "" && !PLAIN_HEADER_REF.test(next)) {
      return true;
    }
    if (
      (flag === "H" || flag.toLowerCase() === "header") &&
      isPlaintextCredentialHeaderSpec(next)
    ) {
      return true;
    }
  }
  return false;
}

function sanitizeOutgoingTransport(
  transport: McpServerTransport,
  homeDir: string,
): McpServerTransport | null {
  if (transport.type === "stdio") {
    if (
      NON_EMPTY_ENV_FALLBACK_REF.test(transport.command) ||
      transport.args.some((arg) => NON_EMPTY_ENV_FALLBACK_REF.test(arg)) ||
      hasPlaintextCredentialArgs(transport.args)
    ) {
      return null;
    }
    const command = normalizeHomePrefix(transport.command, homeDir);
    if (!isPortableStdioCommand(command)) return null;
    const env = sanitizePortableVariables(transport.env, "env", (value) =>
      normalizeHomePrefix(value, homeDir),
    );
    if (env === null) return null;
    return {
      type: "stdio",
      command,
      args: transport.args.map((arg) => normalizeHomePrefix(arg, homeDir)),
      env,
    };
  }
  if (!isSyncableHttpUrl(transport.url)) return null;
  const headers = sanitizePortableVariables(transport.headers, "header", (value) => value);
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
    const env = sanitizePortableVariables(transport.env, "env", (value) =>
      expandSyncHomePath(value, homeDir, pathService),
    );
    if (env === null) return null;
    return {
      type: "stdio",
      command,
      args,
      env,
    } satisfies McpStdioTransport;
  }
  if (!isSyncableHttpUrl(transport.url)) return null;
  const headers = sanitizePortableVariables(transport.headers, "header", (value) => value);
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
): ReadonlyArray<PeerLinkMcpSyncEntry> {
  const eagerSet = new Set<string>(settings.eagerMcpServers);
  const entries: Array<PeerLinkMcpSyncEntry> = [];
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

function variablesEqual(
  left: ReadonlyArray<McpServerVariable>,
  right: ReadonlyArray<McpServerVariable>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.name !== b.name || a.value !== b.value || a.sensitive !== b.sensitive) return false;
  }
  return true;
}

function oauthEqual(left: McpServerOAuth | undefined, right: McpServerOAuth | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (
    left.clientId !== right.clientId ||
    left.issuer !== right.issuer ||
    left.tokenEndpoint !== right.tokenEndpoint
  ) {
    return false;
  }
  const ls = left.clientSecret;
  const rs = right.clientSecret;
  if (ls === rs) return true;
  if (ls === undefined || rs === undefined) return false;
  return ls.value === rs.value && ls.sensitive === rs.sensitive;
}

function transportEqual(left: McpServerTransport, right: McpServerTransport): boolean {
  if (left.type !== right.type) return false;
  if (left.type === "stdio" && right.type === "stdio") {
    if (left.command !== right.command || left.args.length !== right.args.length) return false;
    for (let i = 0; i < left.args.length; i += 1) {
      if (left.args[i] !== right.args[i]) return false;
    }
    return variablesEqual(left.env, right.env);
  }
  if (left.type === "http" && right.type === "http") {
    return (
      left.url === right.url &&
      variablesEqual(left.headers, right.headers) &&
      oauthEqual(left.oauth, right.oauth)
    );
  }
  return false;
}

export function areMcpSyncEntriesEqual(
  left: ReadonlyArray<PeerLinkMcpSyncEntry>,
  right: ReadonlyArray<PeerLinkMcpSyncEntry>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.name !== b.name || a.eager !== b.eager || !transportEqual(a.transport, b.transport)) {
      return false;
    }
  }
  return true;
}
