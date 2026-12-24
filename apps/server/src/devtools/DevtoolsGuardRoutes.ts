// oxlint-disable effecttsgo/node-builtin-import -- Extracts registered repo basenames for exception toggles.
import * as NodePath from "node:path";

import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { normalizeExceptions, PLAYBOOK_EXCEPTION_SECTIONS } from "@t3tools/playbook/bypass";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SecurityModalEvents from "../persistence/SecurityModalEvents.ts";
import { buildSecurityModalRollup } from "../persistence/SecurityModalRollup.ts";
import { validateExceptionToggleInput } from "./GuardExceptionsFile.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";

export interface GuardRouteHelpers {
  readonly jsonResponse: (body: unknown, status?: number) => HttpServerResponse.HttpServerResponse;
  readonly readJsonBody: Effect.Effect<
    | { readonly ok: true; readonly value: Record<string, unknown>; readonly raw?: string }
    | { readonly ok: false; readonly error: string; readonly status: number },
    never,
    HttpServerRequest.HttpServerRequest
  >;
  readonly session: {
    readonly method: string;
    readonly subject: string;
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  };
}

export function isGuardPrivilegedRoute(method: "GET" | "POST", subPath: string): boolean {
  return (
    subPath === "/guards/grants" ||
    subPath === "/guards/modal-stats" ||
    subPath === "/guards/deploy-auto" ||
    (method === "POST" && subPath === "/guards/exceptions") ||
    (method === "POST" && /^\/guards\/grants\/[^/?#]+\/revoke$/.test(subPath))
  );
}

const PROJECT_SHELLS_CACHE_TTL_MS = 15_000;
const projectRepoBasenamesCache = new WeakMap<
  ProjectStore.ProjectStoreV2["Service"],
  { readonly atMs: number; readonly basenames: ReadonlyArray<string> }
>();

function isRefreshRequest(url: URL): boolean {
  const refresh = url.searchParams.get("refresh");
  return url.searchParams.has("_r") || refresh === "1" || refresh === "true";
}

const collectKnownRepos = Effect.fn("DevtoolsGuardRoutes.collectKnownRepos")(function* (
  entries: unknown,
  broker: GuardGrantBroker,
  force = false,
) {
  const byLower = new Map<string, string>();
  if (entries && typeof entries === "object" && !Array.isArray(entries)) {
    const repos = (entries as { readonly repos?: unknown }).repos;
    if (repos && typeof repos === "object" && !Array.isArray(repos)) {
      for (const key of Object.keys(repos)) {
        const trimmed = key.trim();
        if (trimmed) byLower.set(trimmed.toLowerCase(), trimmed);
      }
    }
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const playbookRepos = broker.listPlaybookRepos(nowMs, force);
  for (const repo of playbookRepos) {
    const lower = repo.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, repo);
  }
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  if (Option.isSome(projectStoreOpt)) {
    const store = projectStoreOpt.value;
    const cached = projectRepoBasenamesCache.get(store);
    let basenames: ReadonlyArray<string>;
    if (!force && cached && nowMs - cached.atMs < PROJECT_SHELLS_CACHE_TTL_MS) {
      basenames = cached.basenames;
    } else {
      const shellsRes = yield* store.listShells().pipe(Effect.result);
      if (shellsRes._tag === "Success") {
        const next: string[] = [];
        for (const shell of shellsRes.success) {
          const base = NodePath.basename(shell.workspaceRoot).trim();
          if (base && base !== "." && base !== "/") next.push(base);
        }
        basenames = next;
        projectRepoBasenamesCache.set(store, { atMs: nowMs, basenames });
      } else {
        basenames = cached?.basenames ?? [];
      }
    }
    for (const base of basenames) {
      const lower = base.toLowerCase();
      if (!byLower.has(lower)) {
        byLower.set(lower, base);
      }
    }
  }
  const knownRepos = Array.from(byLower.values()).toSorted((a, b) => {
    if (a === "*") return -1;
    if (b === "*") return 1;
    return a.localeCompare(b);
  });
  return { knownRepos, playbookRepos };
});

export const handleGuardRoute = Effect.fn("DevtoolsGuardRoutes.handle")(function* (
  method: "GET" | "POST",
  subPath: string,
  url: URL,
  broker: GuardGrantBroker,
  helpers: GuardRouteHelpers,
) {
  if (method === "GET" && subPath === "/guards/grants") {
    const force = isRefreshRequest(url);
    const grants = yield* Effect.promise(() => broker.listActiveGrants({ force }));
    return helpers.jsonResponse({
      listening: broker.listening,
      grants,
    });
  }

  if (method === "GET" && subPath === "/guards/modal-stats") {
    const rawHours = url.searchParams.get("windowHours");
    const parsedHours = rawHours !== null && rawHours.trim() !== "" ? Number(rawHours) : 168;
    const windowHours =
      Number.isFinite(parsedHours) && parsedHours >= 0 ? Math.floor(parsedHours) : 168;
    const repoOpt = yield* Effect.serviceOption(SecurityModalEvents.SecurityModalEventsRepository);
    if (Option.isNone(repoOpt)) {
      const nowMs = yield* Clock.currentTimeMillis;
      return helpers.jsonResponse(
        buildSecurityModalRollup({
          events: [],
          windowHours,
          generatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        }),
      );
    }
    return yield* repoOpt.value.getRollup({ windowHours }).pipe(
      Effect.match({
        onFailure: () => helpers.jsonResponse({ error: "Failed to load modal statistics" }, 500),
        onSuccess: (rollup) => helpers.jsonResponse(rollup),
      }),
    );
  }

  const revokeMatch = /^\/guards\/grants\/([^/?#]+)\/revoke$/.exec(subPath);
  if (method === "POST" && revokeMatch?.[1]) {
    const grantId = decodeURIComponent(revokeMatch[1]);
    const revoked = yield* Effect.promise(() =>
      broker.revokeGrant(grantId, `${helpers.session.method}:${helpers.session.subject}`),
    );
    if (!revoked) {
      return helpers.jsonResponse({ error: "Active grant not found or already revoked" }, 404);
    }
    return helpers.jsonResponse({ ok: true, grantId, revoked: true });
  }

  if (method === "GET" && subPath === "/guards/audit") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const force = isRefreshRequest(url);
    const { entries, stats } = yield* Effect.promise(() =>
      broker.readCombinedAuditWithStats(Number.isFinite(limit) ? limit : 50, undefined, { force }),
    );
    return helpers.jsonResponse({ entries, stats });
  }

  if (method === "GET" && subPath === "/guards/exceptions") {
    const force = isRefreshRequest(url);
    const raw = broker.readExceptions({ force });
    const { knownRepos, playbookRepos } = yield* collectKnownRepos(raw.entries, broker, force);
    return helpers.jsonResponse({
      ...raw,
      waivers: normalizeExceptions(raw),
      sections: PLAYBOOK_EXCEPTION_SECTIONS,
      knownRepos,
      playbookRepos,
    });
  }

  if (method === "POST" && subPath === "/guards/exceptions") {
    const parsed = yield* helpers.readJsonBody;
    if (!parsed.ok) return helpers.jsonResponse({ error: parsed.error }, parsed.status);
    const validated = validateExceptionToggleInput(parsed.value);
    if (!validated.ok) return helpers.jsonResponse({ error: validated.error }, 400);
    const writeRes = broker.toggleException(validated.value);
    if (!writeRes.ok) {
      return helpers.jsonResponse({ error: writeRes.error }, writeRes.status);
    }
    const { knownRepos, playbookRepos } = yield* collectKnownRepos(writeRes.entries, broker);
    return helpers.jsonResponse({
      ok: true,
      path: writeRes.path,
      entries: writeRes.entries,
      waivers: normalizeExceptions(writeRes.entries),
      sections: PLAYBOOK_EXCEPTION_SECTIONS,
      knownRepos,
      playbookRepos,
    });
  }

  if (method === "GET" && subPath === "/guards/deploy-auto") {
    return helpers.jsonResponse(broker.readDeployAuto());
  }

  if (method === "POST" && subPath === "/guards/deploy-auto") {
    const parsed = yield* helpers.readJsonBody;
    if (!parsed.ok) return helpers.jsonResponse({ error: parsed.error }, parsed.status);
    const res = broker.setDeployAuto({
      repo: parsed.value.repo,
      env: parsed.value.env,
      enabled: parsed.value.enabled,
      actor: `${helpers.session.method}:${helpers.session.subject}`,
    });
    if (!res.ok) return helpers.jsonResponse({ error: res.error }, res.status);
    return helpers.jsonResponse({
      ok: true,
      ...broker.readDeployAuto(),
    });
  }

  return null;
});
