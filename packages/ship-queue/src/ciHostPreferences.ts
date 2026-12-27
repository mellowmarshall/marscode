// oxlint-disable effecttsgo/node-builtin-import -- Reads MarsCode's existing Load Balancing host preferences from client-settings.json.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { canonicalConfigHomeDir } from "@t3tools/guard-protocol/config-home";

import { isLocalCiHost, type CiHostEntry } from "./ciHosts.ts";

export const DEFAULT_HOST_PREFERENCE_WEIGHT = 50;
export const MIN_CI_HOST_PREFERENCE_WEIGHT = 1;
const CLIENT_SETTINGS_FILE = "client-settings.json";
const MAX_CLIENT_SETTINGS_BYTES = 2 * 1024 * 1024;

export function defaultT3StateDir(): string {
  return NodePath.join(canonicalConfigHomeDir(), ".t3", "userdata");
}

/** Matches MarsCode Fleet's host-token normalization (`fleetHostEnvironment.ts`). */
export function normalizeHostPreferenceToken(raw: string | null | undefined): string {
  return (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/(?:[\s_-]+wsl)+$/, "")
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * Clamps a MarsCode Load Balancing weight (`0..100`) for CI routing.
 * `Manual only` (`0`) maps to `1` instead of excluding the host because Fleet Console already
 * owns explicit CI on/off toggles.
 */
export function normalizeCiHostWeight(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_HOST_PREFERENCE_WEIGHT;
  const rounded = Math.round(raw);
  if (rounded <= 0) return MIN_CI_HOST_PREFERENCE_WEIGHT;
  return Math.min(100, rounded);
}

function hostLookupKeys(
  host: Pick<CiHostEntry, "name" | "ssh" | "on" | "peerEnvironmentId">,
  localHostname: string,
): ReadonlyArray<string> {
  const keys: string[] = [host.name];
  if (isLocalCiHost(host)) {
    const trimmed = localHostname.trim();
    if (trimmed) {
      keys.push(trimmed);
      const shortName = trimmed.split(".")[0];
      if (shortName && shortName !== trimmed) keys.push(shortName);
    }
  } else if (host.ssh) {
    const ssh = host.ssh.trim();
    if (ssh) {
      keys.push(ssh);
      const afterAt = ssh.includes("@") ? ssh.slice(ssh.lastIndexOf("@") + 1) : ssh;
      if (afterAt && afterAt !== ssh) keys.push(afterAt);
      const shortName = afterAt.split(".")[0];
      if (shortName && shortName !== afterAt) keys.push(shortName);
    }
  }
  if (host.on) keys.push(host.on);
  return keys;
}

/**
 * Reads MarsCode's saved Load Balancing preferences (`loadBalancingEnabled` +
 * `loadBalancingHostWeights`) and maps them onto declared CI hosts (`name`, `ssh`, `on`, plus
 * local hostname for local `isLocalCiHost` entries). Returns empty when disabled or unreadable (all Normal 50).
 */
export function readCiHostPreferences(
  hosts: ReadonlyArray<Pick<CiHostEntry, "name" | "ssh" | "on" | "peerEnvironmentId">>,
  options?: {
    readonly t3StateDir?: string | undefined;
    readonly localHostname?: string | undefined;
  },
): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  const stateDir = options?.t3StateDir ?? defaultT3StateDir();
  const settingsPath = NodePath.join(stateDir, CLIENT_SETTINGS_FILE);

  let rawText: string;
  try {
    const st = NodeFS.lstatSync(settingsPath);
    if (!st.isFile() || st.size > MAX_CLIENT_SETTINGS_BYTES) return out;
    rawText = NodeFS.readFileSync(settingsPath, "utf8");
  } catch {
    return out;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  const doc = parsed as Record<string, unknown>;
  const settings =
    doc.settings && typeof doc.settings === "object" && !Array.isArray(doc.settings)
      ? (doc.settings as Record<string, unknown>)
      : doc;

  if (settings.loadBalancingEnabled !== true) return out;
  const rawHostWeights = settings.loadBalancingHostWeights;
  if (!rawHostWeights || typeof rawHostWeights !== "object" || Array.isArray(rawHostWeights)) {
    return out;
  }

  const byToken = new Map<string, number>();
  for (const [label, value] of Object.entries(rawHostWeights as Record<string, unknown>)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) continue;
    const token = normalizeHostPreferenceToken(label);
    if (token) byToken.set(token, normalizeCiHostWeight(value));
  }
  if (byToken.size === 0) return out;

  const localHostname = options?.localHostname ?? NodeOS.hostname();
  for (const host of hosts) {
    for (const key of hostLookupKeys(host, localHostname)) {
      const token = normalizeHostPreferenceToken(key);
      const matched = token ? byToken.get(token) : undefined;
      if (matched !== undefined) {
        out.set(host.name, matched);
        break;
      }
    }
  }
  return out;
}
