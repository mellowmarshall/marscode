/**
 * Authenticated HTTP and SSE client for `/api/devtools/*` across local and linked environments.
 * JSON calls use cookie / Bearer / DPoP headers; only EventSource streams use media wsTicket.
 */
import { useAtomValue } from "@effect/atom-react";
import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import type { PreparedHttpAuthorization } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import { buildEnvironmentAuthHeaders } from "@t3tools/client-runtime/state/environmentHttpAuth";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { m } from "~/i18n/messages";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "../state/session";
import {
  parseDevtoolsErrorCode,
  type DevtoolsErrorCode,
  type DevtoolsServiceHealth,
} from "./devtoolsState";

const DEVTOOLS_BASE_PATH = "/api/devtools";
const ACCESS_RETRY_INTERVAL_MS = 10_000;

export interface DevtoolsCapabilities {
  readonly host: string;
  readonly platform: string;
  readonly guardBrokerListening: boolean;
  readonly canApproveGuards?: boolean;
  readonly canReadDiagnostics?: boolean;
  readonly canOperateTerminal?: boolean;
  readonly devdeckReachable?: boolean;
  readonly devdeckPassiveSupported?: boolean;
  readonly multiplexedEvents?: boolean;
  readonly tools: {
    readonly devdeck: boolean;
    readonly shipQueue: boolean;
    readonly playbook: boolean;
    readonly reaper: boolean;
  };
  readonly services?: DevtoolsServiceHealth;
}

export function hasConnectedEnvironment(environmentId: EnvironmentId): boolean {
  try {
    return Option.isSome(
      appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
  } catch {
    return false;
  }
}

export function subscribeEnvironmentConnected(
  environmentId: EnvironmentId,
  listener: (connected: boolean) => void,
): () => void {
  try {
    let prev = hasConnectedEnvironment(environmentId);
    return appAtomRegistry.subscribe(
      environmentSession.preparedConnectionValueAtom(environmentId),
      (prepared) => {
        const next = Option.isSome(prepared);
        if (next === prev) return;
        prev = next;
        listener(next);
      },
    );
  } catch {
    return () => {};
  }
}

const devtoolsStreamAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveDeviceHubAccess({ prepared, hubBasePath: DEVTOOLS_BASE_PATH });
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`devtools-stream-access:${environmentId}`)),
);

const retryingDevtoolsStreamAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const access = devtoolsStreamAccessAtom(environmentId);
    const result = get(access);
    if (AsyncResult.isFailure(result)) {
      const timer = setTimeout(() => get.refresh(access), ACCESS_RETRY_INTERVAL_MS);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return result;
  }),
);

const EMPTY_ACCESS_ATOM = Atom.make(AsyncResult.initial<DeviceHubAccess, never>()).pipe(
  Atom.withLabel("devtools-stream-access:empty"),
);

export function useDevtoolsStreamAccess(
  environmentId: EnvironmentId | null,
): DeviceHubAccess | null {
  const result = useAtomValue(
    environmentId === null ? EMPTY_ACCESS_ATOM : retryingDevtoolsStreamAccessAtom(environmentId),
  );
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export function refreshDevtoolsStreamAccess(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(devtoolsStreamAccessAtom(environmentId));
}

export function resolveDevtoolsStreamAccessAsync(
  environmentId: EnvironmentId,
): Promise<DeviceHubAccess | null> {
  if (!hasConnectedEnvironment(environmentId)) {
    return Promise.resolve(null);
  }
  const atom = devtoolsStreamAccessAtom(environmentId);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null as DeviceHubAccess | null),
    ),
  );
}

export function buildDevtoolsStreamUrl(
  access: DeviceHubAccess,
  subPath: string,
  extraQuery?: Readonly<Record<string, string>>,
): string {
  const cleanSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  const baseUrl = `${access.httpBase}${cleanSub}`;
  const mergedQuery: Record<string, string> = {
    ...extraQuery,
    ...access.query,
  };
  return withDeviceHubQuery(baseUrl, { ...access, query: mergedQuery });
}

export interface DevtoolsFetchResult<T> {
  readonly ok: boolean;
  readonly status: number;
  readonly data: T | null;
  readonly error?: string | undefined;
  readonly errorCode?: DevtoolsErrorCode | undefined;
}

function appendQueryToUrl(base: string, query?: Readonly<Record<string, string>>): string {
  if (!query) return base;
  const entries = Object.entries(query);
  if (entries.length === 0) return base;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${new URLSearchParams(entries).toString()}`;
}

async function resolveHttpRequestAuth(
  environmentId: EnvironmentId,
  method: "GET" | "POST",
  subPath: string,
  query?: Readonly<Record<string, string>>,
  rejectedAccessToken?: string,
  signal?: AbortSignal,
): Promise<{
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly credentials: RequestCredentials;
  readonly usedDpopAccessToken?: string;
} | null> {
  if (signal?.aborted) return null;
  const prepared = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  if (!prepared) return null;

  const cleanSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  let httpBaseUrl = prepared.httpBaseUrl;
  let effectiveAuth: PreparedHttpAuthorization | null = prepared.httpAuthorization;

  if (effectiveAuth === null || effectiveAuth._tag === "Bearer") {
    const finalUrl = appendQueryToUrl(
      `${httpBaseUrl.replace(/\/+$/, "")}${DEVTOOLS_BASE_PATH}${cleanSub}`,
      query,
    );
    const authHeaders = await Effect.runPromise(
      buildEnvironmentAuthHeaders(effectiveAuth, method, finalUrl, Option.none()).pipe(
        Effect.orElseSucceed(() => null),
      ),
    );
    if (!authHeaders) return null;
    const headers: Record<string, string> = {};
    if (authHeaders.authorization) headers.authorization = authHeaders.authorization;
    if (authHeaders.dpop) headers.dpop = authHeaders.dpop;
    return {
      url: finalUrl,
      headers,
      credentials: effectiveAuth === null ? "include" : "omit",
    };
  }

  // Always obtain the current/renewed DPoP credential from RemoteEnvironmentAuthorization
  // and build headers via T3's shared buildEnvironmentAuthHeaders helper.
  const dpopAuth = effectiveAuth;
  const dpopEffect = AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
    Effect.flatMap((context) =>
      Effect.gen(function* () {
        let activeAuth: Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }> = dpopAuth;
        const remoteOpt = yield* Effect.serviceOption(RemoteEnvironmentAuthorization);
        if (Option.isSome(remoteOpt)) {
          if (dpopAuth.directConnection !== undefined) {
            activeAuth = yield* remoteOpt.value.authorizeDirectDpopHttp(
              dpopAuth.directConnection,
              rejectedAccessToken,
            );
          } else {
            const renewed = yield* remoteOpt.value.authorizeDpopHttp({
              expectedEnvironmentId: prepared.environmentId,
              ...(rejectedAccessToken !== undefined ? { rejectedAccessToken } : {}),
            });
            if (prepared.target._tag === "RelayConnectionTarget") {
              httpBaseUrl = renewed.httpBaseUrl;
            }
            activeAuth = renewed.httpAuthorization;
          }
        }
        const finalUrl = appendQueryToUrl(
          `${httpBaseUrl.replace(/\/+$/, "")}${DEVTOOLS_BASE_PATH}${cleanSub}`,
          query,
        );
        const signerOpt = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
        const authHeaders = yield* buildEnvironmentAuthHeaders(
          activeAuth,
          method,
          finalUrl,
          signerOpt,
        );
        const headers: Record<string, string> = {};
        if (authHeaders.authorization) headers.authorization = authHeaders.authorization;
        if (authHeaders.dpop) headers.dpop = authHeaders.dpop;
        return {
          url: finalUrl,
          headers,
          credentials: "omit" as RequestCredentials,
          usedDpopAccessToken: activeAuth.accessToken,
        };
      }).pipe(Effect.provide(context)),
    ),
    Effect.orElseSucceed(() => null),
  );
  try {
    return await Effect.runPromise(dpopEffect, signal ? { signal } : undefined);
  } catch {
    return null;
  }
}

export async function fetchDevtoolsJson<T>(
  environmentId: EnvironmentId,
  subPath: string,
  options: {
    readonly method?: "GET" | "POST" | undefined;
    readonly body?: unknown;
    readonly query?: Readonly<Record<string, string>> | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<DevtoolsFetchResult<T>> {
  const method = options.method ?? "GET";
  if (!hasConnectedEnvironment(environmentId)) {
    return { ok: false, status: 0, data: null, error: m(msg("Environment not connected")) };
  }

  const perform = async (
    rejectedAccessToken?: string,
  ): Promise<DevtoolsFetchResult<T> & { readonly usedDpopAccessToken?: string }> => {
    const reqAuth = await resolveHttpRequestAuth(
      environmentId,
      method,
      subPath,
      options.query,
      rejectedAccessToken,
      options.signal,
    );
    if (!reqAuth) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: options.signal?.aborted
          ? m(msg("Request aborted"))
          : m(msg("Environment authorization unavailable")),
      };
    }
    const headers: Record<string, string> = {
      accept: "application/json",
      ...reqAuth.headers,
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    };
    const init: RequestInit = {
      method,
      credentials: reqAuth.credentials,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    };
    try {
      const res = await fetch(reqAuth.url, init);
      const contentType = res.headers.get("content-type") ?? "";
      const text = await res.text();
      // An older bundled T3 server falls back to serving index.html with HTTP 200 on unknown /api/devtools/* routes.
      if (res.ok && !contentType.toLowerCase().includes("application/json")) {
        return {
          ok: false,
          status: 404,
          data: null,
          error: m(msg("Devtools API is not supported on this host")),
          ...(reqAuth.usedDpopAccessToken
            ? { usedDpopAccessToken: reqAuth.usedDpopAccessToken }
            : {}),
        };
      }
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          parsed = null;
        }
      }
      if (!res.ok) {
        const errMsg =
          parsed && typeof parsed === "object" && "error" in parsed
            ? String((parsed as { error: unknown }).error)
            : `HTTP ${res.status}`;
        const rawCode =
          parsed && typeof parsed === "object" && "code" in parsed
            ? (parsed as { code?: unknown }).code
            : parsed && typeof parsed === "object" && "errorCode" in parsed
              ? (parsed as { errorCode?: unknown }).errorCode
              : undefined;
        const errorCode = parseDevtoolsErrorCode(rawCode);
        return {
          ok: false,
          status: res.status,
          data: (parsed as T) ?? null,
          error: errMsg,
          ...(errorCode ? { errorCode } : {}),
          ...(reqAuth.usedDpopAccessToken
            ? { usedDpopAccessToken: reqAuth.usedDpopAccessToken }
            : {}),
        };
      }
      return {
        ok: true,
        status: res.status,
        data: parsed as T,
        ...(reqAuth.usedDpopAccessToken
          ? { usedDpopAccessToken: reqAuth.usedDpopAccessToken }
          : {}),
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: err instanceof Error ? err.message : String(err),
        ...(reqAuth.usedDpopAccessToken
          ? { usedDpopAccessToken: reqAuth.usedDpopAccessToken }
          : {}),
      };
    }
  };

  const first = await perform();
  if (first.status === 401 && !options.signal?.aborted) {
    refreshDevtoolsStreamAccess(environmentId);
    return await perform(first.usedDpopAccessToken);
  }
  return first;
}

export interface DevdeckActionStatus {
  readonly id?: string;
  readonly state?: string;
  readonly message?: string;
}

/**
 * POST a DevDeck action and, when HTTP 202 returns an `action_id`, poll `/devdeck/actions/:id`
 * until terminal (`ok` or `failed`) with bounded per-poll timeouts and transient-error tolerance.
 */
export async function runTrackedDevdeckAction(
  environmentId: EnvironmentId,
  devdeckPath: string,
  body?: unknown,
): Promise<{ readonly ok: boolean; readonly error?: string; readonly message?: string }> {
  const res = await fetchDevtoolsJson<{ action_id?: string; error?: string }>(
    environmentId,
    `/devdeck${devdeckPath}`,
    {
      method: "POST",
      ...(body !== undefined ? { body } : {}),
    },
  );
  if (!res.ok) {
    return { ok: false, error: res.data?.error ?? res.error ?? m(msg("DevDeck action failed")) };
  }
  const actionId = res.data?.action_id;
  if (!actionId) {
    return { ok: true };
  }
  const isSlowOp = devdeckPath === "/hosts/check" || devdeckPath.endsWith("/provision");
  const maxWaitMs = isSlowOp ? 600_000 : 30_000;
  const startedAt = Date.now();
  const deadline = startedAt + maxWaitMs;
  let consecutiveFailures = 0;

  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const intervalMs = Math.min(remainingMs, Date.now() - startedAt < 5_000 ? 250 : 1_500);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));

    const pollRemaining = deadline - Date.now();
    if (pollRemaining <= 0) break;
    const controller = new AbortController();
    const pollTimeout = setTimeout(() => controller.abort(), Math.min(8_000, pollRemaining));
    let poll: DevtoolsFetchResult<DevdeckActionStatus>;
    try {
      poll = await fetchDevtoolsJson<DevdeckActionStatus>(
        environmentId,
        `/devdeck/actions/${encodeURIComponent(actionId)}`,
        { signal: controller.signal },
      );
    } finally {
      clearTimeout(pollTimeout);
    }

    if (!poll.ok) {
      if (poll.status === 404 || poll.status === 401 || poll.status === 403) {
        return { ok: false, error: poll.error ?? m(msg("Failed to check action status")) };
      }
      consecutiveFailures += 1;
      if (consecutiveFailures >= 3) {
        return { ok: false, error: poll.error ?? m(msg("Failed to check action status")) };
      }
      continue;
    }
    consecutiveFailures = 0;
    const state = poll.data?.state;
    if (state === "ok") {
      return { ok: true, ...(poll.data?.message ? { message: poll.data.message } : {}) };
    }
    if (state === "failed") {
      return {
        ok: false,
        error: poll.data?.message || m(msg("DevDeck action failed")),
      };
    }
  }
  return { ok: false, error: m(msg("Timed out waiting for DevDeck action")) };
}
