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

export const MAX_SYNC_MCP_SERVERS = 64;

export function normalizeHomePrefix(value: string, homeDir: string): string {
  const trimmedHome = homeDir.replace(/[\\/]+$/, "");
  if (trimmedHome.length === 0) return value;
  if (value === trimmedHome) return "~";
  if (value.startsWith(`${trimmedHome}/`) || value.startsWith(`${trimmedHome}\\`)) {
    const rest = value.slice(trimmedHome.length + 1).replaceAll("\\", "/");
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

function isLoopbackOrUnsupportedHttpUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1" ||
    /^127\./.test(host) ||
    host.startsWith("::ffff:127.") ||
    host.startsWith("::ffff:7f")
  );
}

function sanitizePortableVariables(
  variables: ReadonlyArray<McpServerVariable>,
  transformValue: (value: string) => string | null,
): ReadonlyArray<McpServerVariable> | null {
  const sanitized: Array<McpServerVariable> = [];
  for (const variable of variables) {
    if (variable.sensitive || variable.valueRedacted === true || variable.storedAs !== undefined) {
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
  const secret = oauth.clientSecret;
  if (secret !== undefined) {
    if (secret.sensitive || secret.valueRedacted === true || secret.storedAs !== undefined) {
      return null;
    }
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
    const env = sanitizePortableVariables(transport.env, (value) =>
      normalizeHomePrefix(value, homeDir),
    );
    if (env === null) return null;
    return {
      type: "stdio",
      command: normalizeHomePrefix(transport.command, homeDir),
      args: transport.args.map((arg) => normalizeHomePrefix(arg, homeDir)),
      env,
    };
  }
  if (isLoopbackOrUnsupportedHttpUrl(transport.url)) return null;
  const headers = sanitizePortableVariables(transport.headers, (value) => value);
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
    const command = expandSyncHomePath(transport.command, homeDir, pathService);
    if (command === null || command.trim().length === 0) return null;
    const args: Array<string> = [];
    for (const arg of transport.args) {
      const expanded = expandSyncHomePath(arg, homeDir, pathService);
      if (expanded === null) return null;
      args.push(expanded);
    }
    const env = sanitizePortableVariables(transport.env, (value) =>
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
  if (isLoopbackOrUnsupportedHttpUrl(transport.url)) return null;
  const headers = sanitizePortableVariables(transport.headers, (value) => value);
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
