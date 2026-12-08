import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import type { PreparedHttpAuthorization } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  deriveThreadDevtoolsApprovals,
  EMPTY_DEVTOOLS_APPROVALS,
  mapGuardApprovalResolveBody,
  sanitizeApprovalDisplayText,
  type PendingGuardRequestWire,
  type ThreadDevtoolsApprovalEntry,
} from "@t3tools/client-runtime/state/devtools-approvals";
import type {
  ShipQueueDepRepoSummaryWire,
  ShipQueueJobWire,
} from "@t3tools/client-runtime/state/devtools-dep-holds";
import { buildEnvironmentAuthHeaders } from "@t3tools/client-runtime/state/environmentHttpAuth";
import type { EnvironmentId, ProviderApprovalDecision, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react-native";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "./atom-registry";
import { environmentSession } from "./session";

const DEVTOOLS_BASE_PATH = "/api/devtools";
const POLL_INTERVAL_MS = 4_000;

export type MobileDevtoolsApprovalEntry = ThreadDevtoolsApprovalEntry<
  PendingGuardRequestWire,
  ShipQueueDepRepoSummaryWire
>;

interface EnvApprovalsSnapshot {
  readonly pendingGuards: ReadonlyArray<PendingGuardRequestWire>;
  readonly shipJobs: ReadonlyArray<ShipQueueJobWire>;
  readonly depsRepos: ReadonlyArray<ShipQueueDepRepoSummaryWire>;
  readonly unsupported: boolean;
}

const EMPTY_SNAPSHOT: EnvApprovalsSnapshot = {
  pendingGuards: [],
  shipJobs: [],
  depsRepos: [],
  unsupported: false,
};

const snapshots = new Map<EnvironmentId, EnvApprovalsSnapshot>();
const listeners = new Map<EnvironmentId, Set<() => void>>();

function notifyListeners(environmentId: EnvironmentId): void {
  const set = listeners.get(environmentId);
  if (!set) return;
  for (const listener of set) listener();
}

function setEnvSnapshot(environmentId: EnvironmentId, next: EnvApprovalsSnapshot): void {
  snapshots.set(environmentId, next);
  notifyListeners(environmentId);
}

async function resolveMobileDevtoolsAuth(
  environmentId: EnvironmentId,
  method: "GET" | "POST",
  subPath: string,
  rejectedAccessToken?: string,
): Promise<{
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly usedDpopAccessToken?: string | undefined;
} | null> {
  const prepared = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  if (!prepared) return null;

  const cleanSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  let httpBaseUrl = prepared.httpBaseUrl;
  const effectiveAuth: PreparedHttpAuthorization | null = prepared.httpAuthorization;

  if (effectiveAuth === null || effectiveAuth._tag === "Bearer") {
    const url = `${httpBaseUrl.replace(/\/+$/, "")}${DEVTOOLS_BASE_PATH}${cleanSub}`;
    const authHeaders = await Effect.runPromise(
      buildEnvironmentAuthHeaders(effectiveAuth, method, url, Option.none()).pipe(
        Effect.orElseSucceed(() => null),
      ),
    );
    if (!authHeaders) return null;
    const headers: Record<string, string> = {};
    if (authHeaders.authorization) headers.authorization = authHeaders.authorization;
    if (authHeaders.dpop) headers.dpop = authHeaders.dpop;
    return { url, headers };
  }

  const dpopAuth = effectiveAuth;
  return await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        Effect.gen(function* () {
          let activeAuth = dpopAuth;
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
          const url = `${httpBaseUrl.replace(/\/+$/, "")}${DEVTOOLS_BASE_PATH}${cleanSub}`;
          const signerOpt = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
          const authHeaders = yield* buildEnvironmentAuthHeaders(
            activeAuth,
            method,
            url,
            signerOpt,
          );
          const headers: Record<string, string> = {};
          if (authHeaders.authorization) headers.authorization = authHeaders.authorization;
          if (authHeaders.dpop) headers.dpop = authHeaders.dpop;
          return { url, headers, usedDpopAccessToken: activeAuth.accessToken };
        }).pipe(Effect.provide(context)),
      ),
      Effect.orElseSucceed(() => null),
    ),
  );
}

export async function fetchMobileDevtoolsJson<T>(
  environmentId: EnvironmentId,
  subPath: string,
  options?: { readonly method?: "GET" | "POST"; readonly body?: unknown },
): Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly data: T | null;
  readonly error?: string;
}> {
  const method = options?.method ?? "GET";
  const execute = async (rejectedToken?: string) => {
    const auth = await resolveMobileDevtoolsAuth(environmentId, method, subPath, rejectedToken);
    if (!auth) {
      return {
        ok: false,
        status: 0,
        data: null as T | null,
        error: m(msg("The environment is not connected.")),
      };
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...auth.headers,
    };
    let body: string | undefined;
    if (options?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const res = await fetch(auth.url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    if (res.status === 401 && auth.usedDpopAccessToken && !rejectedToken) {
      return execute(auth.usedDpopAccessToken);
    }
    let data: T | null = null;
    try {
      data = (await res.json()) as T;
    } catch {
      data = null;
    }
    const errText =
      data &&
      typeof data === "object" &&
      "error" in data &&
      typeof (data as { error?: unknown }).error === "string"
        ? (data as { error: string }).error
        : undefined;
    return {
      ok: res.ok,
      status: res.status,
      data,
      ...(errText ? { error: errText } : !res.ok ? { error: `HTTP ${res.status}` } : {}),
    };
  };
  try {
    return await execute();
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function refreshMobileDevtoolsApprovals(environmentId: EnvironmentId): Promise<void> {
  const guardsRes = await fetchMobileDevtoolsJson<{
    readonly pending?: ReadonlyArray<PendingGuardRequestWire>;
  }>(environmentId, "/guards/pending");
  if (guardsRes.status === 404 || guardsRes.status === 403) {
    setEnvSnapshot(environmentId, { ...EMPTY_SNAPSHOT, unsupported: true });
    return;
  }
  const prev = snapshots.get(environmentId) ?? EMPTY_SNAPSHOT;
  const pendingGuards =
    guardsRes.ok && Array.isArray(guardsRes.data?.pending)
      ? guardsRes.data.pending
      : prev.pendingGuards;

  const [statusRes, depsRes] = await Promise.all([
    fetchMobileDevtoolsJson<{ readonly jobs?: ReadonlyArray<ShipQueueJobWire> }>(
      environmentId,
      "/ship-queue/status",
    ),
    fetchMobileDevtoolsJson<{ readonly repos?: ReadonlyArray<ShipQueueDepRepoSummaryWire> }>(
      environmentId,
      "/ship-queue/deps",
    ),
  ]);
  const shipJobs =
    statusRes.ok && Array.isArray(statusRes.data?.jobs) ? statusRes.data.jobs : prev.shipJobs;
  const depsRepos =
    depsRes.ok && Array.isArray(depsRes.data?.repos) ? depsRes.data.repos : prev.depsRepos;

  setEnvSnapshot(environmentId, {
    pendingGuards,
    shipJobs,
    depsRepos,
    unsupported: false,
  });
}

export function _resetMobileDevtoolsApprovalsForTests(): void {
  snapshots.clear();
  listeners.clear();
}

export function useMobileThreadDevtoolsApprovals(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ReadonlyArray<MobileDevtoolsApprovalEntry> {
  const [, setVersion] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls /api/devtools approval snapshots while mounted
  useEffect(() => {
    if (!environmentId) return;
    let set = listeners.get(environmentId);
    if (!set) {
      set = new Set();
      listeners.set(environmentId, set);
    }
    const listener = () => setVersion((v) => v + 1);
    set.add(listener);

    let cancelled = false;
    const poll = () => {
      if (cancelled) return;
      const cur = snapshots.get(environmentId);
      if (cur?.unsupported) return;
      void refreshMobileDevtoolsApprovals(environmentId);
    };
    poll();
    const timer = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
      set?.delete(listener);
    };
  }, [environmentId]);

  if (!environmentId || !threadId) {
    return EMPTY_DEVTOOLS_APPROVALS as ReadonlyArray<MobileDevtoolsApprovalEntry>;
  }
  const snap = snapshots.get(environmentId);
  if (!snap || snap.unsupported) {
    return EMPTY_DEVTOOLS_APPROVALS as ReadonlyArray<MobileDevtoolsApprovalEntry>;
  }
  return deriveThreadDevtoolsApprovals({
    threadId,
    pendingGuards: snap.pendingGuards,
    shipJobs: snap.shipJobs,
    depsRepos: snap.depsRepos,
    includeSystemGuards: true,
  });
}

export async function respondToMobileDevtoolsApproval(
  environmentId: EnvironmentId,
  entry: MobileDevtoolsApprovalEntry,
  decision: ProviderApprovalDecision,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  if (entry.kind === "guard") {
    const body = mapGuardApprovalResolveBody(entry.guard, decision);
    const res = await fetchMobileDevtoolsJson<{ readonly ok?: boolean; readonly error?: string }>(
      environmentId,
      `/guards/requests/${encodeURIComponent(entry.guard.requestId)}/resolve`,
      { method: "POST", body },
    );
    const prev = snapshots.get(environmentId);
    if (prev && (res.ok || res.status === 404)) {
      setEnvSnapshot(environmentId, {
        ...prev,
        pendingGuards: prev.pendingGuards.filter((g) => g.requestId !== entry.guard.requestId),
      });
    }
    if (!res.ok || res.data?.ok === false) {
      return {
        ok: false,
        error:
          res.status === 404
            ? m(msg("Host guard request expired or was already resolved."))
            : sanitizeApprovalDisplayText(res.data?.error ?? res.error, 240) ||
              m(msg("Failed to resolve host guard request.")),
      };
    }
    void refreshMobileDevtoolsApprovals(environmentId);
    return { ok: true };
  }

  const { hold, canApprove, canReject } = entry;
  const shouldScan = decision === "cancel" || (decision === "accept" && !canApprove);
  if (shouldScan) {
    const res = await fetchMobileDevtoolsJson<{
      readonly ok?: boolean;
      readonly error?: string;
      readonly data?: { readonly started?: boolean; readonly reason?: string } | null;
    }>(environmentId, "/ship-queue/deps/scan", {
      method: "POST",
      body: {
        repo: hold.repo,
        ...(hold.reportScope === "checkout" && hold.checkoutPath
          ? { checkout: hold.checkoutPath }
          : {}),
      },
    });
    if (!res.ok || res.data?.ok === false || res.data?.data?.started === false) {
      return {
        ok: false,
        error:
          sanitizeApprovalDisplayText(
            res.data?.data?.reason ?? res.data?.error ?? res.error,
            240,
          ) || m(msg("Failed to start dependency scan.")),
      };
    }
    void refreshMobileDevtoolsApprovals(environmentId);
    return { ok: true };
  }

  const verb =
    decision === "accept" && canApprove
      ? "approve"
      : decision === "decline" && canReject
        ? "reject"
        : null;
  if (!verb || !hold.reportId) {
    return {
      ok: false,
      error: m(msg("This dependency hold cannot take that action right now. Try Rescan.")),
    };
  }
  const res = await fetchMobileDevtoolsJson<{ readonly ok?: boolean; readonly error?: string }>(
    environmentId,
    "/ship-queue/deps/decide",
    {
      method: "POST",
      body: { repo: hold.repo, reportId: hold.reportId, decision: verb },
    },
  );
  if (!res.ok || res.data?.ok === false) {
    return {
      ok: false,
      error:
        sanitizeApprovalDisplayText(res.data?.error ?? res.error, 240) ||
        m(msg("Failed to submit dependency decision.")),
    };
  }
  void refreshMobileDevtoolsApprovals(environmentId);
  return { ok: true };
}
