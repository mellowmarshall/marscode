import { NodeHttpServer } from "@effect/platform-node";
import {
  type ExecutionEnvironmentDescriptor,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { Toolkit } from "effect/ai";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerProviderSync from "./PeerProviderSync.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const hub = descriptorOf("environment-hub", "Hub", { linkProviderSync: true });
const spoke = descriptorOf("environment-spoke", "Spoke", { linkProviderSync: true });
const oldSpoke = descriptorOf("environment-old-spoke", "Old Spoke");
const NoTools = Toolkit.make();

const serveSpoke = (descriptor: ExecutionEnvironmentDescriptor = spoke) =>
  servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
  );

it("collectSyncableProviders keeps only enabled portable non-secret provider definitions", () => {
  const entries = PeerProviderSync.collectSyncableProviders({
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

it.effect(
  "syncs non-secret providers to a full-access peer without clobbering existing entries",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const peer = yield* serveSpoke();
        yield* peer.settings.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("antigravity"),
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: false,
          },
        });

        const hubSettingsLayer = ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("acpRegistry_glm_agent")]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              displayName: "GLM Agent",
              environment: [{ name: "Z_AI_API_KEY", value: "top-secret", sensitive: true }],
              config: { source: "registry", agentId: "glm-acp-agent" },
            },
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              displayName: "Antigravity",
            },
            [ProviderInstanceId.make("cursor")]: {
              driver: ProviderDriverKind.make("cursor"),
              enabled: true,
              displayName: "Grok Build",
            },
            [ProviderInstanceId.make("kiro")]: {
              driver: ProviderDriverKind.make("kiro"),
              enabled: true,
              displayName: "Kiro",
            },
          },
        });

        const linking = yield* Layer.build(
          layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
        );
        const links = Context.get(linking, PeerLinks.PeerLinks);
        const syncCtx = yield* PeerProviderSync.layer.pipe(
          Layer.provide(Layer.succeedContext(linking)),
          Layer.provide(FetchHttpClient.layer),
          Layer.build,
        );
        const sync = Context.get(syncCtx, PeerProviderSync.PeerProviderSync);

        yield* linkTo(links, peer, "full-access");
        yield* sync.syncNow;

        const peerSettings = yield* peer.settings.getSettings;
        expect(
          peerSettings.providerInstances[ProviderInstanceId.make("antigravity")]?.enabled,
        ).toBe(false);
        expect(peerSettings.providerInstances[ProviderInstanceId.make("cursor")]).toEqual({
          driver: ProviderDriverKind.make("cursor"),
          enabled: true,
          displayName: "Grok Build",
        });
        expect(peerSettings.providerInstances[ProviderInstanceId.make("kiro")]).toBeUndefined();
        expect(
          peerSettings.providerInstances[ProviderInstanceId.make("acpRegistry_glm_agent")],
        ).toEqual({
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "GLM Agent",
          config: {
            source: "registry",
            agentId: "glm-acp-agent",
          },
        });
        expect(
          peerSettings.providerInstances[ProviderInstanceId.make("acpRegistry_glm_agent")]
            ?.environment,
        ).toBeUndefined();

        yield* peer.settings.updateProviderInstance({
          operation: "remove",
          instanceId: ProviderInstanceId.make("acpRegistry_glm_agent"),
        });
        yield* sync.syncNow;
        expect(
          (yield* peer.settings.getSettings).providerInstances[
            ProviderInstanceId.make("acpRegistry_glm_agent")
          ],
        ).toBeUndefined();

        const resolved = yield* links.resolve(spoke.environmentId);
        const browserStatus = yield* HttpClient.execute(
          HttpClientRequest.post(`${peer.url}/api/peer-link/provider-sync`).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${resolved.token}`,
              origin: "https://evil.example",
            }),
            HttpClientRequest.setBody(
              HttpBody.text(JSON.stringify({ providers: [] }), "application/json"),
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

it.effect("does not sync providers over non-full-access links", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const autoDescriptor = descriptorOf("environment-auto-spoke", "Auto Spoke", {
        linkProviderSync: true,
      });
      const autoPeer = yield* serveSpoke(autoDescriptor);

      const hubSettingsLayer = ServerSettings.layerTest({
        providerInstances: {
          [ProviderInstanceId.make("cursor")]: {
            driver: ProviderDriverKind.make("cursor"),
            enabled: true,
          },
        },
      });
      const linking = yield* Layer.build(
        layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
      );
      const links = Context.get(linking, PeerLinks.PeerLinks);
      const syncCtx = yield* PeerProviderSync.layer.pipe(
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(FetchHttpClient.layer),
        Layer.build,
      );
      const sync = Context.get(syncCtx, PeerProviderSync.PeerProviderSync);

      yield* linkTo(links, autoPeer, "auto");
      yield* sync.syncNow;

      expect(
        (yield* autoPeer.settings.getSettings).providerInstances[ProviderInstanceId.make("cursor")],
      ).toBeUndefined();

      const resolvedAuto = yield* links.resolve(autoDescriptor.environmentId);
      const directStatus = yield* HttpClient.execute(
        HttpClientRequest.post(`${autoPeer.url}/api/peer-link/provider-sync`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${resolvedAuto.token}` }),
          HttpClientRequest.setBody(
            HttpBody.text(JSON.stringify({ providers: [] }), "application/json"),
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

it.effect("skips older peers that do not advertise linkProviderSync", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const legacyPeer = yield* serveSpoke(oldSpoke);

      const hubSettingsLayer = ServerSettings.layerTest({
        providerInstances: {
          [ProviderInstanceId.make("cursor")]: {
            driver: ProviderDriverKind.make("cursor"),
            enabled: true,
          },
        },
      });
      const linking = yield* Layer.build(
        layerLinkingEnvironment(hub, undefined, undefined, hubSettingsLayer),
      );
      const links = Context.get(linking, PeerLinks.PeerLinks);
      const syncCtx = yield* PeerProviderSync.layer.pipe(
        Layer.provide(Layer.succeedContext(linking)),
        Layer.provide(FetchHttpClient.layer),
        Layer.build,
      );
      const sync = Context.get(syncCtx, PeerProviderSync.PeerProviderSync);

      yield* linkTo(links, legacyPeer, "full-access");
      yield* sync.syncNow;

      expect(
        (yield* legacyPeer.settings.getSettings).providerInstances[
          ProviderInstanceId.make("cursor")
        ],
      ).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
