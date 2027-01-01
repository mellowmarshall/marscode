import { type EnvironmentRpcSubscriptionObservation } from "@t3tools/client-runtime/rpc";
import type { BackgroundScope, ClientActivityReportInput } from "@t3tools/contracts/background";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import type * as Fiber from "effect/Fiber";

import { browserDeviceType } from "../connection/clientMetadata";
import { useThreadPopoutStore } from "../threadPopoutStore";
import { isPageInView } from "./documentActivity";
import { randomUUID } from "./utils";

const CLIENT_ID_STORAGE_KEY = "t3.backgroundActivity.clientId";
// Matches server MAX_LEASE_TTL_MS (120s), leaving 45s headroom over REPORT_INTERVAL_MS.
const LEASE_TTL_MS = 120_000;
const RECENT_INTERACTION_WINDOW_MS = LEASE_TTL_MS;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];

export interface ReportStateKey {
  readonly entry: unknown;
  readonly generation: number | undefined;
  readonly reassertEpoch: number;
  readonly fingerprint: string;
}

export interface LastSentReport extends ReportStateKey {
  readonly sentAtNanos: bigint;
}

export interface ReportAttempt extends ReportStateKey {
  readonly attemptSeq: number;
  readonly isRetry: boolean;
}

export interface PendingStateLookup {
  readonly entry: unknown;
  isRetry: boolean;
  fiber: Fiber.Fiber<void, never> | undefined;
  cancelled: boolean;
}

export interface PendingRetry {
  readonly attemptSeq: number;
  fiber: Fiber.Fiber<void, never> | undefined;
  cancelled: boolean;
}

interface RetainedScope {
  readonly environmentId: EnvironmentId;
  readonly scope: BackgroundScope;
  refCount: number;
}

const retainedScopes = new Map<string, RetainedScope>();
const retainedScopeListeners = new Set<() => void>();

function notifyRetainedScopesChanged(): void {
  for (const listener of retainedScopeListeners) {
    try {
      listener();
    } catch {}
  }
}

export function addRetainedScopeListener(listener: () => void): void {
  retainedScopeListeners.add(listener);
}

export function removeRetainedScopeListener(listener: () => void): void {
  retainedScopeListeners.delete(listener);
}

function stableScopeKey(environmentId: EnvironmentId, scope: BackgroundScope): string {
  switch (scope.type) {
    case "server-config":
    case "diagnostics":
      return JSON.stringify([environmentId, scope.type]);
    case "provider-status":
      return JSON.stringify([environmentId, scope.type, scope.instanceId ?? null]);
    case "vcs-status":
    case "git-refs":
      return JSON.stringify([environmentId, scope.type, scope.cwd]);
    case "thread":
      return JSON.stringify([environmentId, scope.type, scope.threadId]);
  }
}

function getClientId(): string {
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing) return existing;
    const next = randomUUID();
    window.localStorage.setItem(CLIENT_ID_STORAGE_KEY, next);
    return next;
  } catch {
    return "ephemeral-browser-client";
  }
}

function resolveClientKind(): ClientActivityReportInput["clientKind"] {
  if (window.desktopBridge) return "desktop-renderer";
  const device = browserDeviceType(navigator);
  // The web app on a phone or tablet is not someone at a computer.
  return device === "mobile" || device === "tablet" ? "mobile" : "web";
}

export function wasRecentlyInteracted(lastInteractionAtMs: number, observedAtMs: number): boolean {
  return (
    lastInteractionAtMs <= observedAtMs &&
    observedAtMs - lastInteractionAtMs <= RECENT_INTERACTION_WINDOW_MS
  );
}

export function createActivityReport(
  environmentId: EnvironmentId,
  lastInteractionAtMs: number,
  observedAtMs: number,
): ClientActivityReportInput {
  const scopes = [...BASELINE_SCOPES];
  const matchedKeys: string[] = [];
  for (const [key, entry] of retainedScopes) {
    if (entry.environmentId === environmentId) {
      matchedKeys.push(key);
    }
  }
  matchedKeys.sort();
  for (const key of matchedKeys) {
    const entry = retainedScopes.get(key);
    if (entry !== undefined) {
      scopes.push(entry.scope);
    }
  }
  return {
    environmentId,
    clientId: getClientId(),
    clientKind: resolveClientKind(),
    visible: isPageInView(window),
    focused: document.hasFocus(),
    recentlyInteracted: wasRecentlyInteracted(lastInteractionAtMs, observedAtMs),
    appState: isPageInView(window) ? "active" : "background",
    scopes,
    ttlMs: LEASE_TTL_MS,
    observedAt: DateTime.makeUnsafe(observedAtMs),
  };
}

export function reportFingerprint(report: ClientActivityReportInput): string {
  return JSON.stringify([
    report.clientId,
    report.clientKind,
    report.visible,
    report.focused,
    report.recentlyInteracted,
    report.appState,
    report.scopes,
  ]);
}

export function scopeForSubscription(
  observation: EnvironmentRpcSubscriptionObservation,
): BackgroundScope | null {
  if (observation.method === WS_METHODS.subscribeResourceTelemetry) {
    return { type: "diagnostics" };
  }
  if (observation.method !== WS_METHODS.subscribeVcsStatus) {
    return null;
  }
  const input = observation.input as { readonly cwd?: unknown; readonly includeRemote?: unknown };
  if (input.includeRemote === false) return null;
  return typeof input.cwd === "string" ? { type: "vcs-status", cwd: input.cwd } : null;
}

export function retainBackgroundScope(
  environmentId: EnvironmentId,
  scope: BackgroundScope,
): () => void {
  const key = stableScopeKey(environmentId, scope);
  const existing = retainedScopes.get(key);
  if (existing) {
    existing.refCount += 1;
  } else {
    retainedScopes.set(key, { environmentId, scope, refCount: 1 });
    notifyRetainedScopesChanged();
  }

  return () => {
    const current = retainedScopes.get(key);
    if (!current) return;
    current.refCount -= 1;
    if (current.refCount <= 0) {
      retainedScopes.delete(key);
      notifyRetainedScopesChanged();
    }
  };
}

export function listRetainedBackgroundScopes(
  environmentId: EnvironmentId,
): ReadonlyArray<BackgroundScope> {
  return Array.from(retainedScopes.values(), (entry) =>
    entry.environmentId === environmentId ? entry.scope : null,
  ).filter((scope): scope is BackgroundScope => scope !== null);
}

function listenForInput(view: Window, onInteraction: () => void): void {
  view.addEventListener("pointermove", onInteraction);
  view.addEventListener("keydown", onInteraction);
  view.addEventListener("wheel", onInteraction, { passive: true });
  view.addEventListener("touchstart", onInteraction, { passive: true });
}

export function subscribeWindowActivityListeners(handlers: {
  readonly onReport: () => void;
  readonly onOnline: () => void;
  readonly onInteraction: () => void;
}): () => void {
  window.addEventListener("focus", handlers.onReport);
  window.addEventListener("blur", handlers.onReport);
  window.addEventListener("online", handlers.onOnline);
  listenForInput(window, handlers.onInteraction);
  const stopWatchingPopouts = useThreadPopoutStore.subscribe(({ popouts }, previous) => {
    for (const popout of popouts) {
      if (!previous.popouts.includes(popout)) listenForInput(popout.window, handlers.onInteraction);
    }
  });
  return () => {
    stopWatchingPopouts();
    window.removeEventListener("focus", handlers.onReport);
    window.removeEventListener("blur", handlers.onReport);
    window.removeEventListener("online", handlers.onOnline);
    window.removeEventListener("pointermove", handlers.onInteraction);
    window.removeEventListener("keydown", handlers.onInteraction);
    window.removeEventListener("wheel", handlers.onInteraction);
    window.removeEventListener("touchstart", handlers.onInteraction);
  };
}
