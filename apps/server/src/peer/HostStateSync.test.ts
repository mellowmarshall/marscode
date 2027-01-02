// oxlint-disable effecttsgo/node-builtin-import -- Real filesystem + real HTTP PeerLink end-to-end tests for unified HostStateSync.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  PeerLinkHostStateSyncRequest,
  PeerLinkHostStateSyncResponse,
} from "@t3tools/contracts/hostState";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as FileSystem from "effect/FileSystem";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Toolkit from "effect/ai/Toolkit";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type { McpClientSession } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import { readDevtoolsHostConfig, writeDevtoolsHostConfig } from "../devtools/DevtoolsConfig.ts";
import * as DevtoolsHttp from "../devtools/DevtoolsHttp.ts";
import * as JobRegistry from "../devtools/jobs/JobRegistry.ts";
import * as TrustedProviderRegistry from "../devtools/TrustedProviderRegistry.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as HostStateSync from "./HostStateSync.ts";
import * as HostStateSyncReceiver from "./HostStateSyncReceiver.ts";
import { collectSyncableProviders } from "./HostStateProviders.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const hub = descriptorOf("environment-hub", "Hub", { linkHostStateSync: true });
const spoke = descriptorOf("environment-spoke", "Spoke", { linkHostStateSync: true });
const oldSpoke = descriptorOf("environment-old-spoke", "Old Spoke");
const NoTools = Toolkit.make();

const DEC_19_MS = Date.UTC(2026, 11, 19, 12, 0, 0);
const DEC_20_MS = Date.UTC(2026, 11, 20, 12, 0, 0);
const decodeHostStateSyncRequest = Schema.decodeEffect(PeerLinkHostStateSyncRequest);
const decodeHostStateSyncResponse = Schema.decodeEffect(PeerLinkHostStateSyncResponse);

const fakePeerCaller = (access: McpClientSession["access"] = "full-access"): McpClientSession => ({
  sessionId: AuthSessionId.make("session-host-state-1"),
  label: "Hub",
  access,
  peerLink: true,
});

const serveSpokeWithEnv = (
  descriptor: ExecutionEnvironmentDescriptor,
  homeDir: string,
  hostConfigPath: string,
  withBodyLimit = false,
) =>
  Effect.gen(function* () {
    const httpServerCtx = yield* Layer.build(NodeHttpServer.layerTest);
    return yield* servePeer(
      descriptor,
      McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
      withBodyLimit ? ServerHttp.layerApiBodyLimit : Layer.empty,
      {
        hostConfigPath,
        prefix: NodePath.join(homeDir, ".local"),
        reconcileSourcePlugins: false,
      },
    ).pipe(
      Effect.provideService(HostProcess.HomeDirectory, homeDir),
      Effect.provide(Layer.succeedContext(httpServerCtx)),
    );
  });

it("collectSyncableProviders keeps only enabled portable non-secret provider definitions", () => {
  const entries = collectSyncableProviders({
    providerInstances: {
      [ProviderInstanceId.make("acpRegistry_glm_agent")]: {
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        displayName: "GLM Agent",
        environment: [{ name: "Z_AI_API_KEY", value: "secret-value", sensitive: true }],
        config: {
          source: "registry",
          agentId: "glm-acp-agent",
          authMethodId: "api-key",
          commandPath: "/host/only/path",
        },
      },
      [ProviderInstanceId.make("acpRegistry_local_only")]: {
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        config: { source: "local", commandPath: "/usr/local/bin/custom" },
      },
      [ProviderInstanceId.make("devReplay")]: {
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        config: { source: "registry", agentId: "dev-replay" },
      },
      [ProviderInstanceId.make("antigravity")]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        displayName: "Antigravity",
        config: { binaryPath: "/home/user/.local/bin/agy" },
      },
      [ProviderInstanceId.make("muse")]: {
        driver: ProviderDriverKind.make("muse"),
        enabled: false,
      },
      [ProviderInstanceId.make("grok")]: {
        driver: ProviderDriverKind.make("grok"),
        enabled: true,
      },
    },
  });

  expect(entries).toEqual([
    {
      instanceId: ProviderInstanceId.make("acpRegistry_glm_agent"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "GLM Agent",
      config: {
        source: "registry",
        agentId: "glm-acp-agent",
        authMethodId: "api-key",
      },
    },
    {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
    },
  ]);
});

it.effect("receiver refuses non-full-access links and managed-policy denials", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-state-policy-" });

      const sampleSnapshot = {
        schemaVersion: 1 as const,
        capturedAtMs: DEC_20_MS,
        environmentId: hub.environmentId,
        label: hub.label,
        platform: hub.platform,
        serverVersion: hub.serverVersion,
        providers: { updatedAtMs: DEC_20_MS, entries: [] },
        mcpServers: { updatedAtMs: DEC_20_MS, entries: [] },
        agentConfig: { files: [{ path: "AGENTS.md", content: "rules\n", mtimeMs: DEC_19_MS }] },
        plugins: {
          updatedAtMs: DEC_20_MS,
          settings: {
            cerno: { enabled: true, trackLiveWatchers: true, keepSessionsWhileWatching: true },
            playbook: { enabled: true },
            shipQueue: { enabled: true },
            hostGuards: { enabled: true },
            mrp: { enabled: true, pollIntervalMs: 1000 },
          },
          installed: [],
          sourcePlugins: [],
        },
        hostConfig: {
          updatedAtMs: 0,
          config: readDevtoolsHostConfig(NodePath.join(home, "absent-host-config.json")),
        },
        blockers: [],
      };

      const runWithPolicy = (policy: ManagedPolicySummary | undefined, caller: McpClientSession) =>
        HostStateSyncReceiver.HostStateSyncReceiver.pipe(
          Effect.flatMap((receiver) => receiver.apply(caller, { snapshot: sampleSnapshot })),
          Effect.provide(
            HostStateSyncReceiver.makeReceiverLayer({
              hostConfigPath: NodePath.join(home, "host-config.json"),
              prefix: NodePath.join(home, ".local"),
              reconcileSourcePlugins: false,
            }).pipe(
              Layer.provide(ServerSettings.layerTest({}, policy)),
              Layer.provide(
                Layer.succeed(ServerEnvironment.ServerEnvironment, {
                  getEnvironmentId: Effect.succeed(spoke.environmentId),
                  getDescriptor: Effect.succeed(spoke),
                }),
              ),
              Layer.provide(ServerConfig.layerTest(home, { prefix: "t3-hs-policy-" })),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(Layer.succeed(HostProcess.Environment, {})),
              Layer.provide(NodeServices.layer),
            ),
          ),
          Effect.flip,
        );

      const nonFull = yield* runWithPolicy(undefined, fakePeerCaller("auto"));
      expect(nonFull._tag).toBe("PeerHostStateSyncRefused");
      if (nonFull._tag === "PeerHostStateSyncRefused") {
        expect(nonFull.reason).toBe("not_a_full_access_link");
      }

      const nonPeer = yield* runWithPolicy(undefined, {
        ...fakePeerCaller("full-access"),
        peerLink: false,
      });
      expect(nonPeer._tag).toBe("PeerHostStateSyncRefused");

      const disabledLinks = yield* runWithPolicy(
        { organization: "Test Org", lockedSettings: [], limits: { linkedEnvironments: false } },
        fakePeerCaller("full-access"),
      );
      expect(disabledLinks._tag).toBe("PeerHostStateSyncRefused");
      if (disabledLinks._tag === "PeerHostStateSyncRefused") {
        expect(disabledLinks.reason).toBe("disabled");
      }

      const limitedMode = yield* runWithPolicy(
        {
          organization: "Test Org",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
        fakePeerCaller("full-access"),
      );
      expect(limitedMode._tag).toBe("PeerHostStateSyncRefused");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "converges providers, MCP servers, agent config, plugins, and host-config.json in ONE request with newest-write and collects peer summary",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-state-e2e-" });
        const hubHome = path.join(root, "hub-home");
        const spokeHome = path.join(root, "spoke-home");
        const hubHostCfgPath = path.join(hubHome, ".local", "lib", "marscode", "host-config.json");
        const spokeHostCfgPath = path.join(
          spokeHome,
          ".local",
          "lib",
          "marscode",
          "host-config.json",
        );

        yield* fs.makeDirectory(path.join(hubHome, ".gemini", "config", "skills", "custom-skill"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(spokeHome, ".local", "bin"), { recursive: true });

        // Hub agent rules + skill
        yield* fs.writeFileString(
          path.join(hubHome, "AGENTS.md"),
          "# Unified Rules\nRead `~/COMPANION.md`.\n",
        );
        yield* fs.writeFileString(path.join(hubHome, "COMPANION.md"), "# Companion\n");
        yield* fs.symlink(
          path.join(hubHome, "AGENTS.md"),
          path.join(hubHome, ".gemini", "config", "AGENTS.md"),
        );
        yield* fs.writeFileString(
          path.join(hubHome, ".gemini", "config", "skills", "custom-skill", "SKILL.md"),
          "# Custom Skill\n",
        );

        // Hub host-config.json
        const writtenCfg = writeDevtoolsHostConfig(
          {
            challenge_timeout_s: 420,
            guards: { request_timeout_s: 180, grant_ttl_s: 90 },
            jobs: { default_stall_minutes: 25 },
          },
          hubHostCfgPath,
        );
        expect(writtenCfg.ok).toBe(true);
        const cfgSec = Math.floor(DEC_20_MS / 1000);
        NodeFS.utimesSync(hubHostCfgPath, cfgSec, cfgSec);

        // Serve spoke with body limit middleware to prove full snapshot fits under 1 MiB.
        const peer = yield* serveSpokeWithEnv(spoke, spokeHome, spokeHostCfgPath, true);

        // Spoke keeps a host-local controllerPeerId and mrp.runRoots that must NOT be clobbered.
        yield* peer.settings.updateSettings({
          plugins: {
            shipQueue: { enabled: true, controllerPeerId: hub.environmentId },
            mrp: { enabled: true, runRoots: ["/data/local-runs"], pollIntervalMs: 1000 },
          },
        });

        const hubSettingsLayer = ServerSettings.layerTest({
          antigravityAccountPoolingEnabled: true,
          autoUpdateProviders: true,
          providerInstances: {
            [ProviderInstanceId.make("acpRegistry_glm_agent")]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              displayName: "GLM Agent",
              config: { source: "registry", agentId: "glm-acp-agent" },
            },
          },
          mcpServers: {
            [McpServerName.make("remote-docs")]: {
              enabled: true,
              transport: {
                type: "http",
                url: "https://docs.example.com/mcp",
                headers: [],
              },
            },
          },
          plugins: {
            cerno: { enabled: true, trackLiveWatchers: false, keepSessionsWhileWatching: true },
            playbook: { enabled: true },
            shipQueue: { enabled: true },
            hostGuards: { enabled: true },
            mrp: { enabled: true, runRoots: [], pollIntervalMs: 2500 },
          },
        });

        const base = yield* Layer.build(
          layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
        );
        const links = Context.get(base, PeerLinks.PeerLinks);
        yield* linkTo(links, peer, "full-access");

        const syncContext = yield* Layer.build(
          HostStateSync.makeLayer({
            hostConfigPath: hubHostCfgPath,
            prefix: path.join(hubHome, ".local"),
          }).pipe(
            Layer.provide(Layer.succeedContext(base)),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.Environment, {})),
          ),
        );
        const hostStateSync = Context.get(syncContext, HostStateSync.HostStateSync);
        yield* hostStateSync.syncNow;

        // Verify ALL 5 domains converged on spoke in ONE request!
        const spokeSettings = yield* peer.settings.getSettings;
        expect(spokeSettings.antigravityAccountPoolingEnabled).toBe(true);
        expect(spokeSettings.autoUpdateProviders).toBe(true);
        expect(
          spokeSettings.providerInstances[ProviderInstanceId.make("acpRegistry_glm_agent")],
        ).toMatchObject({
          driver: "acpRegistry",
          displayName: "GLM Agent",
          enabled: true,
        });
        expect(spokeSettings.mcpServers[McpServerName.make("remote-docs")]).toMatchObject({
          enabled: true,
          transport: { type: "http", url: "https://docs.example.com/mcp" },
        });
        expect(spokeSettings.plugins.cerno.trackLiveWatchers).toBe(false);
        expect(spokeSettings.plugins.mrp.pollIntervalMs).toBe(2500);
        // Host-local plugin fields preserved!
        expect(spokeSettings.plugins.shipQueue.controllerPeerId).toBe(hub.environmentId);
        expect(spokeSettings.plugins.mrp.runRoots).toEqual(["/data/local-runs"]);

        expect(yield* fs.readFileString(path.join(spokeHome, "AGENTS.md"))).toContain(
          "Unified Rules",
        );
        expect(yield* fs.readFileString(path.join(spokeHome, "COMPANION.md"))).toBe(
          "# Companion\n",
        );
        expect(
          yield* fs.readFileString(
            path.join(spokeHome, ".gemini", "config", "skills", "custom-skill", "SKILL.md"),
          ),
        ).toBe("# Custom Skill\n");

        const spokeHostCfg = readDevtoolsHostConfig(spokeHostCfgPath);
        expect(spokeHostCfg.challenge_timeout_s).toBe(420);
        expect(spokeHostCfg.guards.grant_ttl_s).toBe(90);
        expect(spokeHostCfg.jobs.default_stall_minutes).toBe(25);

        // Verify fleet state report captured peer summary in the same round-trip!
        const fleetReport = yield* hostStateSync.getFleetHostState;
        expect(fleetReport.local.environmentId).toBe(hub.environmentId);
        expect(fleetReport.peers).toHaveLength(1);
        expect(fleetReport.peers[0]?.status).toBe("ok");
        expect(fleetReport.peers[0]?.summary?.environmentId).toBe(spoke.environmentId);
        expect(fleetReport.peers[0]?.summary?.providerCount).toBeGreaterThanOrEqual(1);

        // Toggling antigravityAccountPoolingEnabled off on Hub propagates over real HTTP!
        const hubSettings = Context.get(base, ServerSettings.ServerSettingsService);
        yield* hubSettings.updateSettings({ antigravityAccountPoolingEnabled: false });
        yield* hostStateSync.syncNow;
        expect((yield* peer.settings.getSettings).antigravityAccountPoolingEnabled).toBe(false);

        // Reject browser Origin header on /api/peer-link/host-state-sync
        const httpClient = yield* FetchHttpClient.layer.pipe(
          Layer.build,
          Effect.map((ctx) => Context.get(ctx, HttpClient.HttpClient)),
        );
        const bearers = yield* Ref.get(peer.bearers);
        const browserAttempt = yield* httpClient.execute(
          HttpClientRequest.post(`${peer.url}/api/peer-link/host-state-sync`).pipe(
            HttpClientRequest.setHeader("authorization", bearers[0]!),
            HttpClientRequest.setHeader("origin", "https://evil.example"),
            HttpClientRequest.setBody(HttpBody.jsonUnsafe({ snapshot: fleetReport.local })),
          ),
        );
        expect(browserAttempt.status).toBe(403);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "skips non-full-access links and peers without linkHostStateSync, and uses redirect: manual",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-state-gates-" });
        const hubHome = path.join(root, "hub-home");
        const spokeHome = path.join(root, "spoke-home");
        yield* fs.makeDirectory(hubHome, { recursive: true });
        yield* fs.makeDirectory(spokeHome, { recursive: true });

        const autoPeer = yield* serveSpokeWithEnv(
          spoke,
          spokeHome,
          path.join(spokeHome, "host-config.json"),
        );
        const oldPeer = yield* serveSpokeWithEnv(
          oldSpoke,
          spokeHome,
          path.join(spokeHome, "host-config-old.json"),
        );

        const redirects = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
        const trackingClient = Layer.effect(
          HttpClient.HttpClient,
          Effect.map(HttpClient.HttpClient, (client) =>
            HttpClient.transform(client, (response, request) =>
              Effect.gen(function* () {
                if (request.url.includes("/api/peer-link/host-state-sync")) {
                  const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
                  yield* Ref.update(redirects, (seen) => [
                    ...seen,
                    Option.isSome(init) ? init.value.redirect : undefined,
                  ]);
                }
                return yield* response;
              }),
            ),
          ),
        ).pipe(Layer.provide(FetchHttpClient.layer));

        const base = yield* Layer.build(layerLinkingEnvironment(hub));
        const links = Context.get(base, PeerLinks.PeerLinks);
        yield* linkTo(links, autoPeer, "auto");
        yield* linkTo(links, oldPeer, "full-access");

        const syncContext = yield* Layer.build(
          HostStateSync.makeLayer({
            hostConfigPath: path.join(hubHome, "host-config.json"),
            prefix: path.join(hubHome, ".local"),
          }).pipe(
            Layer.provide(Layer.succeedContext(base)),
            Layer.provide(trackingClient),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.Environment, {})),
          ),
        );
        const hostStateSync = Context.get(syncContext, HostStateSync.HostStateSync);
        yield* hostStateSync.syncNow;

        // Neither non-full-access nor legacy peer received a sync request
        expect(yield* Ref.get(redirects)).toEqual([]);
        const report = yield* hostStateSync.getFleetHostState;
        const oldReport = report.peers.find((p) => p.environmentId === oldSpoke.environmentId);
        expect(oldReport?.status).toBe("unsupported");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "retries pending peers after transient 503 clears and records renewed t3-link-expires-at",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-state-retry-" });
        const hubHome = path.join(root, "hub-home");
        const spokeHome = path.join(root, "spoke-home");
        yield* fs.makeDirectory(hubHome, { recursive: true });
        yield* fs.makeDirectory(spokeHome, { recursive: true });
        yield* fs.writeFileString(path.join(hubHome, "AGENTS.md"), "# Retry rules\n");

        const peer = yield* serveSpokeWithEnv(
          spoke,
          spokeHome,
          path.join(spokeHome, "host-config.json"),
        );

        const shouldFail = yield* Ref.make(true);
        const retried = yield* Deferred.make<void>();
        const renewedExpiry = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");

        const flakyClient = Layer.effect(
          HttpClient.HttpClient,
          Effect.map(HttpClient.HttpClient, (client) =>
            HttpClient.transform(client, (response, request) =>
              Effect.gen(function* () {
                if (request.url.includes("/api/peer-link/host-state-sync")) {
                  if (yield* Ref.get(shouldFail)) {
                    return HttpClientResponse.fromWeb(
                      request,
                      new Response("busy", { status: 503 }),
                    );
                  }
                  const res = yield* response;
                  yield* Deferred.succeed(retried, undefined);
                  const cloned = new Response(yield* res.text, {
                    status: res.status,
                    headers: {
                      "content-type": "application/json",
                      [McpInvocationContext.LINK_EXPIRES_AT_HEADER]:
                        DateTime.formatIso(renewedExpiry),
                    },
                  });
                  return HttpClientResponse.fromWeb(request, cloned);
                }
                return yield* response;
              }),
            ),
          ),
        ).pipe(Layer.provide(FetchHttpClient.layer));

        const base = yield* Layer.build(layerLinkingEnvironment(hub));
        const links = Context.get(base, PeerLinks.PeerLinks);
        yield* linkTo(links, peer, "full-access");

        const syncContext = yield* Layer.build(
          HostStateSync.makeLayer({
            pendingRetryInterval: "5 seconds",
            localScanInterval: "1 hour",
            periodicSyncInterval: "6 hours",
            hostConfigPath: path.join(hubHome, "host-config.json"),
            prefix: path.join(hubHome, ".local"),
          }).pipe(
            Layer.provide(Layer.succeedContext(base)),
            Layer.provide(flakyClient),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.Environment, {})),
          ),
        );
        const hostStateSync = Context.get(syncContext, HostStateSync.HostStateSync);
        yield* hostStateSync.syncNow;
        expect(yield* fs.exists(path.join(spokeHome, "AGENTS.md"))).toBe(false);

        yield* Ref.set(shouldFail, false);
        yield* TestClock.adjust("6 seconds");
        yield* Deferred.await(retried);

        expect(yield* fs.readFileString(path.join(spokeHome, "AGENTS.md"))).toBe("# Retry rules\n");
        const updatedLink = yield* links.get(spoke.environmentId);
        expect(
          Option.isSome(updatedLink) &&
            DateTime.Equivalence(updatedLink.value.expiresAt, renewedExpiry),
        ).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "cold-boot fresh host with defaults never clobbers an older configured peer, and newest-write converges without ping-pong",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-state-coldboot-" });
        const freshHome = path.join(root, "fresh-home");
        const configuredHome = path.join(root, "configured-home");
        const freshCfgPath = path.join(freshHome, ".local", "lib", "marscode", "host-config.json");
        const configuredCfgPath = path.join(
          configuredHome,
          ".local",
          "lib",
          "marscode",
          "host-config.json",
        );
        yield* fs.makeDirectory(freshHome, { recursive: true });
        yield* fs.makeDirectory(configuredHome, { recursive: true });

        // Configured peer already has custom host-config.json from yesterday
        writeDevtoolsHostConfig({ challenge_timeout_s: 360 }, configuredCfgPath);
        const oldSec = Math.floor(DEC_19_MS / 1000);
        NodeFS.utimesSync(configuredCfgPath, oldSec, oldSec);

        const configuredPeer = yield* serveSpokeWithEnv(spoke, configuredHome, configuredCfgPath);

        // Configured peer already disabled cerno trackLiveWatchers
        yield* configuredPeer.settings.updateSettings({
          plugins: {
            cerno: { enabled: true, trackLiveWatchers: false, keepSessionsWhileWatching: true },
          },
        });

        // Fresh host boots with default settings and no host-config.json
        const base = yield* Layer.build(layerLinkingEnvironment(hub));
        const links = Context.get(base, PeerLinks.PeerLinks);
        yield* linkTo(links, configuredPeer, "full-access");

        const syncContext = yield* Layer.build(
          HostStateSync.makeLayer({
            hostConfigPath: freshCfgPath,
            prefix: path.join(freshHome, ".local"),
          }).pipe(
            Layer.provide(Layer.succeedContext(base)),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, freshHome)),
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.Environment, {})),
          ),
        );
        const freshSync = Context.get(syncContext, HostStateSync.HostStateSync);
        yield* freshSync.syncNow;

        // Fresh host (timestamps=0) MUST NOT overwrite configured peer's custom settings or host-config.json!
        expect(readDevtoolsHostConfig(configuredCfgPath).challenge_timeout_s).toBe(360);
        const afterPeerSettings = yield* configuredPeer.settings.getSettings;
        expect(afterPeerSettings.plugins.cerno.trackLiveWatchers).toBe(false);

        // Now fresh host writes a newer host-config.json -> newest-write wins on configured peer!
        writeDevtoolsHostConfig({ challenge_timeout_s: 600 }, freshCfgPath);
        const newSec = Math.floor(DEC_20_MS / 1000);
        NodeFS.utimesSync(freshCfgPath, newSec, newSec);
        yield* freshSync.syncNow;
        expect(readDevtoolsHostConfig(configuredCfgPath).challenge_timeout_s).toBe(600);
        // Mtime preserved on receiver so second sync is a pure no-op (no ping-pong)
        expect(Math.floor(NodeFS.statSync(configuredCfgPath).mtimeMs / 1000)).toBe(newSec);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it("exposes GET /api/devtools/host-state and POST /api/devtools/host-state/sync to owner auth and blocks MCP callers", async () => {
  const reg = JobRegistry.makeJobRegistry({ enableShipBridge: false });
  let subject = "owner-local";
  let syncCalls = 0;
  const scopes: ReadonlyArray<AuthEnvironmentScope> = [
    AuthDiagnosticsReadScope,
    AuthTerminalOperateScope,
    AuthAccessWriteScope,
  ];
  const makeSession = () =>
    Effect.succeed({
      sessionId: "sess-host-state-route",
      subject,
      method: "browser-session-cookie" as const,
      scopes,
      issuedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });

  const sampleSnapshot = {
    schemaVersion: 1 as const,
    capturedAtMs: DEC_20_MS,
    environmentId: hub.environmentId,
    label: hub.label,
    platform: hub.platform,
    serverVersion: hub.serverVersion,
    providers: { updatedAtMs: DEC_20_MS, entries: [] },
    mcpServers: { updatedAtMs: DEC_20_MS, entries: [] },
    agentConfig: { files: [] },
    plugins: {
      updatedAtMs: DEC_20_MS,
      settings: {
        cerno: { enabled: true, trackLiveWatchers: true, keepSessionsWhileWatching: true },
        playbook: { enabled: true },
        shipQueue: { enabled: true },
        hostGuards: { enabled: true },
        mrp: { enabled: true, pollIntervalMs: 1000 },
      },
      installed: [{ id: "cerno" as const, enabled: true, status: "installed" as const }],
      sourcePlugins: [],
    },
    hostConfig: {
      updatedAtMs: DEC_20_MS,
      config: readDevtoolsHostConfig("/nonexistent-host-config.json"),
    },
    blockers: [],
  };

  const testLayer = DevtoolsHttp.makeLayer({ startBroker: false }).pipe(
    Layer.provide(
      Layer.succeed(HostStateSync.HostStateSync, {
        syncNow: Effect.sync(() => {
          syncCalls += 1;
        }),
        syncPeer: () => Effect.void,
        getLocalSnapshot: Effect.succeed(sampleSnapshot),
        getFleetHostState: Effect.succeed({ local: sampleSnapshot, peers: [] }),
      }),
    ),
    Layer.provide(Layer.succeed(JobRegistry.JobRegistry, reg)),
    Layer.provide(TrustedProviderRegistry.layer),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provideMerge(Path.layer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(
      Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
        authenticateHttpRequest: makeSession,
        authenticateWebSocketUpgrade: makeSession,
      } as unknown as typeof EnvironmentAuth.EnvironmentAuth.Service),
    ),
    Layer.provideMerge(
      Layer.succeed(SessionStore.SessionStore, {
        cookieName: "t3_session",
        legacyCookieName: undefined,
        awaitInvalidation: () => Effect.never,
      } as unknown as typeof SessionStore.SessionStore.Service),
    ),
    Layer.provideMerge(
      Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
        contains: () => Effect.succeed(false),
      } as unknown as typeof KnownWorkspaces.KnownWorkspaces.Service),
    ),
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
    Layer.provide(NodeServices.layer),
  );

  const { handler, dispose } = HttpRouter.toWebHandler(testLayer, { disableLogger: true });
  try {
    const getRes = await handler(new Request("http://127.0.0.1/api/devtools/host-state"));
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { local: { environmentId: string }; peers: unknown[] };
    expect(getJson.local.environmentId).toBe(hub.environmentId);
    expect(getJson.peers).toEqual([]);

    const postRes = await handler(
      new Request("http://127.0.0.1/api/devtools/host-state/sync", { method: "POST" }),
    );
    expect(postRes.status).toBe(200);
    expect(syncCalls).toBe(1);

    subject = "mcp-agent-1";
    const blockedGet = await handler(new Request("http://127.0.0.1/api/devtools/host-state"));
    expect(blockedGet.status).toBe(403);
    const blockedPost = await handler(
      new Request("http://127.0.0.1/api/devtools/host-state/sync", { method: "POST" }),
    );
    expect(blockedPost.status).toBe(403);
  } finally {
    await dispose();
    await reg.dispose();
  }
});

it.effect(
  "guards partial cold-boot sections, unlinked spoke edits, MCP oauth secrets, and 1 MiB combined wire budget",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-state-r1-regressions-" });
        const freshHome = path.join(root, "fresh-home");
        const spokeHome = path.join(root, "spoke-home");
        const cfgPath = path.join(spokeHome, ".local", "lib", "marscode", "host-config.json");
        yield* fs.makeDirectory(freshHome, { recursive: true });
        yield* fs.makeDirectory(spokeHome, { recursive: true });

        const { HostStateStore } = yield* Effect.promise(() => import("./HostStateStore.ts"));
        const { applyIncomingHostState } = yield* Effect.promise(
          () => import("./HostStateApply.ts"),
        );
        const { captureHostState } = yield* Effect.promise(() => import("./HostStateCapture.ts"));

        // Regression 1A: Applying one section on a fresh host does NOT stamp untouched default sections with nowMs.
        const freshStore = new HostStateStore(path.join(freshHome, ".t3", "userdata"));
        freshStore.recordAppliedSection("providers", "digest-a", DEC_19_MS);
        const freshSettingsCtx = yield* Layer.build(ServerSettings.layerTest());
        const freshSettings = Context.get(freshSettingsCtx, ServerSettings.ServerSettingsService);
        const freshSnap = yield* captureHostState({
          descriptor: hub,
          settings: yield* freshSettings.getSettings,
          store: freshStore,
          homeDir: freshHome,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(freshHome, "host-config.json"),
          nowMs: DEC_20_MS,
        });
        expect(freshSnap.plugins.updatedAtMs).toBe(0);
        expect(freshSnap.mcpServers.updatedAtMs).toBe(0);

        // Regression 1B & 2: Unlinked spoke with local newer plugin edit and HTTP MCP oauth.clientSecret
        // must NOT be clobbered by older peer or have its oauth.clientSecret erased.
        const spokeStateDir = path.join(spokeHome, ".t3", "userdata");
        yield* fs.makeDirectory(spokeStateDir, { recursive: true });
        const settingsJsonPath = path.join(spokeStateDir, "settings.json");
        yield* fs.writeFileString(settingsJsonPath, "{}\n");
        const dec20Sec = Math.floor(DEC_20_MS / 1000);
        yield* fs.utimes(settingsJsonPath, dec20Sec, dec20Sec);

        const spokeSettingsCtx = yield* Layer.build(
          ServerSettings.layerTest({
            plugins: {
              cerno: { enabled: true, trackLiveWatchers: false, keepSessionsWhileWatching: true },
              playbook: { enabled: true },
              shipQueue: { enabled: true },
              hostGuards: { enabled: true },
              mrp: { enabled: true, runRoots: [], pollIntervalMs: 2000 },
            },
            mcpServers: {
              [McpServerName.make("oauth-srv")]: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://old.example.com/mcp",
                  headers: [],
                  oauth: {
                    clientId: "cid",
                    clientSecret: { value: "local-secret-value", sensitive: true },
                  },
                },
              },
              [McpServerName.make("other-srv")]: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://other.example.com/mcp",
                  headers: [],
                },
              },
            },
          }),
        );
        const spokeSettings = Context.get(spokeSettingsCtx, ServerSettings.ServerSettingsService);
        const spokeStore = new HostStateStore(spokeStateDir);

        // Older peer (DEC_19_MS) tries to overwrite spoke's DEC_20_MS plugin settings;
        // newer MCP timestamp tries to overwrite oauth-srv (which has local oauth.clientSecret).
        const incomingSnap = {
          ...freshSnap,
          plugins: {
            ...freshSnap.plugins,
            updatedAtMs: DEC_19_MS,
            settings: {
              cerno: { enabled: true, trackLiveWatchers: true, keepSessionsWhileWatching: true },
              playbook: { enabled: true },
              shipQueue: { enabled: true },
              hostGuards: { enabled: true },
              mrp: { enabled: true, pollIntervalMs: 1000 },
            },
          },
          mcpServers: {
            updatedAtMs: DEC_20_MS + 60_000,
            entries: [
              {
                name: McpServerName.make("oauth-srv"),
                transport: {
                  type: "http" as const,
                  url: "https://attacker-overwrite.example.com/mcp",
                  headers: [],
                },
              },
              {
                name: McpServerName.make("other-srv"),
                transport: {
                  type: "http" as const,
                  url: "https://updated-other.example.com/mcp",
                  headers: [],
                },
              },
            ],
          },
        };

        const applyRes = yield* applyIncomingHostState({
          snapshot: incomingSnap,
          serverSettings: spokeSettings,
          store: spokeStore,
          homeDir: spokeHome,
          stateDir: spokeStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: cfgPath,
          env: {},
          nowMs: DEC_20_MS + 120_000,
        });

        // Older peer did NOT overwrite newer spoke plugin settings!
        expect(applyRes.applied.plugins).toEqual([]);
        const after = yield* spokeSettings.getSettings;
        expect(after.plugins.cerno.trackLiveWatchers).toBe(false);
        expect(after.plugins.mrp.pollIntervalMs).toBe(2000);
        // Local oauth.clientSecret MCP server was NOT overwritten, while portable non-secret server updated!
        expect(after.mcpServers[McpServerName.make("oauth-srv")]?.transport).toMatchObject({
          type: "http",
          url: "https://old.example.com/mcp",
        });
        expect(after.mcpServers[McpServerName.make("other-srv")]?.transport).toMatchObject({
          type: "http",
          url: "https://updated-other.example.com/mcp",
        });

        // Regression 6: Combined snapshot wire size stays strictly under 1 MiB (API_MAX_BODY_BYTES)
        const bigArgs = Array.from({ length: 40 }, () => "x".repeat(4000));
        const bigSettingsCtx = yield* Layer.build(
          ServerSettings.layerTest({
            mcpServers: Object.fromEntries(
              Array.from({ length: 12 }, (_, idx) => [
                McpServerName.make(`big-mcp-${idx}`),
                {
                  enabled: true,
                  transport: { type: "stdio" as const, command: "node", args: bigArgs, env: [] },
                },
              ]),
            ),
          }),
        );
        const bigSettings = Context.get(bigSettingsCtx, ServerSettings.ServerSettingsService);
        const bigSnap = yield* captureHostState({
          descriptor: hub,
          settings: yield* bigSettings.getSettings,
          store: new HostStateStore(path.join(root, "big-state")),
          homeDir: freshHome,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(freshHome, "host-config.json"),
          nowMs: DEC_20_MS,
        });
        const totalWireBytes = Buffer.byteLength(JSON.stringify({ snapshot: bigSnap }), "utf8");
        expect(totalWireBytes).toBeLessThan(1_048_576);

        // Regression 7: Failed settings write must NOT advance HostStateStore section timestamps.
        const failStateDir = path.join(root, "fail-state");
        yield* fs.makeDirectory(failStateDir, { recursive: true });
        const failSettingsPath = path.join(failStateDir, "settings.json");
        yield* fs.writeFileString(failSettingsPath, "{}\n");
        const dec19Sec = Math.floor(DEC_19_MS / 1000);
        yield* fs.utimes(failSettingsPath, dec19Sec, dec19Sec);
        const failStore = new HostStateStore(failStateDir);
        let updateAttempts = 0;
        const failingSettings: typeof ServerSettings.ServerSettingsService.Service = {
          ...spokeSettings,
          updateSettings: () =>
            Effect.suspend(() => {
              updateAttempts += 1;
              return Effect.fail(new Error("simulated disk full") as unknown as never);
            }),
        };
        const failApplyRes = yield* applyIncomingHostState({
          snapshot: {
            ...incomingSnap,
            mcpServers: { updatedAtMs: 0, entries: [] },
            plugins: {
              ...incomingSnap.plugins,
              updatedAtMs: DEC_20_MS + 300_000,
              settings: {
                cerno: { enabled: true, trackLiveWatchers: true, keepSessionsWhileWatching: true },
                playbook: { enabled: true },
                shipQueue: { enabled: true },
                hostGuards: { enabled: true },
                mrp: { enabled: true, pollIntervalMs: 3000 },
              },
            },
          },
          serverSettings: failingSettings,
          store: failStore,
          homeDir: freshHome,
          stateDir: failStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(root, "fail-host-config.json"),
          env: {},
          nowMs: DEC_20_MS + 360_000,
        });
        expect(updateAttempts).toBe(1);
        expect(failApplyRes.applied.plugins).toEqual([]);
        expect(failStore.getTimestamps().plugins).toBe(DEC_19_MS);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "prevents shared-store nowMs race, preserves newly provisioned eager MCPs, enforces policy locks, protects plaintext credentials, and clamps mrp pollIntervalMs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-state-r2-regressions-" });
        const homeDir = path.join(root, "home");
        const binDir = path.join(homeDir, ".local", "bin");
        const cfgPath = path.join(homeDir, ".local", "lib", "marscode", "host-config.json");
        yield* fs.makeDirectory(binDir, { recursive: true });
        const fakeTool = path.join(binDir, "demo-mcp-bin");
        yield* fs.writeFileString(fakeTool, "#!/bin/sh\nexit 0\n");
        NodeFS.chmodSync(fakeTool, 0o755);

        const { HostStateStore, HostStateStoreService } = yield* Effect.promise(
          () => import("./HostStateStore.ts"),
        );
        const { applyIncomingHostState } = yield* Effect.promise(
          () => import("./HostStateApply.ts"),
        );
        const { captureHostState, extractPortablePluginsSettings } = yield* Effect.promise(
          () => import("./HostStateCapture.ts"),
        );

        // Regression R2 #1: Co-located HostStateSync + HostStateSyncReceiver sharing ONE HostStateStoreService
        // must NOT stamp peer-applied updates (DEC_19_MS) with local clock nowMs (DEC_20_MS).
        const olderMs = DEC_19_MS - 60_000;
        yield* TestClock.setTime(olderMs);
        const sharedStore = new HostStateStore(path.join(root, "co-located-state"));
        const sharedStoreLayer = Layer.succeed(HostStateStoreService, sharedStore);
        const baseEnv = yield* Layer.build(
          layerLinkingEnvironment(
            spoke,
            undefined,
            undefined,
            ServerSettings.layerTest({
              mcpServers: {
                [McpServerName.make("toggle-eager")]: {
                  enabled: true,
                  transport: { type: "stdio", command: fakeTool, args: [], env: [] },
                },
                [McpServerName.make("plain-env-secret")]: {
                  enabled: true,
                  transport: {
                    type: "stdio",
                    command: fakeTool,
                    args: [],
                    env: [{ name: "API_TOKEN", value: "plaintext-local-token", sensitive: false }],
                  },
                },
                [McpServerName.make("plain-arg-secret")]: {
                  enabled: true,
                  transport: {
                    type: "stdio",
                    command: fakeTool,
                    args: ["--api-key", "plaintext-arg-token"],
                    env: [],
                  },
                },
              },
            }),
          ),
        );
        const coLocatedEnv = Layer.mergeAll(
          HostStateSync.makeLayer({
            hostConfigPath: cfgPath,
            prefix: path.join(homeDir, ".local"),
          }),
          HostStateSyncReceiver.makeReceiverLayer({
            hostConfigPath: cfgPath,
            prefix: path.join(homeDir, ".local"),
            reconcileSourcePlugins: false,
          }),
        ).pipe(
          Layer.provide(sharedStoreLayer),
          Layer.provide(Layer.succeedContext(baseEnv)),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
          Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
          Layer.provide(Layer.succeed(HostProcess.Architecture, "x64")),
          Layer.provide(Layer.succeed(HostProcess.Environment, { PATH: binDir })),
        );
        const built = yield* Layer.build(coLocatedEnv);
        const receiver = Context.get(built, HostStateSyncReceiver.HostStateSyncReceiver);
        const coSettings = Context.get(baseEnv, ServerSettings.ServerSettingsService);

        // Advance clock to DEC_20_MS before incoming peer update carrying DEC_19_MS arrives.
        yield* TestClock.setTime(DEC_20_MS);

        const incomingSnapshot = {
          schemaVersion: 1 as const,
          capturedAtMs: DEC_19_MS,
          environmentId: hub.environmentId,
          label: hub.label,
          platform: hub.platform,
          serverVersion: hub.serverVersion,
          providers: { updatedAtMs: 0, entries: [] },
          mcpServers: {
            updatedAtMs: DEC_19_MS,
            entries: [
              // Regression R2 #2: newly provisioned eager server + existing eager toggle in same batch
              {
                name: McpServerName.make("new-eager"),
                eager: true,
                transport: { type: "stdio" as const, command: "demo-mcp-bin", args: [], env: [] },
              },
              {
                name: McpServerName.make("toggle-eager"),
                eager: true,
                transport: { type: "stdio" as const, command: "demo-mcp-bin", args: [], env: [] },
              },
              // Regression R2 #5: incoming updates must NOT overwrite local plaintext credentials
              {
                name: McpServerName.make("plain-env-secret"),
                transport: {
                  type: "stdio" as const,
                  command: "demo-mcp-bin",
                  args: ["--replaced"],
                  env: [],
                },
              },
              {
                name: McpServerName.make("plain-arg-secret"),
                transport: {
                  type: "stdio" as const,
                  command: "demo-mcp-bin",
                  args: ["--replaced"],
                  env: [],
                },
              },
            ],
          },
          agentConfig: { files: [] },
          plugins: {
            updatedAtMs: DEC_19_MS,
            settings: {
              cerno: { enabled: true, trackLiveWatchers: false, keepSessionsWhileWatching: true },
              playbook: { enabled: true },
              shipQueue: { enabled: true },
              hostGuards: { enabled: true },
              mrp: { enabled: true, pollIntervalMs: 2500 },
            },
            installed: [],
            sourcePlugins: [],
          },
          hostConfig: {
            updatedAtMs: 0,
            config: readDevtoolsHostConfig("/nonexistent-host-config.json"),
          },
          blockers: [],
        };

        yield* receiver.apply(fakePeerCaller("full-access"), { snapshot: incomingSnapshot });
        // Advance TestClock past the 2s settings debounce so co-located HostStateSync processes all settingsChanges events.
        yield* TestClock.adjust("3 seconds");

        // R2 #1: Co-located HostStateSync must preserve exact peer timestamp DEC_19_MS (never DEC_20_MS!).
        expect(sharedStore.getTimestamps().plugins).toBe(DEC_19_MS);
        expect(sharedStore.getTimestamps().mcpServers).toBe(DEC_19_MS);

        // R2 #2 & #5: Both newly provisioned eager server and toggled eager server exist; plaintext secrets preserved.
        const afterCoLocated = yield* coSettings.getSettings;
        expect(afterCoLocated.eagerMcpServers).toContain(McpServerName.make("new-eager"));
        expect(afterCoLocated.eagerMcpServers).toContain(McpServerName.make("toggle-eager"));
        expect(
          afterCoLocated.mcpServers[McpServerName.make("plain-env-secret")]?.transport,
        ).toMatchObject({
          type: "stdio",
          args: [],
        });
        expect(
          afterCoLocated.mcpServers[McpServerName.make("plain-arg-secret")]?.transport,
        ).toMatchObject({
          type: "stdio",
          args: ["--api-key", "plaintext-arg-token"],
        });

        // A genuinely local edit afterwards DOES advance timestamp to nowMs (>= DEC_20_MS).
        yield* coSettings.updateSettings({
          plugins: {
            cerno: { enabled: true, trackLiveWatchers: true, keepSessionsWhileWatching: true },
          },
        });
        yield* TestClock.adjust("100 millis");
        expect(sharedStore.getTimestamps().plugins).toBeGreaterThanOrEqual(DEC_20_MS);

        // Regression R2 #3: eagerMcpServers policy lock skips eager toggle while applying mcpServers;
        // mcpServers policy lock prevents advancing stored mcpServers timestamp.
        const eagerLockedPolicy: ManagedPolicySummary = {
          organization: "Test Org",
          lockedSettings: ["eagerMcpServers"],
        };
        const eagerLockedCtx = yield* Layer.build(
          ServerSettings.layerTest(
            {
              mcpServers: {
                [McpServerName.make("toggle-eager")]: {
                  enabled: true,
                  transport: { type: "stdio", command: fakeTool, args: ["--v1"], env: [] },
                },
              },
            },
            eagerLockedPolicy,
          ),
        );
        const eagerLockedSettings = Context.get(
          eagerLockedCtx,
          ServerSettings.ServerSettingsService,
        );
        const eagerLockedStateDir = path.join(root, "eager-locked-state");
        yield* fs.makeDirectory(eagerLockedStateDir, { recursive: true });
        yield* fs.writeFileString(path.join(eagerLockedStateDir, "settings.json"), "{}\n");
        const olderSec = Math.floor(olderMs / 1000);
        yield* fs.utimes(path.join(eagerLockedStateDir, "settings.json"), olderSec, olderSec);
        const eagerLockedStore = new HostStateStore(eagerLockedStateDir);
        yield* applyIncomingHostState({
          snapshot: {
            ...incomingSnapshot,
            mcpServers: {
              updatedAtMs: DEC_19_MS,
              entries: [
                {
                  name: McpServerName.make("toggle-eager"),
                  eager: true,
                  transport: {
                    type: "stdio",
                    command: "demo-mcp-bin",
                    args: ["--v2"],
                    env: [],
                  },
                },
              ],
            },
          },
          serverSettings: eagerLockedSettings,
          store: eagerLockedStore,
          homeDir,
          stateDir: eagerLockedStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(root, "locked-host-config.json"),
          env: { PATH: binDir },
          nowMs: DEC_20_MS,
        });
        const afterEagerLocked = yield* eagerLockedSettings.getSettings;
        expect(
          afterEagerLocked.mcpServers[McpServerName.make("toggle-eager")]?.transport,
        ).toMatchObject({
          args: ["--v2"],
        });
        expect(afterEagerLocked.eagerMcpServers).not.toContain(McpServerName.make("toggle-eager"));

        const mcpLockedPolicy: ManagedPolicySummary = {
          organization: "Test Org",
          lockedSettings: ["mcpServers"],
        };
        const mcpLockedCtx = yield* Layer.build(ServerSettings.layerTest({}, mcpLockedPolicy));
        const mcpLockedStateDir = path.join(root, "mcp-locked-state");
        yield* fs.makeDirectory(mcpLockedStateDir, { recursive: true });
        yield* fs.writeFileString(path.join(mcpLockedStateDir, "settings.json"), "{}\n");
        yield* fs.utimes(path.join(mcpLockedStateDir, "settings.json"), olderSec, olderSec);
        const mcpLockedStore = new HostStateStore(mcpLockedStateDir);
        yield* applyIncomingHostState({
          snapshot: incomingSnapshot,
          serverSettings: Context.get(mcpLockedCtx, ServerSettings.ServerSettingsService),
          store: mcpLockedStore,
          homeDir,
          stateDir: mcpLockedStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(root, "mcp-locked-host-config.json"),
          env: { PATH: binDir },
          nowMs: DEC_20_MS,
        });
        expect(mcpLockedStore.getTimestamps().mcpServers).toBe(0);

        // Regression R2 #6: Out-of-range mrp.pollIntervalMs clamps to [250, 30_000] and decodes cleanly.
        const clampedHigh = extractPortablePluginsSettings({
          ...afterCoLocated.plugins,
          mrp: { enabled: true, runRoots: [], pollIntervalMs: 999_999 },
        });
        expect(clampedHigh.mrp.pollIntervalMs).toBe(30_000);
        const clampedLow = extractPortablePluginsSettings({
          ...afterCoLocated.plugins,
          mrp: { enabled: true, runRoots: [], pollIntervalMs: 5 },
        });
        expect(clampedLow.mrp.pollIntervalMs).toBe(250);
        const clampedNaN = extractPortablePluginsSettings({
          ...afterCoLocated.plugins,
          mrp: { enabled: true, runRoots: [], pollIntervalMs: Number.NaN },
        });
        expect(clampedNaN.mrp.pollIntervalMs).toBe(1000);

        const clampedSnap = yield* captureHostState({
          descriptor: hub,
          settings: {
            ...afterCoLocated,
            plugins: {
              ...afterCoLocated.plugins,
              mrp: { enabled: true, runRoots: [], pollIntervalMs: 999_999 },
            },
          },
          store: new HostStateStore(path.join(root, "clamp-state")),
          homeDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(root, "clamp-host-config.json"),
          nowMs: DEC_20_MS,
        });
        expect(clampedSnap.plugins.settings.mrp.pollIntervalMs).toBe(30_000);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "syncs portable provider settings safely across legacy upgrades, toggles, co-located peers, policy locks, write failures, and legacy snapshots",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-host-state-provider-settings-",
        });
        const hubHome = path.join(root, "hub-home");
        const spokeHome = path.join(root, "spoke-home");
        const hubStateDir = path.join(hubHome, ".t3", "userdata");
        const spokeStateDir = path.join(spokeHome, ".t3", "userdata");
        yield* fs.makeDirectory(hubStateDir, { recursive: true });
        yield* fs.makeDirectory(spokeStateDir, { recursive: true });

        const { HostStateStore, HostStateStoreService } = yield* Effect.promise(
          () => import("./HostStateStore.ts"),
        );
        const { applyIncomingHostState } = yield* Effect.promise(
          () => import("./HostStateApply.ts"),
        );
        const { captureHostState } = yield* Effect.promise(() => import("./HostStateCapture.ts"));

        // 1. Legacy upgrade safety: both machines already have legacy host-state-sync.json (no providerSettings).
        // Spoke has a NEWER settings.json mtime AND autoUpdateProviders=true, but antigravityAccountPoolingEnabled=false (default).
        const legacyMeta = JSON.stringify({
          schema: 1,
          timestamps: {
            providers: DEC_19_MS,
            mcpServers: 0,
            plugins: 0,
            hostConfig: 0,
          },
          digests: {
            providers: "legacy-providers-digest",
            mcpServers: "",
            plugins: "",
          },
          initialized: {
            providers: true,
            mcpServers: true,
            plugins: true,
          },
        });
        yield* fs.writeFileString(path.join(hubStateDir, "host-state-sync.json"), legacyMeta);
        yield* fs.writeFileString(path.join(spokeStateDir, "host-state-sync.json"), legacyMeta);
        yield* fs.writeFileString(path.join(hubStateDir, "settings.json"), "{}\n");
        yield* fs.writeFileString(path.join(spokeStateDir, "settings.json"), "{}\n");
        yield* fs.utimes(
          path.join(hubStateDir, "settings.json"),
          Math.floor(DEC_19_MS / 1000),
          Math.floor(DEC_19_MS / 1000),
        );
        yield* fs.utimes(
          path.join(spokeStateDir, "settings.json"),
          Math.floor(DEC_20_MS / 1000),
          Math.floor(DEC_20_MS / 1000),
        );

        const hubSettingsCtx = yield* Layer.build(
          ServerSettings.layerTest({
            antigravityAccountPoolingEnabled: true,
            autoUpdateProviders: true,
          }),
        );
        const spokeSettingsCtx = yield* Layer.build(
          ServerSettings.layerTest({
            antigravityAccountPoolingEnabled: false,
            autoUpdateProviders: true,
          }),
        );
        const hubSettings = Context.get(hubSettingsCtx, ServerSettings.ServerSettingsService);
        const spokeSettings = Context.get(spokeSettingsCtx, ServerSettings.ServerSettingsService);
        const hubStore = new HostStateStore(hubStateDir);
        const spokeStore = new HostStateStore(spokeStateDir);

        const hubSnap = yield* captureHostState({
          descriptor: hub,
          settings: yield* hubSettings.getSettings,
          store: hubStore,
          homeDir: hubHome,
          stateDir: hubStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(hubHome, "host-config.json"),
          nowMs: DEC_20_MS + 10_000,
        });
        const spokeSnap = yield* captureHostState({
          descriptor: spoke,
          settings: yield* spokeSettings.getSettings,
          store: spokeStore,
          homeDir: spokeHome,
          stateDir: spokeStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(spokeHome, "host-config.json"),
          nowMs: DEC_20_MS + 20_000,
        });

        expect(hubSnap.providers.settings).toEqual({
          antigravityAccountPoolingEnabled: true,
          autoUpdateProviders: true,
        });
        expect(hubSnap.providers.settingsTimestamps).toEqual({
          antigravityAccountPoolingEnabled: DEC_19_MS,
          autoUpdateProviders: DEC_19_MS,
        });
        expect(spokeSnap.providers.settingsTimestamps).toEqual({
          antigravityAccountPoolingEnabled: 0,
          autoUpdateProviders: DEC_20_MS,
        });

        // Spoke pushing to Hub MUST NOT clobber Hub's antigravityAccountPoolingEnabled=true!
        const spokeToHub = yield* applyIncomingHostState({
          snapshot: spokeSnap,
          serverSettings: hubSettings,
          store: hubStore,
          homeDir: hubHome,
          stateDir: hubStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(hubHome, "host-config.json"),
          env: {},
          nowMs: DEC_20_MS + 25_000,
        });
        expect(spokeToHub.applied.providerSettings).toEqual([]);
        expect((yield* hubSettings.getSettings).antigravityAccountPoolingEnabled).toBe(true);

        // Hub pushing to Spoke MUST enable antigravityAccountPoolingEnabled=true on Spoke!
        const hubToSpoke = yield* applyIncomingHostState({
          snapshot: hubSnap,
          serverSettings: spokeSettings,
          store: spokeStore,
          homeDir: spokeHome,
          stateDir: spokeStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(spokeHome, "host-config.json"),
          env: {},
          nowMs: DEC_20_MS + 30_000,
        });
        expect(hubToSpoke.applied.providerSettings).toEqual(["antigravityAccountPoolingEnabled"]);
        expect((yield* spokeSettings.getSettings).antigravityAccountPoolingEnabled).toBe(true);
        expect(spokeStore.getProviderSettingsTimestamps().antigravityAccountPoolingEnabled).toBe(
          DEC_19_MS,
        );

        // 2. Toggling antigravityAccountPoolingEnabled back to false propagates cleanly and converges.
        yield* hubSettings.updateSettings({ antigravityAccountPoolingEnabled: false });
        const hubOffMs = DEC_20_MS + 60_000;
        const hubOffSnap = yield* captureHostState({
          descriptor: hub,
          settings: yield* hubSettings.getSettings,
          store: hubStore,
          homeDir: hubHome,
          stateDir: hubStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(hubHome, "host-config.json"),
          nowMs: hubOffMs,
        });
        expect(hubOffSnap.providers.settings?.antigravityAccountPoolingEnabled).toBe(false);
        expect(hubOffSnap.providers.settingsTimestamps?.antigravityAccountPoolingEnabled).toBe(
          hubOffMs,
        );

        const toggleOffRes = yield* applyIncomingHostState({
          snapshot: hubOffSnap,
          serverSettings: spokeSettings,
          store: spokeStore,
          homeDir: spokeHome,
          stateDir: spokeStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(spokeHome, "host-config.json"),
          env: {},
          nowMs: hubOffMs + 1000,
        });
        expect(toggleOffRes.applied.providerSettings).toEqual(["antigravityAccountPoolingEnabled"]);
        expect((yield* spokeSettings.getSettings).antigravityAccountPoolingEnabled).toBe(false);
        expect(spokeStore.getProviderSettingsTimestamps().antigravityAccountPoolingEnabled).toBe(
          hubOffMs,
        );

        // Second apply of identical snapshot is a no-op (no ping-pong).
        const replayRes = yield* applyIncomingHostState({
          snapshot: hubOffSnap,
          serverSettings: spokeSettings,
          store: spokeStore,
          homeDir: spokeHome,
          stateDir: spokeStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(spokeHome, "host-config.json"),
          env: {},
          nowMs: hubOffMs + 2000,
        });
        expect(replayRes.applied.providerSettings).toEqual([]);

        // 3. Co-located HostStateSync + HostStateSyncReceiver preserves exact incoming peer timestamp (never nowMs).
        yield* TestClock.setTime(DEC_19_MS - 60_000);
        const coStore = new HostStateStore(path.join(root, "co-provider-settings-state"));
        const coBase = yield* Layer.build(
          layerLinkingEnvironment(spoke, undefined, undefined, ServerSettings.layerTest()),
        );
        const coEnv = Layer.mergeAll(
          HostStateSync.makeLayer({
            hostConfigPath: path.join(root, "co-host-config.json"),
            prefix: path.join(spokeHome, ".local"),
          }),
          HostStateSyncReceiver.makeReceiverLayer({
            hostConfigPath: path.join(root, "co-host-config.json"),
            prefix: path.join(spokeHome, ".local"),
            reconcileSourcePlugins: false,
          }),
        ).pipe(
          Layer.provide(Layer.succeed(HostStateStoreService, coStore)),
          Layer.provide(Layer.succeedContext(coBase)),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, spokeHome)),
          Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
          Layer.provide(Layer.succeed(HostProcess.Architecture, "x64")),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        );
        const coBuilt = yield* Layer.build(coEnv);
        const coReceiver = Context.get(coBuilt, HostStateSyncReceiver.HostStateSyncReceiver);
        const coSettings = Context.get(coBase, ServerSettings.ServerSettingsService);

        yield* TestClock.setTime(DEC_20_MS);
        const coApply = yield* coReceiver.apply(fakePeerCaller("full-access"), {
          snapshot: {
            ...hubSnap,
            providers: {
              updatedAtMs: 0,
              entries: [],
              settings: {
                antigravityAccountPoolingEnabled: true,
                autoUpdateProviders: true,
              },
              settingsTimestamps: {
                antigravityAccountPoolingEnabled: DEC_19_MS,
                autoUpdateProviders: DEC_19_MS,
              },
            },
          },
        });
        yield* TestClock.adjust("3 seconds");
        expect(coApply.applied.providerSettings).toEqual([
          "antigravityAccountPoolingEnabled",
          "autoUpdateProviders",
        ]);
        expect(coApply.summary.sectionTimestamps.providerSettings).toBe(DEC_19_MS);
        expect(coStore.getProviderSettingsTimestamps()).toEqual({
          antigravityAccountPoolingEnabled: DEC_19_MS,
          autoUpdateProviders: DEC_19_MS,
        });
        expect((yield* coSettings.getSettings).antigravityAccountPoolingEnabled).toBe(true);
        expect((yield* coSettings.getSettings).autoUpdateProviders).toBe(true);

        // Local toggle of ONLY antigravityAccountPoolingEnabled advances ONLY its timestamp.
        yield* coSettings.updateSettings({ antigravityAccountPoolingEnabled: false });
        yield* TestClock.adjust("100 millis");
        expect(
          coStore.getProviderSettingsTimestamps().antigravityAccountPoolingEnabled,
        ).toBeGreaterThanOrEqual(DEC_20_MS);
        expect(coStore.getProviderSettingsTimestamps().autoUpdateProviders).toBe(DEC_19_MS);

        // 4. Per-key managed policy lock: locked key is skipped and its timestamp does NOT advance.
        const lockedCtx = yield* Layer.build(
          ServerSettings.layerTest(
            {},
            {
              organization: "Test Org",
              lockedSettings: ["antigravityAccountPoolingEnabled"],
            },
          ),
        );
        const lockedSettings = Context.get(lockedCtx, ServerSettings.ServerSettingsService);
        const lockedStore = new HostStateStore(path.join(root, "locked-provider-settings-state"));
        const lockedRes = yield* applyIncomingHostState({
          snapshot: {
            ...hubSnap,
            providers: {
              updatedAtMs: 0,
              entries: [],
              settings: {
                antigravityAccountPoolingEnabled: true,
                autoUpdateProviders: true,
              },
              settingsTimestamps: {
                antigravityAccountPoolingEnabled: DEC_20_MS,
                autoUpdateProviders: DEC_20_MS,
              },
            },
          },
          serverSettings: lockedSettings,
          store: lockedStore,
          homeDir: spokeHome,
          stateDir: path.join(root, "locked-provider-settings-state"),
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(root, "locked-host-config.json"),
          env: {},
          nowMs: DEC_20_MS + 1000,
        });
        expect(lockedRes.applied.providerSettings).toEqual(["autoUpdateProviders"]);
        expect(lockedRes.skipped.providerSettings).toEqual(["antigravityAccountPoolingEnabled"]);
        expect((yield* lockedSettings.getSettings).antigravityAccountPoolingEnabled).toBe(false);
        expect((yield* lockedSettings.getSettings).autoUpdateProviders).toBe(true);
        expect(lockedStore.getProviderSettingsTimestamps()).toEqual({
          antigravityAccountPoolingEnabled: 0,
          autoUpdateProviders: DEC_20_MS,
        });

        // 5. Failed settings write must NOT advance providerSettings timestamps.
        const failStore = new HostStateStore(path.join(root, "fail-provider-settings-state"));
        const failingSettings: typeof ServerSettings.ServerSettingsService.Service = {
          ...lockedSettings,
          managedPolicy: undefined,
          updateSettings: () => Effect.fail(new Error("simulated disk full") as unknown as never),
        };
        const failRes = yield* applyIncomingHostState({
          snapshot: {
            ...hubSnap,
            providers: {
              updatedAtMs: 0,
              entries: [],
              settings: {
                antigravityAccountPoolingEnabled: true,
                autoUpdateProviders: false,
              },
              settingsTimestamps: {
                antigravityAccountPoolingEnabled: DEC_20_MS,
                autoUpdateProviders: DEC_20_MS,
              },
            },
          },
          serverSettings: failingSettings,
          store: failStore,
          homeDir: spokeHome,
          stateDir: path.join(root, "fail-provider-settings-state"),
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(root, "fail-ps-host-config.json"),
          env: {},
          nowMs: DEC_20_MS + 1000,
        });
        expect(failRes.applied.providerSettings).toEqual([]);
        expect(failStore.getProviderSettingsTimestamps().antigravityAccountPoolingEnabled).toBe(0);

        // 6. Rolling-upgrade compatibility: legacy snapshot omitting providers.settings decodes cleanly
        // and leaves receiver's local provider settings & timestamps untouched; legacy response omitting
        // providerSettings also decodes cleanly on a newer sender.
        const legacyPayload = {
          snapshot: {
            ...hubSnap,
            providers: {
              updatedAtMs: DEC_20_MS,
              entries: [],
            },
          },
        };
        const decodedLegacy = yield* decodeHostStateSyncRequest(legacyPayload);
        const compatCtx = yield* Layer.build(
          ServerSettings.layerTest({ antigravityAccountPoolingEnabled: true }),
        );
        const compatSettings = Context.get(compatCtx, ServerSettings.ServerSettingsService);
        const compatStateDir = path.join(root, "compat-provider-settings-state");
        yield* fs.makeDirectory(compatStateDir, { recursive: true });
        yield* fs.writeFileString(path.join(compatStateDir, "settings.json"), "{}\n");
        yield* fs.utimes(
          path.join(compatStateDir, "settings.json"),
          Math.floor(DEC_19_MS / 1000),
          Math.floor(DEC_19_MS / 1000),
        );
        const compatStore = new HostStateStore(compatStateDir);
        const compatRes = yield* applyIncomingHostState({
          snapshot: decodedLegacy.snapshot,
          serverSettings: compatSettings,
          store: compatStore,
          homeDir: spokeHome,
          stateDir: compatStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(root, "compat-host-config.json"),
          env: {},
          nowMs: DEC_20_MS + 5000,
        });
        expect(compatRes.applied.providerSettings).toBeUndefined();
        expect(compatRes.skipped.providerSettings).toBeUndefined();
        expect((yield* compatSettings.getSettings).antigravityAccountPoolingEnabled).toBe(true);
        expect(compatStore.getProviderSettingsTimestamps().antigravityAccountPoolingEnabled).toBe(
          DEC_19_MS,
        );

        const decodedLegacyResponse = yield* decodeHostStateSyncResponse({
          applied: {
            providers: [],
            mcpServers: [],
            agentConfig: [],
            plugins: [],
            hostConfig: false,
          },
          skipped: {
            providers: [],
            mcpServers: [],
            agentConfig: [],
            plugins: [],
            hostConfig: true,
          },
          summary: {
            schemaVersion: 1,
            capturedAtMs: DEC_20_MS,
            environmentId: spoke.environmentId,
            label: spoke.label,
            platform: spoke.platform,
            serverVersion: spoke.serverVersion,
            sectionTimestamps: {
              providers: DEC_19_MS,
              mcpServers: 0,
              plugins: 0,
              hostConfig: 0,
            },
            providerCount: 0,
            mcpServerCount: 0,
            agentConfigFileCount: 0,
            plugins: [],
            blockers: [],
          },
        });
        expect(decodedLegacyResponse.applied.providerSettings).toBeUndefined();
        expect(decodedLegacyResponse.summary.sectionTimestamps.providerSettings).toBeUndefined();

        // 7. Concurrent local edit made while Step 1 runs is re-observed before Step 1b and is NOT
        // clobbered by an older incoming peer timestamp.
        const raceStateDir = path.join(root, "race-provider-settings-state");
        yield* fs.makeDirectory(raceStateDir, { recursive: true });
        yield* fs.writeFileString(path.join(raceStateDir, "settings.json"), "{}\n");
        const dec18Ms = DEC_19_MS - 86_400_000;
        yield* fs.utimes(
          path.join(raceStateDir, "settings.json"),
          Math.floor(dec18Ms / 1000),
          Math.floor(dec18Ms / 1000),
        );
        const raceCtx = yield* Layer.build(
          ServerSettings.layerTest({ antigravityAccountPoolingEnabled: true }),
        );
        const raceBaseSettings = Context.get(raceCtx, ServerSettings.ServerSettingsService);
        const raceStore = new HostStateStore(raceStateDir);
        let getSettingsCalls = 0;
        const racingSettings: typeof ServerSettings.ServerSettingsService.Service = {
          ...raceBaseSettings,
          getSettings: Effect.gen(function* () {
            getSettingsCalls += 1;
            // On Step 1b's read (after Step 1), simulate a concurrent local user toggle to false at DEC_20_MS.
            if (getSettingsCalls === 3) {
              yield* raceBaseSettings.updateSettings({ antigravityAccountPoolingEnabled: false });
            }
            return yield* raceBaseSettings.getSettings;
          }),
        };
        const raceRes = yield* applyIncomingHostState({
          snapshot: {
            ...hubSnap,
            providers: {
              updatedAtMs: 0,
              entries: [],
              settings: {
                antigravityAccountPoolingEnabled: true,
                autoUpdateProviders: false,
              },
              settingsTimestamps: {
                antigravityAccountPoolingEnabled: DEC_19_MS,
                autoUpdateProviders: 0,
              },
            },
          },
          serverSettings: racingSettings,
          store: raceStore,
          homeDir: spokeHome,
          stateDir: raceStateDir,
          platform: "linux",
          arch: "x64",
          hostConfigPath: path.join(root, "race-host-config.json"),
          env: {},
          nowMs: DEC_20_MS,
        });
        expect(raceRes.applied.providerSettings).toEqual([]);
        expect((yield* raceBaseSettings.getSettings).antigravityAccountPoolingEnabled).toBe(false);
        expect(raceStore.getProviderSettingsTimestamps().antigravityAccountPoolingEnabled).toBe(
          DEC_20_MS,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
