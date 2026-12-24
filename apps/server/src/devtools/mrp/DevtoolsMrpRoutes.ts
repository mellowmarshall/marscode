// `/api/devtools/mrp/*` JSON routes and SSE stream factory for live training-run graphs.
import { DEFAULT_PLUGINS_SETTINGS } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerSettingsSvc from "../../serverSettings.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import { jsonResponse } from "../DevtoolsHttpContext.ts";
import { discoverWorkspaceCards, readRunCards } from "./MrpCardsReader.ts";
import {
  buildRunMetricsResponse,
  createMrpRunEventStream,
  createMrpRunsEventStream,
} from "./MrpEventStream.ts";
import {
  clampPollIntervalMs,
  findRunById,
  listRunSummariesCached,
  resolveMrpRoots,
  type MrpRootConfig,
} from "./MrpRunDiscovery.ts";
import {
  MRP_DEFAULT_MAX_POINTS,
  MRP_MAX_POINTS_LIMIT,
  MRP_RUN_ID_RE,
  type MrpRunsResponse,
} from "./MrpTypes.ts";

export const MRP_EVENTS_PATH = "/mrp/events";

const readMrpConfig = Effect.fn("DevtoolsMrpRoutes.readConfig")(function* () {
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
  const fallback = DEFAULT_PLUGINS_SETTINGS.mrp;
  if (Option.isNone(settingsOpt)) return fallback satisfies MrpRootConfig;
  const settings = yield* settingsOpt.value.getSettings.pipe(Effect.option);
  return Option.isSome(settings) ? settings.value.plugins.mrp : fallback;
});

function allRoots(
  config: Pick<MrpRootConfig, "runRoots">,
  workspace: string | null,
): ReadonlyArray<string> {
  const { configuredRoots, envRoots } = resolveMrpRoots(config);
  return [...new Set([...(workspace ? [workspace] : []), ...configuredRoots, ...envRoots])];
}

type WorkspaceResult =
  | { readonly ok: true; readonly workspace: string | null }
  | { readonly ok: false; readonly response: ReturnType<typeof jsonResponse> };

/** Validates the optional `?workspace=` against registered T3 workspaces (503 when unavailable, 403 when unknown). */
const resolveWorkspace = Effect.fn("DevtoolsMrpRoutes.resolveWorkspace")(function* (url: URL) {
  const raw = url.searchParams.get("workspace");
  if (raw === null || raw.trim() === "") return { ok: true, workspace: null } as WorkspaceResult;
  const pathSvc = yield* Path.Path;
  if (raw.includes("\0") || !pathSvc.isAbsolute(raw)) {
    return {
      ok: false,
      response: jsonResponse({ error: "workspace must be an absolute path" }, 400),
    } as WorkspaceResult;
  }
  const known = yield* Effect.serviceOption(KnownWorkspaces.KnownWorkspaces);
  if (Option.isNone(known)) {
    return {
      ok: false,
      response: jsonResponse({ error: "Workspace validation unavailable" }, 503),
    } as WorkspaceResult;
  }
  const workspace = pathSvc.resolve(raw);
  const allowed = yield* known.value.assertContains(workspace).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  return (
    allowed
      ? { ok: true, workspace }
      : { ok: false, response: jsonResponse({ error: "Not a registered T3 workspace" }, 403) }
  ) as WorkspaceResult;
});

function parseMaxPoints(raw: string | null): number {
  if (raw === null || raw.trim() === "") return MRP_DEFAULT_MAX_POINTS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return MRP_DEFAULT_MAX_POINTS;
  return Math.min(MRP_MAX_POINTS_LIMIT, Math.max(10, Math.floor(n)));
}

function decodeRunIdParam(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return MRP_RUN_ID_RE.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export const handleMrpRoute = Effect.fn("DevtoolsMrpRoutes.handle")(function* (input: {
  readonly method: "GET" | "POST";
  readonly subPath: string;
  readonly url: URL;
}) {
  const { method, subPath, url } = input;
  if (subPath !== "/mrp" && !subPath.startsWith("/mrp/")) return null;
  if (method !== "GET") return jsonResponse({ error: "Method Not Allowed" }, 405);
  const config = yield* readMrpConfig();
  const scope = yield* resolveWorkspace(url);
  if (!scope.ok) return scope.response;
  const { workspace } = scope;
  const roots = allRoots(config, workspace);

  if (subPath === "/mrp/runs") {
    const { configuredRoots, envRoots } = resolveMrpRoots(config);
    const runs = yield* Effect.promise(() => listRunSummariesCached(roots, workspace));
    const body: MrpRunsResponse = { runs, configuredRoots, envRoots };
    return jsonResponse(body);
  }

  if (subPath === "/mrp/cards") {
    return jsonResponse(yield* Effect.promise(() => discoverWorkspaceCards(roots, workspace)));
  }

  const cardsMatch = /^\/mrp\/runs\/([^/?#]+)\/cards$/.exec(subPath);
  if (cardsMatch?.[1]) {
    const runId = decodeRunIdParam(cardsMatch[1]);
    if (runId === null) return jsonResponse({ error: "Invalid run id" }, 400);
    const entry = yield* Effect.promise(() => findRunById(roots, runId, workspace));
    if (entry === null) return jsonResponse({ error: "Run not found" }, 404);
    return jsonResponse(yield* Effect.promise(() => readRunCards(entry)));
  }

  const metricsMatch = /^\/mrp\/runs\/([^/?#]+)\/metrics$/.exec(subPath);
  if (metricsMatch?.[1]) {
    const runId = decodeRunIdParam(metricsMatch[1]);
    if (runId === null) return jsonResponse({ error: "Invalid run id" }, 400);
    const maxPoints = parseMaxPoints(url.searchParams.get("maxPoints"));
    const entry = yield* Effect.promise(() => findRunById(roots, runId, workspace));
    if (entry === null) return jsonResponse({ error: "Run not found" }, 404);
    const res = yield* Effect.promise(() => buildRunMetricsResponse(entry, maxPoints));
    if (res === null) return jsonResponse({ error: "Run not found" }, 404);
    return jsonResponse(res);
  }

  return jsonResponse({ error: "Not Found" }, 404);
});

/**
 * Resolves the SSE stream factory for `/mrp/events`. Returns a 4xx/503 response when
 * `workspace` is refused or the `runId` query parameter is invalid or names an unknown run.
 */
export const resolveMrpEventStream = Effect.fn("DevtoolsMrpRoutes.resolveEventStream")(function* (
  url: URL,
) {
  const config = yield* readMrpConfig();
  const scope = yield* resolveWorkspace(url);
  if (!scope.ok) return { ok: false as const, response: scope.response };
  const { workspace } = scope;
  const pollIntervalMs = clampPollIntervalMs(config.pollIntervalMs);
  const roots = allRoots(config, workspace);
  const rawRunId = url.searchParams.get("runId");
  if (rawRunId === null || rawRunId === "") {
    const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const getRoots = () => {
      if (Option.isNone(settingsOpt))
        return Promise.resolve(allRoots(DEFAULT_PLUGINS_SETTINGS.mrp, workspace));
      return runPromise(
        settingsOpt.value.getSettings.pipe(
          Effect.option,
          Effect.map((opt) =>
            allRoots(
              Option.isSome(opt) ? opt.value.plugins.mrp : DEFAULT_PLUGINS_SETTINGS.mrp,
              workspace,
            ),
          ),
        ),
      );
    };
    return {
      ok: true as const,
      makeStream: (signal: AbortSignal) =>
        createMrpRunsEventStream(signal, { getRoots, workspace, pollIntervalMs }),
    };
  }
  const runId = decodeRunIdParam(rawRunId);
  if (runId === null) {
    return { ok: false as const, response: jsonResponse({ error: "Invalid run id" }, 400) };
  }
  const entry = yield* Effect.promise(() => findRunById(roots, runId, workspace));
  if (entry === null) {
    return { ok: false as const, response: jsonResponse({ error: "Run not found" }, 404) };
  }
  const maxPoints = parseMaxPoints(url.searchParams.get("maxPoints"));
  return {
    ok: true as const,
    makeStream: (signal: AbortSignal) =>
      createMrpRunEventStream(signal, { entry, pollIntervalMs, maxPoints }),
  };
});
