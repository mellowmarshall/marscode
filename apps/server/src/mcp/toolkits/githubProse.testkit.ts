// oxlint-disable effecttsgo/node-builtin-import -- Writes a neutral temp denylist the §16 scan reads from disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SourceControlProviderError,
  type SourceControlProviderKind,
  type SourceControlRepositoryVisibility,
} from "@t3tools/contracts/sourceControl";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fakeSourceControlProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as RepositoryVisibility from "../../sourceControl/RepositoryVisibility.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as McpGitHubProse from "./githubProse.ts";

export interface GitHubBoundary {
  /** Visibility the forge reports per lowercase `owner/name`. */
  readonly visibility?: Readonly<Record<string, SourceControlRepositoryVisibility>>;
  /** Default for any repo not listed; private keeps the titled stamp of older tests. */
  readonly fallback?: SourceControlRepositoryVisibility | null;
  readonly reads?: Array<string>;
  readonly env?: NodeJS.ProcessEnv;
  readonly exceptionsPaths?: ReadonlyArray<string>;
}

/**
 * The real prose choke and visibility service, stubbed only where the forge answers: each
 * provider's `getRepositoryVisibility`.
 */
export const layer = (boundary: GitHubBoundary = {}) => {
  const provider = (kind: SourceControlProviderKind) =>
    fakeSourceControlProvider(kind, {
      getRepositoryVisibility: ({ cwd, repository }) => {
        boundary.reads?.push(repository.toLowerCase());
        const answer =
          boundary.visibility?.[repository.toLowerCase()] ??
          (boundary.fallback === undefined ? "private" : boundary.fallback);
        return answer === null
          ? Effect.fail(
              new SourceControlProviderError({
                provider: kind,
                operation: "getRepositoryVisibility",
                cwd,
                detail: "unreachable",
              }),
            )
          : Effect.succeed(answer);
      },
    });
  const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const serverConfigLayer = ServerConfig.layerTest("/workspace/project", {
    prefix: "mcp-prose-test-",
  }).pipe(Layer.provide(nodeLayer));
  const registryLayer = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    Effect.map(SourceControlProviderRegistry.makeWithProviders([]), (real) =>
      SourceControlProviderRegistry.SourceControlProviderRegistry.of({
        ...real,
        resolveLink: () => Effect.undefined,
        get: (kind) => Effect.succeed(provider(kind)),
      }),
    ),
  ).pipe(
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provide(TestSourceControlHost.layer()),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(serverConfigLayer),
    Layer.provide(nodeLayer),
  );
  return Layer.mergeAll(
    McpGitHubProse.makeLayer({
      exceptionsPaths: boundary.exceptionsPaths,
      allowDenylistEnvOverride: true,
    }).pipe(
      Layer.provide(RepositoryVisibility.layer),
      Layer.provide(Layer.mergeAll(registryLayer, serverConfigLayer)),
    ),
    Layer.succeed(HostProcess.Environment, boundary.env ?? { HOME: "/home/dev" }),
  );
};

/** A 0600 denylist with neutral patterns, removed when the test's scope closes. */
export const tempDenylist = (text: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcp-prose-"));
      const path = NodePath.join(dir, "public-hygiene.denylist");
      NodeFS.writeFileSync(path, text, { mode: 0o600 });
      return { dir, path };
    }),
    ({ dir }) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  ).pipe(Effect.map(({ path }) => path));
