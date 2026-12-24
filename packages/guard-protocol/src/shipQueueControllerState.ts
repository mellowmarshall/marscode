// oxlint-disable effecttsgo/node-builtin-import -- Reads the configured ship-queue PeerLink controller state without trusting caller HOME/T3CODE_HOME.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { defaultGuardSocketDir } from "./socketPeer.ts";

export const DEFAULT_SHIP_QUEUE_FORWARD_STATE_NAME = "t3-ship-queue-controller.json";

export type ConfiguredControllerState =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "configured"; readonly peerId: string }
  | { readonly kind: "error"; readonly message: string };

let forwardDirForTests: string | null = null;

/** Test-only in-process override isolating spawned CLIs from `/run/user/<uid>`. */
export function setShipQueueForwardDirForTests(dir: string | null): void {
  forwardDirForTests = dir;
}

export function resolveForwardDir(): string {
  return forwardDirForTests ?? defaultGuardSocketDir();
}

export function defaultShipQueueForwardStatePath(): string {
  return NodePath.join(resolveForwardDir(), DEFAULT_SHIP_QUEUE_FORWARD_STATE_NAME);
}

function passwdHomeDir(): string {
  try {
    return NodeOS.userInfo().homedir || NodeOS.homedir();
  } catch {
    return NodeOS.homedir();
  }
}

function parseSettingsControllerState(
  settingsPath: string,
  stateDir: string,
): ConfiguredControllerState {
  let rawText: string;
  try {
    rawText = NodeFS.readFileSync(settingsPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "unconfigured" };
    return {
      kind: "error",
      message: `could not read ${settingsPath} (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (err) {
    return {
      kind: "error",
      message: `could not parse ${settingsPath} (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "error", message: `${settingsPath} is not a JSON object` };
  }
  const plugins = (parsed as Record<string, unknown>).plugins;
  if (plugins === undefined || plugins === null) return { kind: "unconfigured" };
  if (typeof plugins !== "object" || Array.isArray(plugins)) {
    return { kind: "error", message: `${settingsPath}: plugins is not a JSON object` };
  }
  const shipQueue = (plugins as Record<string, unknown>).shipQueue;
  if (shipQueue === undefined || shipQueue === null) return { kind: "unconfigured" };
  if (typeof shipQueue !== "object" || Array.isArray(shipQueue)) {
    return { kind: "error", message: `${settingsPath}: plugins.shipQueue is not a JSON object` };
  }
  const raw = (shipQueue as Record<string, unknown>).controllerPeerId;
  if (raw === undefined || raw === null) return { kind: "unconfigured" };
  if (typeof raw !== "string") {
    return {
      kind: "error",
      message: `${settingsPath}: plugins.shipQueue.controllerPeerId must be a string`,
    };
  }
  const controllerPeerId = raw.trim();
  if (!controllerPeerId) return { kind: "unconfigured" };
  try {
    const selfId = NodeFS.readFileSync(NodePath.join(stateDir, "environment-id"), "utf8").trim();
    if (selfId && selfId === controllerPeerId) return { kind: "unconfigured" };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      // Unknown self environment id: fail closed.
    }
  }
  return { kind: "configured", peerId: controllerPeerId };
}

function readServerControllerStateFile(statePath: string): ConfiguredControllerState | null {
  let rawText: string;
  try {
    const st = NodeFS.lstatSync(statePath);
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0) {
      return { kind: "error", message: `${statePath} is not an owner-only regular file` };
    }
    rawText = NodeFS.readFileSync(statePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return {
      kind: "error",
      message: `could not read ${statePath} (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (err) {
    return {
      kind: "error",
      message: `could not parse ${statePath} (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "error", message: `${statePath} is not a JSON object` };
  }
  const rec = parsed as Record<string, unknown>;
  const raw = rec.controllerPeerId;
  if (raw === null || raw === undefined) return { kind: "unconfigured" };
  if (typeof raw !== "string") {
    return { kind: "error", message: `${statePath}: controllerPeerId must be a string or null` };
  }
  const controllerPeerId = raw.trim();
  if (!controllerPeerId) return { kind: "unconfigured" };
  const selfId = typeof rec.selfEnvironmentId === "string" ? rec.selfEnvironmentId.trim() : "";
  if (selfId && selfId === controllerPeerId) return { kind: "unconfigured" };
  return { kind: "configured", peerId: controllerPeerId };
}

/**
 * Reads the configured ship-queue controller when the local socket is unreachable or times out.
 * Reads the server-written state file (or passwd home `~/.t3/userdata/settings.json`), never
 * caller-controlled HOME/T3CODE_HOME. Only `ENOENT` means "unconfigured".
 */
export function inspectConfiguredControllerPeer(
  _env: Readonly<Record<string, string | undefined>> = process.env,
  options?: {
    readonly allowTestOverride?: boolean | undefined;
    readonly t3StateDir?: string | undefined;
    readonly controllerStatePath?: string | undefined;
  },
): ConfiguredControllerState {
  if (options?.controllerStatePath?.trim()) {
    return (
      readServerControllerStateFile(options.controllerStatePath.trim()) ?? {
        kind: "unconfigured",
      }
    );
  }
  if (options?.t3StateDir?.trim()) {
    const stateDir = options.t3StateDir.trim();
    return parseSettingsControllerState(NodePath.join(stateDir, "settings.json"), stateDir);
  }
  const fromServerState = readServerControllerStateFile(defaultShipQueueForwardStatePath());
  if (fromServerState !== null) return fromServerState;
  const fallbackDir = NodePath.join(passwdHomeDir(), ".t3", "userdata");
  return parseSettingsControllerState(NodePath.join(fallbackDir, "settings.json"), fallbackDir);
}
