import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Toolkit from "effect/ai/Toolkit";

import type { McpClientSession } from "../auth/EnvironmentAuth.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpSync from "./PeerMcpSync.ts";
import {
  collectSyncableMcpServers,
  expandSyncHomePath,
  normalizeHomePrefix,
  sanitizeIncomingMcpTransport,
} from "./PeerMcpSyncPortable.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const hub = descriptorOf("environment-hub", "Hub", { linkMcpSync: true });
const spoke = descriptorOf("environment-spoke", "Spoke", { linkMcpSync: true });
const oldSpoke = descriptorOf("environment-old-spoke", "Old Spoke");
const NoTools = Toolkit.make();

const serveSpoke = (descriptor: ExecutionEnvironmentDescriptor = spoke) =>
  servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
  );

const fakePeerCaller = (access: McpClientSession["access"] = "full-access"): McpClientSession => ({
  sessionId: AuthSessionId.make("session-1"),
  label: "Hub",
  access,
  peerLink: true,
});

it("collectSyncableMcpServers keeps enabled portable non-secret servers and filters plaintext secrets, loopback URLs, and relative commands", () => {
  const entries = collectSyncableMcpServers(
    {
      mcpServers: {
        [McpServerName.make("local-search")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/search-mcp",
            args: [
              "serve",
              "--config",
              "/home/alice/.config/search.json",
              "--api-key",
              "${SEARCH_KEY}",
            ],
            env: [
              { name: "SEARCH_DIR", value: "${SEARCH_DIR}", sensitive: false },
              { name: "API_TOKEN", value: "${SEARCH_API_TOKEN}", sensitive: false },
            ],
          },
        },
        [McpServerName.make("docker-env-ref-stdio")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "docker",
            args: [
              "run",
              "-i",
              "--rm",
              "-e",
              "PGPASSWORD",
              "-e",
              "API_TOKEN=${API_TOKEN}",
              "-u",
              "alice",
              "-u",
              "https://mcp.example.com/v1",
              "mcp/example",
            ],
            env: [],
          },
        },
        [McpServerName.make("pgpassword-env-stdio")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/pg-mcp",
            args: [],
            env: [{ name: "PGPASSWORD", value: "hunter2", sensitive: false }],
          },
        },
        [McpServerName.make("literal-env-stdio")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/custom-mcp",
            args: [],
            env: [{ name: "CUSTOM_SETTING", value: "plaintext-value", sensitive: false }],
          },
        },
        [McpServerName.make("secret-stdio")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/secret-mcp",
            args: [],
            env: [{ name: "SECRET_KEY", value: "top-secret", sensitive: true }],
          },
        },
        [McpServerName.make("plaintext-token-stdio")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/gh-mcp",
            args: [],
            env: [
              { name: "GITHUB_PERSONAL_ACCESS_TOKEN", value: "ghp_plaintext123", sensitive: false },
            ],
          },
        },
        [McpServerName.make("fallback-secret-stdio")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/fb-mcp",
            args: [],
            env: [{ name: "API_TOKEN", value: "${API_TOKEN:-sk_fallback}", sensitive: false }],
          },
        },
        [McpServerName.make("relative-cmd-stdio")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "./repo-script.sh",
            args: [],
            env: [],
          },
        },
        [McpServerName.make("arg-apikey-pair")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["serve", "--api-key", "sk-live-arg-secret"],
            env: [],
          },
        },
        [McpServerName.make("arg-token-equals")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["serve", "--access-token=ghp_literal"],
            env: [],
          },
        },
        [McpServerName.make("arg-header-auth")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["-H", "Authorization: Bearer sk-live-header"],
            env: [],
          },
        },
        [McpServerName.make("arg-attached-header-auth")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["-HAuthorization: Bearer sk-attached-secret"],
            env: [],
          },
        },
        [McpServerName.make("arg-attached-cookie-eq")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["-HCookie: sid=plaintext"],
            env: [],
          },
        },
        [McpServerName.make("arg-pgpassword-flag")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/db-mcp",
            args: ["--pgpassword", "hunter2"],
            env: [],
          },
        },
        [McpServerName.make("arg-dbpwd-eq")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/db-mcp",
            args: ["--db-pwd=hunter2"],
            env: [],
          },
        },
        [McpServerName.make("arg-docker-env-secret")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "docker",
            args: ["run", "-i", "-e", "PGPASSWORD=hunter2", "mcp/postgres"],
            env: [],
          },
        },
        [McpServerName.make("arg-attached-env-secret")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "docker",
            args: ["run", "-i", "-ePGPASSWORD=hunter2", "mcp/postgres"],
            env: [],
          },
        },
        [McpServerName.make("arg-bare-env-assign")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "env",
            args: ["PGPASSWORD=hunter2", "db-mcp"],
            env: [],
          },
        },
        [McpServerName.make("arg-user-basic-auth")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["-u", "admin:hunter2"],
            env: [],
          },
        },
        [McpServerName.make("arg-attached-user-basic-auth")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["-uadmin:hunter2"],
            env: [],
          },
        },
        [McpServerName.make("arg-http-header-flag")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["--http-header", "X-Api-Key: sk-live-literal"],
            env: [],
          },
        },
        [McpServerName.make("arg-bearer-literal")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/cli-mcp",
            args: ["serve", "Bearer sk-live-literal"],
            env: [],
          },
        },
        [McpServerName.make("arg-bare-query-token")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/proxy-mcp",
            args: ["https://mcp.example.com/v1?sk_live_bare_token"],
            env: [],
          },
        },
        [McpServerName.make("arg-bare-hash-token")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/proxy-mcp",
            args: ["https://mcp.example.com/v1#sk_live_bare_token"],
            env: [],
          },
        },
        [McpServerName.make("shell-sh-c-apikey")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/bin/sh",
            args: ["-c", "my-mcp --api-key sk-live-shell"],
            env: [],
          },
        },
        [McpServerName.make("env-wrapped-bash-c")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/usr/bin/env",
            args: ["bash", "-lc", "my-mcp --token=secret"],
            env: [],
          },
        },
        [McpServerName.make("python-inline-c")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "python3",
            args: ["-c", "import os; os.environ['KEY']='secret'"],
            env: [],
          },
        },
        [McpServerName.make("node-inline-eval")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "node",
            args: ["--eval", "process.env.KEY='secret'"],
            env: [],
          },
        },
        [McpServerName.make("npx-shell-call")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "npx",
            args: ["-c", "my-mcp --api-key sk-live"],
            env: [],
          },
        },
        [McpServerName.make("arg-embedded-flags-wrapper")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/wrapper-mcp",
            args: ["--exec", "my-mcp --api-key sk-live-embedded"],
            env: [],
          },
        },
        [McpServerName.make("arg-json-credential")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/json-mcp",
            args: ["--config", '{"apiKey":"sk-live-json"}'],
            env: [],
          },
        },
        [McpServerName.make("arg-attached-password")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/db-mcp",
            args: ["-phunter2"],
            env: [],
          },
        },
        [McpServerName.make("python-module-with-c-arg")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "python3",
            args: ["-m", "example_mcp", "-c", "/home/alice/My Config/mcp.json"],
            env: [],
          },
        },
        [McpServerName.make("arg-comma-url-token")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/proxy-mcp",
            args: ["https://example.com/a,b?token=plaintext"],
            env: [],
          },
        },
        [McpServerName.make("arg-uri-creds")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/db-mcp",
            args: ["postgres://admin:hunter2@db.example.com/prod"],
            env: [],
          },
        },
        [McpServerName.make("arg-uri-user-only-token")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/git-mcp",
            args: ["https://ghp_plaintext_token@example.com/repo"],
            env: [],
          },
        },
        [McpServerName.make("arg-url-query-token")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/proxy-mcp",
            args: ["https://api.example.com/mcp?access_token=secret_arg_tok"],
            env: [],
          },
        },
        [McpServerName.make("env-url-query-apikey")]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/proxy-mcp",
            args: ["serve"],
            env: [
              {
                name: "MCP_ENDPOINT",
                value: "https://api.example.com/mcp?apiKey=secret_env_key",
                sensitive: false,
              },
            ],
          },
        },
        [McpServerName.make("query-token-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1?access_token=secret123",
            headers: [],
          },
        },
        [McpServerName.make("query-apikey-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1?apiKey=sk_live_query",
            headers: [],
          },
        },
        [McpServerName.make("query-key-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1?key=plaintext_key_123",
            headers: [],
          },
        },
        [McpServerName.make("query-bare-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1?sk_live_bare_token",
            headers: [],
          },
        },
        [McpServerName.make("hash-bare-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1#sk_live_bare_token",
            headers: [],
          },
        },
        [McpServerName.make("vendor-header-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1",
            headers: [{ name: "X-Goog-Api-Key", value: "AIzaSyLiteral", sensitive: false }],
          },
        },
        [McpServerName.make("private-token-header-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1",
            headers: [{ name: "Private-Token", value: "glpat-literal", sensitive: false }],
          },
        },
        [McpServerName.make("disabled-stdio")]: {
          enabled: false,
          transport: {
            type: "stdio",
            command: "/home/alice/.local/bin/disabled-mcp",
            args: [],
            env: [],
          },
        },
        [McpServerName.make("remote-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1?key=${MCP_QUERY_KEY}",
            headers: [
              { name: "X-Goog-Api-Key", value: "${GOOG_API_KEY}", sensitive: false },
              { name: "Authorization", value: "Bearer ${MCP_TOKEN}", sensitive: false },
            ],
            oauth: {
              clientId: "public-client",
              issuer: "https://auth.example.com",
              tokenEndpoint: "https://auth.example.com/token",
              clientSecret: { value: "${OAUTH_CLIENT_SECRET}", sensitive: false },
            },
          },
        },
        [McpServerName.make("public-mapped-ipv6")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "http://[::ffff:7f0:1]:8787/mcp",
            headers: [],
          },
        },
        [McpServerName.make("userinfo-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://user:secret@mcp.example.com/v1",
            headers: [],
          },
        },
        [McpServerName.make("plaintext-auth-header")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/auth",
            headers: [{ name: "Authorization", value: "Bearer sk-live-12345", sensitive: false }],
          },
        },
        [McpServerName.make("plaintext-oauth-secret")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/oauth",
            headers: [],
            oauth: {
              clientId: "cid",
              clientSecret: { value: "cs_live_plaintext", sensitive: false },
            },
          },
        },
        [McpServerName.make("loopback-oauth-issuer")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/oauth",
            headers: [],
            oauth: {
              clientId: "cid",
              issuer: "http://127.0.0.1:9999",
              tokenEndpoint: "https://admin:pass@localhost:9999/token",
            },
          },
        },
        [McpServerName.make("loopback-v4")]: {
          enabled: true,
          transport: { type: "http", url: "http://127.0.0.1:8787/mcp", headers: [] },
        },
        [McpServerName.make("loopback-zero-net")]: {
          enabled: true,
          transport: { type: "http", url: "http://0.0.0.1:8787/mcp", headers: [] },
        },
        [McpServerName.make("loopback-link-local-v4")]: {
          enabled: true,
          transport: { type: "http", url: "http://169.254.169.254/mcp", headers: [] },
        },
        [McpServerName.make("loopback-link-local-v6")]: {
          enabled: true,
          transport: { type: "http", url: "http://[fe80::1]:8787/mcp", headers: [] },
        },
        [McpServerName.make("loopback-dot")]: {
          enabled: true,
          transport: { type: "http", url: "http://localhost.:8787/mcp", headers: [] },
        },
        [McpServerName.make("loopback-sub-dot")]: {
          enabled: true,
          transport: { type: "http", url: "http://api.localhost.:8787/mcp", headers: [] },
        },
        [McpServerName.make("loopback-v6")]: {
          enabled: true,
          transport: { type: "http", url: "http://[::1]:8787/mcp", headers: [] },
        },
        [McpServerName.make("loopback-mapped")]: {
          enabled: true,
          transport: { type: "http", url: "http://[::ffff:127.0.0.1]:8787/mcp", headers: [] },
        },
        [McpServerName.make("loopback-mapped-zero")]: {
          enabled: true,
          transport: { type: "http", url: "http://[::ffff:0.0.0.0]:8787/mcp", headers: [] },
        },
        [McpServerName.make("loopback-compat-v6")]: {
          enabled: true,
          transport: { type: "http", url: "http://[::127.0.0.1]:8787/mcp", headers: [] },
        },
        [McpServerName.make("secret-http")]: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/auth",
            headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      },
      eagerMcpServers: ["local-search", "remote-http"],
    },
    "/home/alice",
  );

  expect(entries).toEqual([
    {
      name: McpServerName.make("docker-env-ref-stdio"),
      transport: {
        type: "stdio",
        command: "docker",
        args: [
          "run",
          "-i",
          "--rm",
          "-e",
          "PGPASSWORD",
          "-e",
          "API_TOKEN=${API_TOKEN}",
          "-u",
          "alice",
          "-u",
          "https://mcp.example.com/v1",
          "mcp/example",
        ],
        env: [],
      },
    },
    {
      name: McpServerName.make("local-search"),
      transport: {
        type: "stdio",
        command: "~/.local/bin/search-mcp",
        args: ["serve", "--config", "~/.config/search.json", "--api-key", "${SEARCH_KEY}"],
        env: [
          { name: "SEARCH_DIR", value: "${SEARCH_DIR}", sensitive: false },
          { name: "API_TOKEN", value: "${SEARCH_API_TOKEN}", sensitive: false },
        ],
      },
      eager: true,
    },
    {
      name: McpServerName.make("public-mapped-ipv6"),
      transport: {
        type: "http",
        url: "http://[::ffff:7f0:1]:8787/mcp",
        headers: [],
      },
    },
    {
      name: McpServerName.make("python-module-with-c-arg"),
      transport: {
        type: "stdio",
        command: "python3",
        args: ["-m", "example_mcp", "-c", "~/My Config/mcp.json"],
        env: [],
      },
    },
    {
      name: McpServerName.make("remote-http"),
      transport: {
        type: "http",
        url: "https://mcp.example.com/v1?key=${MCP_QUERY_KEY}",
        headers: [
          { name: "X-Goog-Api-Key", value: "${GOOG_API_KEY}", sensitive: false },
          { name: "Authorization", value: "Bearer ${MCP_TOKEN}", sensitive: false },
        ],
        oauth: {
          clientId: "public-client",
          issuer: "https://auth.example.com",
          tokenEndpoint: "https://auth.example.com/token",
          clientSecret: { value: "${OAUTH_CLIENT_SECRET}", sensitive: false },
        },
      },
    },
  ]);

  expect(normalizeHomePrefix("C:\\Users\\alice\\.local\\bin\\tool.exe", "C:\\Users\\alice")).toBe(
    "~/.local/bin/tool.exe",
  );
  expect(normalizeHomePrefix("C:/Users/Alice/.local/bin/tool.exe", "C:\\Users\\Alice")).toBe(
    "~/.local/bin/tool.exe",
  );
  expect(normalizeHomePrefix("c:\\users\\alice\\.local\\bin\\tool.exe", "C:\\Users\\Alice")).toBe(
    "~/.local/bin/tool.exe",
  );
  expect(normalizeHomePrefix("C:\\Windows\\System32\\cmd.exe", "C:\\")).toBe(
    "C:\\Windows\\System32\\cmd.exe",
  );
  expect(normalizeHomePrefix("/opt/tool", "/")).toBe("/opt/tool");
});

it.effect(
  "expands ~/ paths safely on receiver and rejects relative commands, traversal, and loopback URLs",
  () =>
    Effect.gen(function* () {
      const pathService = yield* Path.Path;
      expect(expandSyncHomePath("~/.local/bin/tool", "/Users/bob", pathService)).toBe(
        pathService.join("/Users/bob", ".local", "bin", "tool"),
      );
      expect(expandSyncHomePath("~/.local/../../etc/passwd", "/Users/bob", pathService)).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          { type: "stdio", command: "~/.local/../bin/tool", args: [], env: [] },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          { type: "stdio", command: "./repo-script.sh", args: [], env: [] },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          { type: "stdio", command: "../bin/tool", args: [], env: [] },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          { type: "stdio", command: "~other/bin/tool", args: [], env: [] },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          { type: "http", url: "http://sub.localhost.:9000/mcp", headers: [] },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "http",
            url: "https://mcp.example.com/v1",
            headers: [],
            oauth: { clientId: "cid", issuer: "http://127.0.0.1:9999" },
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          { type: "stdio", command: "~/.local/bin/tool", args: ["--api-key", "sk-live"], env: [] },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          { type: "http", url: "https://mcp.example.com/v1?access_token=abc", headers: [] },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/tool",
            args: ["https://api.example.com/mcp?access_token=abc"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/tool",
            args: ["https://TOKEN@example.com/repo"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/tool",
            args: ["-HAuthorization: Bearer SECRET"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/tool",
            args: ["-HCookie: sid=plaintext"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/tool",
            args: ["https://example.com/a,b?token=plaintext"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/tool",
            args: [],
            env: [{ name: "PGPASSWORD", value: "hunter2", sensitive: false }],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "docker",
            args: ["run", "-i", "-e", "PGPASSWORD=hunter2", "mcp/postgres"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/tool",
            args: ["--pgpassword=hunter2"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "http",
            url: "https://mcp.example.com/v1?sk_live_bare_token",
            headers: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "sh",
            args: ["-c", "my-mcp --api-key sk-live"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/wrapper-mcp",
            args: ["--exec", "my-mcp --api-key sk-live"],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
      expect(
        sanitizeIncomingMcpTransport(
          {
            type: "stdio",
            command: "~/.local/bin/json-mcp",
            args: ["--config", '{"apiKey":"sk-live"}'],
            env: [],
          },
          "/Users/bob",
          pathService,
        ),
      ).toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "receiver expands ~/ against receiver home, falls back to ~/.local/bin, ignores HTTP eager, skips no-op writes, and honors managed locks",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const receiverHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peer-mcp-home-" });
        const localBinDir = path.join(receiverHome, ".local", "bin");
        yield* fs.makeDirectory(localBinDir, { recursive: true });
        const homeTool = path.join(localBinDir, "search-mcp");
        const bareTool = path.join(localBinDir, "bare-mcp");
        yield* fs.writeFileString(homeTool, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(homeTool, 0o755);
        yield* fs.writeFileString(bareTool, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(bareTool, 0o755);

        const baseSettingsLayer = ServerSettings.layerTest({});
        const settingsCtx = yield* Layer.build(baseSettingsLayer);
        const realSettings = Context.get(settingsCtx, ServerSettings.ServerSettingsService);
        let provisionBatchCalls = 0;
        const countedSettings = ServerSettings.ServerSettingsService.of({
          ...realSettings,
          provisionMcpServers: (entries) => {
            provisionBatchCalls += 1;
            return realSettings.provisionMcpServers!(entries);
          },
        });

        const receiverCtx = yield* PeerMcpSync.layerReceiver.pipe(
          Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, countedSettings)),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, receiverHome)),
          Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: "/nonexistent" })),
          Layer.build,
        );
        const receiver = Context.get(receiverCtx, PeerMcpSync.PeerMcpSyncReceiver);

        const homeName = McpServerName.make("home-search");
        const bareName = McpServerName.make("bare-search");
        const httpName = McpServerName.make("remote-http");
        const missingName = McpServerName.make("missing-search");
        const payload = {
          servers: [
            {
              name: homeName,
              eager: true,
              transport: {
                type: "stdio" as const,
                command: "~/.local/bin/search-mcp",
                args: ["serve", "--data", "~/.cache/search"],
                env: [],
              },
            },
            {
              name: bareName,
              transport: {
                type: "stdio" as const,
                command: "bare-mcp",
                args: ["serve"],
                env: [],
              },
            },
            {
              name: httpName,
              eager: true,
              transport: {
                type: "http" as const,
                url: "https://mcp.example.com/v1",
                headers: [],
              },
            },
            {
              name: missingName,
              transport: {
                type: "stdio" as const,
                command: "~/.local/bin/does-not-exist",
                args: [],
                env: [],
              },
            },
          ],
        };

        const res = yield* receiver.apply(fakePeerCaller(), payload);
        expect(res.applied).toEqual([homeName, bareName, httpName]);
        expect(res.skipped).toEqual([missingName]);
        expect(provisionBatchCalls).toBe(1);

        const stored = yield* realSettings.getSettings;
        expect(stored.mcpServers[homeName]).toEqual({
          enabled: true,
          transport: {
            type: "stdio",
            command: homeTool,
            args: ["serve", "--data", path.join(receiverHome, ".cache", "search")],
            env: [],
          },
        });
        expect(stored.mcpServers[bareName]).toEqual({
          enabled: true,
          transport: {
            type: "stdio",
            command: bareTool,
            args: ["serve"],
            env: [],
          },
        });
        expect(stored.eagerMcpServers).toEqual([homeName]);

        const noopRes = yield* receiver.apply(fakePeerCaller(), {
          servers: payload.servers.slice(0, 3),
        });
        expect(noopRes).toEqual({ applied: [], skipped: [homeName, bareName, httpName] });
        expect(provisionBatchCalls).toBe(1);

        const lockedPolicy: ManagedPolicySummary = {
          organization: "Example Corp",
          lockedSettings: ["mcpServers"],
        };
        const lockedCtx = yield* PeerMcpSync.layerReceiver.pipe(
          Layer.provideMerge(ServerSettings.layerTest({}, lockedPolicy)),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, receiverHome)),
          Layer.build,
        );
        const lockedReceiver = Context.get(lockedCtx, PeerMcpSync.PeerMcpSyncReceiver);
        const lockedSettings = Context.get(lockedCtx, ServerSettings.ServerSettingsService);
        const lockedRes = yield* lockedReceiver.apply(fakePeerCaller(), {
          servers: [
            {
              name: homeName,
              transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
            },
          ],
        });
        expect(lockedRes).toEqual({ applied: [], skipped: [homeName] });
        expect((yield* lockedSettings.getSettings).mcpServers[homeName]).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "syncs portable MCP servers to a full-access peer, skips missing binaries until installed, and respects deletions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const hostHome = yield* HostProcess.HomeDirectory;
        const binDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-peer-mcp-sync-" });
        const presentBin = path.join(binDir, "present-mcp");
        const laterBin = path.join(binDir, "later-mcp");
        yield* fs.writeFileString(presentBin, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(presentBin, 0o755);

        const peer = yield* serveSpoke();
        const existingName = McpServerName.make("existing-server");
        const presentName = McpServerName.make("present-server");
        const laterName = McpServerName.make("later-server");
        const remoteName = McpServerName.make("remote-http");
        const secretName = McpServerName.make("secret-server");

        yield* peer.settings.updateSettings({
          mcpServers: {
            [existingName]: {
              enabled: false,
              transport: { type: "http", url: "https://local.example.com/mcp", headers: [] },
            },
          },
        });

        const hubSettingsLayer = ServerSettings.layerTest({
          mcpServers: {
            [existingName]: {
              enabled: true,
              transport: { type: "http", url: "https://hub.example.com/mcp", headers: [] },
            },
            [presentName]: {
              enabled: true,
              transport: {
                type: "stdio",
                command: presentBin,
                args: ["serve", "--cache", path.join(hostHome, ".cache", "mcp")],
                env: [{ name: "CACHE_TOKEN", value: "${CACHE_TOKEN}", sensitive: false }],
              },
            },
            [laterName]: {
              enabled: true,
              transport: {
                type: "stdio",
                command: laterBin,
                args: ["serve"],
                env: [],
              },
            },
            [remoteName]: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://mcp.example.com/v1",
                headers: [],
              },
            },
            [secretName]: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://secret.example.com/v1",
                headers: [{ name: "Authorization", value: "Bearer top-secret", sensitive: true }],
              },
            },
          },
          eagerMcpServers: [presentName],
        });

        const linking = yield* Layer.build(
          layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
        );
        const links = Context.get(linking, PeerLinks.PeerLinks);
        const syncCtx = yield* PeerMcpSync.layer.pipe(
          Layer.provide(Layer.succeedContext(linking)),
          Layer.provide(FetchHttpClient.layer),
          Layer.build,
        );
        const sync = Context.get(syncCtx, PeerMcpSync.PeerMcpSync);

        yield* linkTo(links, peer, "full-access");
        yield* sync.syncNow;

        const firstSettings = yield* peer.settings.getSettings;
        expect(firstSettings.mcpServers[existingName]).toEqual({
          enabled: false,
          transport: { type: "http", url: "https://local.example.com/mcp", headers: [] },
        });
        expect(firstSettings.mcpServers[presentName]).toEqual({
          enabled: true,
          transport: {
            type: "stdio",
            command: presentBin,
            args: ["serve", "--cache", path.join(hostHome, ".cache", "mcp")],
            env: [{ name: "CACHE_TOKEN", value: "${CACHE_TOKEN}", sensitive: false }],
          },
        });
        expect(firstSettings.eagerMcpServers).toContain(presentName);
        expect(firstSettings.mcpServers[remoteName]).toEqual({
          enabled: true,
          transport: {
            type: "http",
            url: "https://mcp.example.com/v1",
            headers: [],
          },
        });
        expect(firstSettings.mcpServers[laterName]).toBeUndefined();
        expect(firstSettings.autoProvisionedMcpServerNames).not.toContain(laterName);
        expect(firstSettings.mcpServers[secretName]).toBeUndefined();

        yield* fs.writeFileString(laterBin, "#!/bin/sh\nexit 0\n");
        yield* fs.chmod(laterBin, 0o755);
        yield* sync.syncNow;
        expect((yield* peer.settings.getSettings).mcpServers[laterName]).toEqual({
          enabled: true,
          transport: {
            type: "stdio",
            command: laterBin,
            args: ["serve"],
            env: [],
          },
        });

        yield* peer.settings.updateSettings({ mcpServers: { [remoteName]: null } });
        yield* sync.syncNow;
        expect((yield* peer.settings.getSettings).mcpServers[remoteName]).toBeUndefined();

        const resolved = yield* links.resolve(spoke.environmentId);
        const browserStatus = yield* HttpClient.execute(
          HttpClientRequest.post(`${peer.url}/api/peer-link/mcp-sync`).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${resolved.token}`,
              origin: "https://evil.example",
            }),
            HttpClientRequest.setBody(
              HttpBody.text(JSON.stringify({ servers: [] }), "application/json"),
            ),
          ),
        ).pipe(
          Effect.map((response) => response.status),
          Effect.provide(FetchHttpClient.layer),
        );
        expect(browserStatus).toBe(403);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("sends outbound peer MCP sync requests with redirect: manual", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* serveSpoke();
      const remoteName = McpServerName.make("remote-http");
      const hubSettingsLayer = ServerSettings.layerTest({
        mcpServers: {
          [remoteName]: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
          },
        },
      });
      const linking = yield* Layer.build(
        layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
      );
      const links = Context.get(linking, PeerLinks.PeerLinks);
      const observedRedirects: Array<string | undefined> = [];
      const inspectingClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
          if (request.url.includes("/api/peer-link/mcp-sync")) {
            observedRedirects.push(Option.isSome(init) ? init.value.redirect : undefined);
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ applied: [], skipped: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );

      yield* linkTo(links, peer, "full-access");
      const syncCtx = yield* PeerMcpSync.makeLayer({
        pendingRetryInterval: "1 hour",
        periodicSyncInterval: "6 hours",
      }).pipe(
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, inspectingClient)),
        Layer.build,
      );
      const sync = Context.get(syncCtx, PeerMcpSync.PeerMcpSync);

      yield* sync.syncNow;
      expect(observedRedirects.length).toBeGreaterThan(0);
      expect(observedRedirects.every((mode) => mode === "manual")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("automatically pushes newly added MCP servers on debounced settings changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* serveSpoke();
      const addedName = McpServerName.make("added-live");
      const hubSettingsLayer = ServerSettings.layerTest({});
      const linking = yield* Layer.build(
        layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
      );
      const links = Context.get(linking, PeerLinks.PeerLinks);
      const hubSettings = Context.get(linking, ServerSettings.ServerSettingsService);

      const syncedDeferred = yield* Deferred.make<void>();
      const observedHttpLayer = Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, (client) =>
          client.pipe(
            HttpClient.tap((response) =>
              response.request.url.includes("/api/peer-link/mcp-sync") && response.status === 200
                ? Deferred.succeed(syncedDeferred, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer));

      yield* linkTo(links, peer, "full-access");
      yield* PeerMcpSync.makeLayer({
        pendingRetryInterval: "1 hour",
        periodicSyncInterval: "6 hours",
      }).pipe(
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(observedHttpLayer),
        Layer.build,
      );

      yield* hubSettings.updateSettings({
        mcpServers: {
          [addedName]: {
            enabled: true,
            transport: { type: "http", url: "https://live.example.com/mcp", headers: [] },
          },
        },
      });
      yield* TestClock.adjust("2 seconds");
      yield* Deferred.await(syncedDeferred);

      expect((yield* peer.settings.getSettings).mcpServers[addedName]).toEqual({
        enabled: true,
        transport: { type: "http", url: "https://live.example.com/mcp", headers: [] },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not sync MCP servers over non-full-access links", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const autoDescriptor = descriptorOf("environment-auto-spoke", "Auto Spoke", {
        linkMcpSync: true,
      });
      const autoPeer = yield* serveSpoke(autoDescriptor);
      const remoteName = McpServerName.make("remote-http");

      const hubSettingsLayer = ServerSettings.layerTest({
        mcpServers: {
          [remoteName]: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
          },
        },
      });
      const linking = yield* Layer.build(
        layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
      );
      const links = Context.get(linking, PeerLinks.PeerLinks);
      const syncCtx = yield* PeerMcpSync.layer.pipe(
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(FetchHttpClient.layer),
        Layer.build,
      );
      const sync = Context.get(syncCtx, PeerMcpSync.PeerMcpSync);

      yield* linkTo(links, autoPeer, "auto");
      yield* sync.syncNow;

      expect((yield* autoPeer.settings.getSettings).mcpServers[remoteName]).toBeUndefined();

      const resolvedAuto = yield* links.resolve(autoDescriptor.environmentId);
      const directStatus = yield* HttpClient.execute(
        HttpClientRequest.post(`${autoPeer.url}/api/peer-link/mcp-sync`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${resolvedAuto.token}` }),
          HttpClientRequest.setBody(
            HttpBody.text(JSON.stringify({ servers: [] }), "application/json"),
          ),
        ),
      ).pipe(
        Effect.map((response) => response.status),
        Effect.provide(FetchHttpClient.layer),
      );
      expect(directStatus).toBe(403);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("skips older peers that do not advertise linkMcpSync", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const legacyPeer = yield* serveSpoke(oldSpoke);
      const remoteName = McpServerName.make("remote-http");

      const hubSettingsLayer = ServerSettings.layerTest({
        mcpServers: {
          [remoteName]: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
          },
        },
      });
      const linking = yield* Layer.build(
        layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
      );
      const links = Context.get(linking, PeerLinks.PeerLinks);
      const syncCtx = yield* PeerMcpSync.layer.pipe(
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(FetchHttpClient.layer),
        Layer.build,
      );
      const sync = Context.get(syncCtx, PeerMcpSync.PeerMcpSync);

      yield* linkTo(links, legacyPeer, "full-access");
      yield* sync.syncNow;

      expect((yield* legacyPeer.settings.getSettings).mcpServers[remoteName]).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("records renewed peer-link expiry from t3-link-expires-at header during MCP sync", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* serveSpoke();
      const remoteName = McpServerName.make("remote-http");
      const hubSettingsLayer = ServerSettings.layerTest({
        mcpServers: {
          [remoteName]: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
          },
        },
      });
      const linking = yield* Layer.build(
        layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
      );
      const links = Context.get(linking, PeerLinks.PeerLinks);
      const syncCtx = yield* PeerMcpSync.makeLayer({
        pendingRetryInterval: "1 hour",
        periodicSyncInterval: "6 hours",
      }).pipe(
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(FetchHttpClient.layer),
        Layer.build,
      );
      const sync = Context.get(syncCtx, PeerMcpSync.PeerMcpSync);

      yield* linkTo(links, peer, "full-access");
      const initialExpiry = Option.getOrThrow(yield* links.get(spoke.environmentId)).expiresAt;

      const resolved = yield* links.resolve(spoke.environmentId);
      const directHeader = yield* HttpClient.execute(
        HttpClientRequest.post(`${peer.url}/api/peer-link/mcp-sync`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${resolved.token}` }),
          HttpClientRequest.setBody(
            HttpBody.text(JSON.stringify({ servers: [] }), "application/json"),
          ),
        ),
      ).pipe(
        Effect.map((response) => response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
        Effect.provide(FetchHttpClient.layer),
      );
      expect(directHeader).toBeDefined();

      yield* TestClock.adjust("2 days");
      yield* sync.syncNow;

      const updatedExpiry = Option.getOrThrow(yield* links.get(spoke.environmentId)).expiresAt;
      expect(DateTime.isGreaterThan(updatedExpiry, initialExpiry)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("retries unreachable peers automatically on the pending retry schedule", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* serveSpoke();
      const remoteName = McpServerName.make("remote-http");
      const hubSettingsLayer = ServerSettings.layerTest({
        mcpServers: {
          [remoteName]: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
          },
        },
      });
      const linking = yield* Layer.build(
        layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
      );
      const realLinks = Context.get(linking, PeerLinks.PeerLinks);
      const offline = yield* Ref.make(true);
      const wrappedLinks = PeerLinks.PeerLinks.of({
        ...realLinks,
        resolve: (environmentId) =>
          Ref.get(offline).pipe(
            Effect.flatMap((isOffline) =>
              isOffline
                ? Effect.fail(
                    new PeerLinkError({
                      reason: "unreachable",
                      message: "Peer is asleep.",
                    }),
                  )
                : realLinks.resolve(environmentId),
            ),
          ),
      });

      const syncedDeferred = yield* Deferred.make<void>();
      const observedHttpLayer = Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, (client) =>
          client.pipe(
            HttpClient.tap((response) =>
              response.request.url.includes("/api/peer-link/mcp-sync") && response.status === 200
                ? Deferred.succeed(syncedDeferred, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer));

      yield* linkTo(realLinks, peer, "full-access");

      const syncCtx = yield* PeerMcpSync.makeLayer({
        pendingRetryInterval: "10 seconds",
        periodicSyncInterval: "6 hours",
      }).pipe(
        Layer.provide(Layer.succeed(PeerLinks.PeerLinks, wrappedLinks)),
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(observedHttpLayer),
        Layer.build,
      );
      const sync = Context.get(syncCtx, PeerMcpSync.PeerMcpSync);

      yield* sync.syncNow;
      expect((yield* peer.settings.getSettings).mcpServers[remoteName]).toBeUndefined();

      yield* Ref.set(offline, false);
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(syncedDeferred);

      expect((yield* peer.settings.getSettings).mcpServers[remoteName]).toEqual({
        enabled: true,
        transport: { type: "http", url: "https://mcp.example.com/v1", headers: [] },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
