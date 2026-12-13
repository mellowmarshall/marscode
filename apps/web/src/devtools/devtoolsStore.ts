/**
 * Selector-aware external store for the unified Fleet Console and active guard grants.
 */
import { useSyncExternalStore } from "react";
import type { EnvironmentId } from "@t3tools/contracts";

import type { UnifiedActiveGrant } from "@t3tools/guard-protocol/protocol";
import { readDefaultFleetConsoleTab } from "./devtoolsPreferences";

export type { UnifiedActiveGrant } from "@t3tools/guard-protocol/protocol";

export type FleetConsoleSection = "machines" | "reaper" | "audit" | "exceptions" | "training";

export interface ConsoleActionFeedback {
  readonly tone: "ok" | "error" | "busy";
  readonly text: string;
}

export interface DevtoolsState {
  readonly consoleOpen: boolean;
  readonly consoleSection: FleetConsoleSection;
  readonly selectedHost: string | null;
  readonly selectedJobId: string | null;
  readonly selectedEnvId: EnvironmentId | null;
  readonly activeGrantsByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<UnifiedActiveGrant>>;
}

let state: DevtoolsState = {
  consoleOpen: false,
  consoleSection: "machines",
  selectedHost: null,
  selectedJobId: null,
  selectedEnvId: null,
  activeGrantsByEnv: new Map(),
};

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDevtoolsSelector<T>(selector: (snapshot: DevtoolsState) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(state),
    () => selector(state),
  );
}

export function toggleFleetConsole(): void {
  const nextOpen = !state.consoleOpen;
  state = {
    ...state,
    consoleOpen: nextOpen,
    ...(nextOpen ? { consoleSection: readDefaultFleetConsoleTab() } : {}),
  };
  notify();
}

export function openFleetConsole(opts?: {
  readonly section?: FleetConsoleSection;
  readonly host?: string | null;
  readonly jobId?: string | null;
  readonly envId?: EnvironmentId | null;
}): void {
  state = {
    ...state,
    consoleOpen: true,
    consoleSection: opts?.section ?? state.consoleSection,
    ...(opts?.host !== undefined ? { selectedHost: opts.host } : {}),
    ...(opts?.jobId !== undefined ? { selectedJobId: opts.jobId } : {}),
    ...(opts?.envId !== undefined ? { selectedEnvId: opts.envId } : {}),
  };
  notify();
}

export function closeFleetConsole(): void {
  if (!state.consoleOpen) return;
  state = { ...state, consoleOpen: false };
  notify();
}

export function setConsoleSection(section: FleetConsoleSection): void {
  if (state.consoleSection === section) return;
  state = { ...state, consoleSection: section };
  notify();
}

export function setConsoleHost(host: string | null): void {
  if (state.selectedHost === host) return;
  // A job key belongs to one host's view; a new host starts with no job open.
  state = { ...state, selectedHost: host, selectedJobId: null };
  notify();
}

export function setConsoleJobId(jobId: string | null): void {
  if (state.selectedJobId === jobId) return;
  state = { ...state, selectedJobId: jobId };
  notify();
}

export function setActiveGrantsForEnv(
  environmentId: EnvironmentId,
  grants: ReadonlyArray<UnifiedActiveGrant>,
): void {
  const next = new Map(state.activeGrantsByEnv);
  if (grants.length === 0) {
    next.delete(environmentId);
  } else {
    next.set(environmentId, grants);
  }
  state = { ...state, activeGrantsByEnv: next };
  notify();
}

export function removeActiveGrant(environmentId: EnvironmentId, grantId: string): void {
  const existing = state.activeGrantsByEnv.get(environmentId);
  if (!existing) return;
  const remaining = existing.filter((g) => g.grantId !== grantId);
  if (remaining.length === existing.length) return;
  setActiveGrantsForEnv(environmentId, remaining);
}

export function clearActiveGrantsForEnv(environmentId: EnvironmentId): void {
  if (!state.activeGrantsByEnv.has(environmentId)) return;
  const nextGrants = new Map(state.activeGrantsByEnv);
  nextGrants.delete(environmentId);
  state = { ...state, activeGrantsByEnv: nextGrants };
  notify();
}
