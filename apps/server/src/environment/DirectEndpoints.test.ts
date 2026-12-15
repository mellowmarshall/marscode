import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import type * as NodeOS from "node:os";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it, vi } from "vite-plus/test";

let mockedNetworkInterfaces: (() => ReturnType<typeof NodeOS.networkInterfaces>) | undefined;
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    networkInterfaces: () => mockedNetworkInterfaces?.() ?? actual.networkInterfaces(),
  };
});

import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "./DirectEndpoints.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";
import { resolveBoundEndpoints } from "./DirectEndpoints.ts";

const INTERFACES: ReturnType<typeof NodeOS.networkInterfaces> = {
  lo0: [
    {
      address: "127.0.0.1",
      netmask: "255.0.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: true,
      cidr: "127.0.0.1/8",
    },
  ],
  en0: [
    {
      address: "192.168.1.10",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "aa:bb:cc:dd:ee:ff",
      internal: false,
      cidr: "192.168.1.10/24",
    },
    {
      address: "fe80::1",
      netmask: "ffff:ffff:ffff:ffff::",
      family: "IPv6",
      mac: "aa:bb:cc:dd:ee:ff",
      internal: false,
      cidr: "fe80::1/64",
      scopeid: 4,
    },
  ],
  en1: [
    {
      address: "203.0.113.20",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "aa:bb:cc:dd:ee:00",
      internal: false,
      cidr: "203.0.113.20/24",
    },
  ],
  utun4: [
    {
      address: "100.101.102.103",
      netmask: "255.255.255.255",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "100.101.102.103/32",
    },
    {
      address: "fd7a:115c:a1e0::1",
      netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      family: "IPv6",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "fd7a:115c:a1e0::1/128",
      scopeid: 0,
    },
  ],
};

const virtualInterface = (address: string, mac = "02:42:ac:11:00:01") => [
  {
    address,
    netmask: "255.255.0.0",
    family: "IPv4" as const,
    mac,
    internal: false,
    cidr: `${address}/16`,
  },
];

describe("resolveBoundEndpoints", () => {
  it("lists every external IPv4 address for a wildcard bind, tagging the tailnet one", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "0.0.0.0",
        port: 3773,
        interfaces: INTERFACES,
      }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
    ]);
  });

  it("skips container and VM networks, which only this machine reaches", () => {
    const interfaces = {
      ...INTERFACES,
      docker0: virtualInterface("172.17.0.1"),
      "br-3f2a1b4c5d6e": virtualInterface("172.18.0.1"),
      "br-lan": virtualInterface("192.168.10.20", "aa:bb:cc:dd:ee:20"),
      virbr0: virtualInterface("192.168.122.1"),
      "vEthernet (WSL)": virtualInterface("172.24.0.1"),
      bridge100: virtualInterface("192.168.64.1"),
      vmbr0: virtualInterface("192.168.1.20"),
      fhciowner: virtualInterface("10.221.0.1"),
    };
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "0.0.0.0",
        port: 3773,
        interfaces,
        isolatedBridges: new Set(["fhciowner"]),
      }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
      { kind: "lan", httpBaseUrl: "http://192.168.10.20:3773/" },
      { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773/" },
    ]);
  });

  it("skips Kubernetes service and Calico tunnel addresses, which no client reaches", () => {
    const interfaces = {
      ...INTERFACES,
      "kube-ipvs0": [...virtualInterface("10.233.0.1"), ...virtualInterface("10.233.0.3")],
      tunl0: virtualInterface("10.234.5.1", "00:00:00:00:00:00"),
    };
    expect(
      resolveBoundEndpoints({ platform: "linux", host: "0.0.0.0", port: 3773, interfaces }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
    ]);
  });

  it("never reports a public address, which would carry the credential over plain HTTP", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "203.0.113.20",
        port: 3773,
        interfaces: INTERFACES,
      }),
    ).toEqual([]);
  });

  it("reports only the tailnet address on a cloud VM, whose private network no client shares", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "0.0.0.0",
        port: 3773,
        interfaces: INTERFACES,
        onCloudVm: true,
      }),
    ).toEqual([{ kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" }]);
  });

  it("includes Tailscale IPv6 for IPv6 wildcard binds while skipping link-local IPv6", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "::",
        port: 3773,
        interfaces: INTERFACES,
      }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://[fd7a:115c:a1e0::1]:3773/" },
    ]);
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "[::]",
        port: 3773,
        interfaces: INTERFACES,
        onCloudVm: true,
      }),
    ).toEqual([
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://[fd7a:115c:a1e0::1]:3773/" },
    ]);
  });
});

const makeTailscaleLayer = (statusJson: string, onSpawn?: () => void) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => {
      onSpawn?.();
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(statusJson)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );

const TAILSCALE_STATUS_JSON = JSON.stringify({
  Self: { DNSName: "bb-1.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
});

const layerTailscaleUp = makeTailscaleLayer(TAILSCALE_STATUS_JSON);

const T3_DESCRIPTOR_BODY = JSON.stringify({
  environmentId: "serve-test",
  label: "Serve test",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
});

const serveProbeResponse = (request: HttpClientRequest.HttpClientRequest, status: number) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(status === 200 ? T3_DESCRIPTOR_BODY : null, { status }),
  );

const layerServeConfig = (host = "127.0.0.1", tailscaleServeEnabled = true) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      host,
      port: 3773,
      tailscaleServeEnabled,
      tailscaleServePort: 443,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-direct-" })),
    Layer.provide(NodeServices.layer),
    Layer.merge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("serve-test")),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  );

describe("DirectEndpoints Tailscale Serve", () => {
  effectIt.effect(
    "returns bound endpoints during validation and reuses only a completed Serve result",
    () =>
      Effect.gen(function* () {
        const status = yield* Ref.make(200);
        const finishProbe = yield* Deferred.make<void>();
        const probeStarted = yield* Deferred.make<void>();
        const revalidationStarted = yield* Deferred.make<void>();
        const finishRevalidation = yield* Deferred.make<void>();
        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("192.168.1.10"),
              NodeFileSystem.layer,
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Deferred.succeed(probeStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishProbe)),
                    Effect.andThen(Ref.get(status)),
                    Effect.tap((status) =>
                      status === 502
                        ? Deferred.succeed(revalidationStarted, undefined).pipe(
                            Effect.andThen(Deferred.await(finishRevalidation)),
                          )
                        : Effect.void,
                    ),
                    Effect.map((status) => serveProbeResponse(request, status)),
                  ),
                ),
              ),
            ),
          ),
        );
        const resolving = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(probeStarted);
        const bound = { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" };
        expect(yield* service.resolveAvailable()).toEqual([bound]);
        yield* Deferred.succeed(finishProbe, undefined);
        const validated = yield* Fiber.join(resolving);
        expect(validated).toEqual([
          bound,
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.resolveAvailable()).toEqual(validated);
        yield* Ref.set(status, 502);
        const revalidating = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(revalidationStarted);
        expect(yield* service.resolveAvailable()).toEqual(validated);
        yield* Deferred.succeed(finishRevalidation, undefined);
        expect(yield* Fiber.join(revalidating)).toEqual([bound]);
        expect(yield* service.resolveAvailable()).toEqual([bound]);
      }),
  );

  effectIt.effect(
    "keeps the newer interface capture when an older async bridge check completes last",
    () =>
      Effect.gen(function* () {
        const olderBridgeCheckStarted = yield* Deferred.make<void>();
        const finishOlderBridgeCheck = yield* Deferred.make<void>();
        const olderResolveBridgeStarted = yield* Deferred.make<void>();
        const finishOlderResolveBridge = yield* Deferred.make<void>();
        const lanOnly: ReturnType<typeof NodeOS.networkInterfaces> = {
          en0: INTERFACES.en0,
        };
        const lanPlusSecond: ReturnType<typeof NodeOS.networkInterfaces> = {
          en0: INTERFACES.en0,
          en2: virtualInterface("192.168.1.20", "aa:bb:cc:dd:ee:02"),
        };
        const lanPlusThird: ReturnType<typeof NodeOS.networkInterfaces> = {
          en0: INTERFACES.en0,
          en3: virtualInterface("192.168.1.30", "aa:bb:cc:dd:ee:03"),
        };
        let currentInterfaces = lanOnly;
        let en0Checks = 0;

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            mockedNetworkInterfaces = () => currentInterfaces;
          }),
          () =>
            Effect.sync(() => {
              mockedNetworkInterfaces = undefined;
            }),
        );

        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0"),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(
                FileSystem.FileSystem,
                FileSystem.makeNoop({
                  exists: (path) => {
                    if (path === "/sys/class/net/en0/bridge") {
                      en0Checks += 1;
                      if (en0Checks === 1) {
                        return Deferred.succeed(olderBridgeCheckStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishOlderBridgeCheck)),
                          Effect.as(false),
                        );
                      }
                      if (en0Checks === 3) {
                        return Deferred.succeed(olderResolveBridgeStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishOlderResolveBridge)),
                          Effect.as(false),
                        );
                      }
                    }
                    return Effect.succeed(false);
                  },
                }),
              ),
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
              ),
            ),
          ),
        );

        const expectedSecond = [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ];
        const expectedThird = [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "lan", httpBaseUrl: "http://192.168.1.30:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ];

        // Older resolveAvailable captures lanOnly, then blocks in async Linux bridge checks.
        const olderAvailable = yield* Effect.forkScoped(service.resolveAvailable());
        yield* Deferred.await(olderBridgeCheckStarted);

        // Newer resolve() captures lanPlusSecond after Serve succeeds and finishes first.
        currentInterfaces = lanPlusSecond;
        const newerResolved = yield* service.resolve();
        expect(newerResolved).toEqual(expectedSecond);

        // Older bridge check completes last and must not regress to the older capture.
        yield* Deferred.succeed(finishOlderBridgeCheck, undefined);
        expect(yield* Fiber.join(olderAvailable)).toEqual(expectedSecond);

        // Reverse direction: older resolve() blocks in bridge checks while a newer resolveAvailable()
        // captures lanPlusThird (dropping en2) and completes first.
        const olderResolve = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(olderResolveBridgeStarted);

        currentInterfaces = lanPlusThird;
        expect(yield* service.resolveAvailable()).toEqual(expectedThird);

        yield* Deferred.succeed(finishOlderResolveBridge, undefined);
        expect(yield* Fiber.join(olderResolve)).toEqual(expectedThird);
      }),
  );

  effectIt.effect(
    "advertises MagicDNS http endpoint for bound tailnet listeners even without Tailscale Serve",
    () =>
      Effect.gen(function* () {
        let currentInterfaces: ReturnType<typeof NodeOS.networkInterfaces> = INTERFACES;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            mockedNetworkInterfaces = () => currentInterfaces;
          }),
          () =>
            Effect.sync(() => {
              mockedNetworkInterfaces = undefined;
            }),
        );

        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", false),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 502))),
              ),
            ),
          ),
        );

        const expectedWithMagicDns = [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://bb-1.tail1234.ts.net:3773/" },
        ];
        expect(yield* service.resolve()).toEqual(expectedWithMagicDns);
        expect(yield* service.resolveAvailable()).toEqual(expectedWithMagicDns);

        // Once the tailnet interface disappears, resolveAvailable drops the cached MagicDNS URL.
        currentInterfaces = { en0: INTERFACES.en0 };
        expect(yield* service.resolveAvailable()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
        ]);
      }),
  );

  effectIt.effect(
    "lists Serve HTTPS ahead of MagicDNS http and keeps MagicDNS http if Serve is down",
    () =>
      Effect.gen(function* () {
        const probeStatus = yield* Ref.make(200);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            mockedNetworkInterfaces = () => INTERFACES;
          }),
          () =>
            Effect.sync(() => {
              mockedNetworkInterfaces = undefined;
            }),
        );

        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", true),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Ref.get(probeStatus).pipe(
                    Effect.map((status) => serveProbeResponse(request, status)),
                  ),
                ),
              ),
            ),
          ),
        );

        expect(yield* service.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
          { kind: "tailnet", httpBaseUrl: "http://bb-1.tail1234.ts.net:3773/" },
        ]);

        yield* Ref.set(probeStatus, 502);
        expect(yield* service.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://bb-1.tail1234.ts.net:3773/" },
        ]);
      }),
  );

  effectIt.effect(
    "skips MagicDNS http when Tailscale is stopped, non-ts.net, or no tailnet interface is bound",
    () =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            mockedNetworkInterfaces = () => INTERFACES;
          }),
          () =>
            Effect.sync(() => {
              mockedNetworkInterfaces = undefined;
            }),
        );

        const stopped = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", false),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
              makeTailscaleLayer(
                JSON.stringify({
                  BackendState: "Stopped",
                  Self: { DNSName: "bb-1.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
                }),
              ),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
              ),
            ),
          ),
        );
        expect(yield* stopped.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
        ]);

        const customDomain = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", true),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
              makeTailscaleLayer(
                JSON.stringify({
                  BackendState: "Running",
                  Self: { DNSName: "bb-1.headscale.example.com.", TailscaleIPs: ["100.64.1.2"] },
                }),
              ),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
              ),
            ),
          ),
        );
        expect(yield* customDomain.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.headscale.example.com/" },
        ]);

        let spawns = 0;
        mockedNetworkInterfaces = () => ({ en0: INTERFACES.en0 });
        const lanOnly = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", false),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
              makeTailscaleLayer(TAILSCALE_STATUS_JSON, () => {
                spawns += 1;
              }),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
              ),
            ),
          ),
        );
        expect(yield* lanOnly.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
        ]);
        expect(spawns).toBe(0);
      }),
  );

  effectIt.effect("coalesces concurrent Tailscale status reads into a single process spawn", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let spawns = 0;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          mockedNetworkInterfaces = () => INTERFACES;
        }),
        () =>
          Effect.sync(() => {
            mockedNetworkInterfaces = undefined;
          }),
      );

      const service = yield* DirectEndpoints.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            layerServeConfig("0.0.0.0", false),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => {
                spawns += 1;
                return Effect.succeed(
                  ChildProcessSpawner.makeHandle({
                    pid: ChildProcessSpawner.ProcessId(1),
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                    exitStatus: Effect.succeed({
                      _tag: "Exited",
                      code: ChildProcessSpawner.ExitCode(0),
                    }),
                    isRunning: Effect.succeed(false),
                    kill: () => Effect.void,
                    unref: Effect.succeed(Effect.void),
                    stdin: Sink.drain,
                    stdout: Stream.fromEffect(
                      Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.as(new TextEncoder().encode(TAILSCALE_STATUS_JSON)),
                      ),
                    ),
                    stderr: Stream.empty,
                    all: Stream.empty,
                    getInputFd: () => Sink.drain,
                    getOutputFd: () => Stream.empty,
                  }),
                );
              }),
            ),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
            ),
          ),
        ),
      );

      const fibers = yield* Effect.forEach([1, 2, 3, 4, 5], () =>
        Effect.forkScoped(service.resolve()),
      );
      yield* Deferred.await(started);
      yield* Deferred.succeed(release, undefined);
      const results = yield* Effect.forEach(fibers, Fiber.join);
      expect(spawns).toBe(1);
      for (const endpoints of results) {
        expect(endpoints).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://bb-1.tail1234.ts.net:3773/" },
        ]);
      }
    }),
  );

  effectIt.effect(
    "keeps MagicDNS http and clears Serve HTTPS when the Serve probe times out after status succeeds",
    () =>
      Effect.gen(function* () {
        const probeStarted = yield* Deferred.make<void>();
        const hang = yield* Ref.make(false);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            mockedNetworkInterfaces = () => INTERFACES;
          }),
          () =>
            Effect.sync(() => {
              mockedNetworkInterfaces = undefined;
            }),
        );

        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", true),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Ref.get(hang).pipe(
                    Effect.flatMap((shouldHang) =>
                      shouldHang
                        ? Deferred.succeed(probeStarted, undefined).pipe(
                            Effect.andThen(Effect.never),
                          )
                        : Effect.succeed(serveProbeResponse(request, 200)),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );

        expect(yield* service.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
          { kind: "tailnet", httpBaseUrl: "http://bb-1.tail1234.ts.net:3773/" },
        ]);

        yield* Ref.set(hang, true);
        const revalidating = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(probeStarted);
        yield* TestClock.adjust(Duration.seconds(4));
        expect(yield* Fiber.join(revalidating)).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://bb-1.tail1234.ts.net:3773/" },
        ]);
      }),
  );
});
