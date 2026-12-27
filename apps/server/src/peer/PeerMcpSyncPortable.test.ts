import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  collectSyncableMcpServers,
  expandSyncHomePath,
  normalizeHomePrefix,
  sanitizeIncomingMcpTransport,
} from "./PeerMcpSyncPortable.ts";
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
