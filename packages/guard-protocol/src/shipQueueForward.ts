// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owner-only local Unix socket client and protocol for forwarding ship-queue CLI commands through T3 PeerLink.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";

import { defaultGuardSocketDir, verifyLinuxSocketPeer } from "./socketPeer.ts";

export const SHIP_QUEUE_FORWARD_PROTOCOL_VERSION = 1;
export const SHIP_QUEUE_FORWARD_SOCKET_ENV = "T3_SHIP_QUEUE_FORWARD_SOCKET";
export const DEFAULT_SHIP_QUEUE_FORWARD_SOCKET_NAME = "t3-ship-queue-forward.sock";
export const DEFAULT_SHIP_QUEUE_FORWARD_STATE_NAME = "t3-ship-queue-controller.json";
export const SHIP_QUEUE_FORWARD_MAX_BUNDLE_BYTES = 24 * 1024 * 1024;
export const SHIP_QUEUE_FORWARD_MAX_REQUEST_BYTES = 36 * 1024 * 1024;
export const SHIP_QUEUE_FORWARD_MAX_REPLY_LINE_BYTES = 16 * 1024 * 1024 + 64 * 1024;
export const SHIP_QUEUE_FORWARD_PROBE_TIMEOUT_MS = 2_000;
export const SHIP_QUEUE_FORWARD_SHORT_TIMEOUT_MS = 65_000;

export interface ShipQueueForwardReview {
  readonly source: "file" | "thread" | "body";
  readonly log: string;
  readonly threadId?: string | undefined;
}

export type ShipQueueForwardRequest =
  | { readonly v: 1; readonly op: "probe" }
  | {
      readonly v: 1;
      readonly op: "submit";
      readonly repo: string;
      readonly branch: string;
      readonly baseBranch?: string | undefined;
      readonly headSha: string;
      readonly title: string;
      readonly body: string;
      readonly review: ShipQueueForwardReview;
      readonly session?: string | undefined;
      readonly noStart: boolean;
      readonly skipPreflight: boolean;
      readonly bundleBase64: string;
    }
  | {
      readonly v: 1;
      readonly op: "status";
      readonly json: boolean;
      readonly all: boolean;
      readonly limit?: number | undefined;
      readonly ids: ReadonlyArray<string>;
    }
  | { readonly v: 1; readonly op: "watch"; readonly jobId: string }
  | { readonly v: 1; readonly op: "cancel"; readonly jobId: string }
  | {
      readonly v: 1;
      readonly op: "resume";
      readonly jobId: string;
      readonly reason: string;
      readonly verb?: "resume" | "override" | undefined;
    }
  | {
      readonly v: 1;
      readonly op: "deploy";
      readonly where: string;
      readonly env?: string | undefined;
      readonly sha?: string | undefined;
      readonly runId?: string | undefined;
      readonly threadId?: string | undefined;
      readonly actor?: string | undefined;
      readonly json: boolean;
    };

export type ShipQueueForwardEvent =
  | { readonly type: "local" }
  | { readonly type: "remote"; readonly controllerPeerId?: string | undefined }
  | { readonly type: "stdout"; readonly text: string }
  | { readonly type: "stderr"; readonly text: string }
  | { readonly type: "ping" }
  | { readonly type: "exit"; readonly code: number };

export type ShipQueueForwardResult =
  | { readonly kind: "unavailable" }
  | { readonly kind: "probe_timeout" }
  | { readonly kind: "local" }
  | { readonly kind: "remote"; readonly controllerPeerId?: string | undefined }
  | { readonly kind: "forwarded"; readonly exitCode: number };

export type ConfiguredControllerState =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "configured"; readonly peerId: string }
  | { readonly kind: "error"; readonly message: string };

export interface ShipQueueForwardResolveOptions {
  /** Must be set explicitly by tests; caller-controlled `HOST_GUARDS_TEST=1` alone never unlocks custom socket paths. */
  readonly allowTestOverride?: boolean | undefined;
}

let forwardDirForTests: string | null = null;

/** Test-only in-process override isolating spawned CLIs from `/run/user/<uid>`. */
export function setShipQueueForwardDirForTests(dir: string | null): void {
  forwardDirForTests = dir;
}

function resolveForwardDir(): string {
  return forwardDirForTests ?? defaultGuardSocketDir();
}

export function defaultShipQueueForwardSocketPath(): string {
  return NodePath.join(resolveForwardDir(), DEFAULT_SHIP_QUEUE_FORWARD_SOCKET_NAME);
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

/**
 * Resolves the verified owner-only (0600) ship-queue forward socket path.
 * Custom socket overrides require `allowTestOverride` + `HOST_GUARDS_TEST=1`.
 */
export function resolveShipQueueForwardSocketPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: ShipQueueForwardResolveOptions,
): string | null {
  const testMode = options?.allowTestOverride === true && env.HOST_GUARDS_TEST === "1";
  let sockPath: string;
  if (SHIP_QUEUE_FORWARD_SOCKET_ENV in env) {
    const override = env[SHIP_QUEUE_FORWARD_SOCKET_ENV]?.trim() ?? "";
    if (!override || !testMode) return null;
    sockPath = override;
  } else {
    sockPath = defaultShipQueueForwardSocketPath();
  }

  try {
    const st = NodeFS.lstatSync(sockPath);
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    if (!st.isSocket() || st.uid !== uid || (st.mode & 0o077) !== 0) {
      return null;
    }
    const parent = NodePath.dirname(sockPath);
    const pst = NodeFS.lstatSync(parent);
    if (!pst.isDirectory() || pst.uid !== uid) return null;
    if (!testMode && (pst.mode & 0o077) !== 0) return null;
    if (NodeFS.realpathSync(sockPath) !== NodePath.resolve(sockPath)) return null;
    if (!testMode && !verifyLinuxSocketPeer(sockPath, uid, st)) return null;
    return sockPath;
  } catch {
    return null;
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
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { kind: "unconfigured" };
    }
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

export interface ForwardCommandOptions extends ShipQueueForwardResolveOptions {
  readonly socketPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ForwardStreamHandlers {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export function forwardShipQueueCommand(
  request: ShipQueueForwardRequest,
  handlers: ForwardStreamHandlers,
  options: ForwardCommandOptions = {},
): Promise<ShipQueueForwardResult> {
  const socketPath =
    options.socketPath ??
    resolveShipQueueForwardSocketPath(options.env, {
      allowTestOverride: options.allowTestOverride,
    });
  if (!socketPath) return Promise.resolve({ kind: "unavailable" });

  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let wroteRequest = false;
    let rawLineBytes = 0;
    let carry = "";
    const decoder = new NodeStringDecoder.StringDecoder("utf8");
    const socket = NodeNet.createConnection(socketPath);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.destroy();
      resolve({ kind: "forwarded", exitCode: 130 });
    };

    const timer =
      options.timeoutMs !== undefined && options.timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            options.signal?.removeEventListener("abort", onAbort);
            socket.destroy();
            if (!wroteRequest) {
              resolve({ kind: "unavailable" });
            } else if (request.op === "probe") {
              resolve({ kind: "probe_timeout" });
            } else {
              handlers.stderr(
                "ship-queue: timed out waiting for local T3 server to forward command\n",
              );
              resolve({ kind: "forwarded", exitCode: 124 });
            }
          }, options.timeoutMs)
        : null;
    timer?.unref?.();

    const finish = (result: ShipQueueForwardResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(result);
    };

    const handleLine = (line: string) => {
      if (!line) return;
      let event: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          handlers.stderr("ship-queue: invalid reply from local T3 server\n");
          finish({ kind: "forwarded", exitCode: 1 });
          return;
        }
        event = parsed as Record<string, unknown>;
      } catch {
        handlers.stderr("ship-queue: malformed reply from local T3 server\n");
        finish({ kind: "forwarded", exitCode: 1 });
        return;
      }

      if (event.type === "local") {
        finish({ kind: "local" });
      } else if (event.type === "remote") {
        const controllerPeerId =
          typeof event.controllerPeerId === "string" && event.controllerPeerId.trim()
            ? event.controllerPeerId.trim()
            : undefined;
        finish({
          kind: "remote",
          ...(controllerPeerId ? { controllerPeerId } : {}),
        });
      } else if (event.type === "stdout" && typeof event.text === "string") {
        handlers.stdout(event.text);
      } else if (event.type === "stderr" && typeof event.text === "string") {
        handlers.stderr(event.text);
      } else if (event.type === "ping") {
        // Keep-alive frame; ignore.
      } else if (
        event.type === "exit" &&
        typeof event.code === "number" &&
        Number.isInteger(event.code)
      ) {
        finish({ kind: "forwarded", exitCode: event.code });
      } else {
        handlers.stderr("ship-queue: unexpected event from local T3 server\n");
        finish({ kind: "forwarded", exitCode: 1 });
      }
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    socket.once("connect", () => {
      connected = true;
      try {
        const serialized = `${JSON.stringify(request)}\n`;
        if (Buffer.byteLength(serialized, "utf8") > SHIP_QUEUE_FORWARD_MAX_REQUEST_BYTES) {
          handlers.stderr("ship-queue: forwarded request exceeds size limit\n");
          finish({ kind: "forwarded", exitCode: 1 });
          return;
        }
        wroteRequest = true;
        socket.write(serialized);
      } catch {
        finish(wroteRequest ? { kind: "forwarded", exitCode: 1 } : { kind: "unavailable" });
      }
    });

    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      const text = decoder.write(chunk);
      let start = 0;
      for (;;) {
        const nl = text.indexOf("\n", start);
        if (nl === -1) {
          const tail = text.slice(start);
          rawLineBytes += Buffer.byteLength(tail, "utf8");
          if (rawLineBytes > SHIP_QUEUE_FORWARD_MAX_REPLY_LINE_BYTES) {
            handlers.stderr("ship-queue: forwarded reply line exceeds size limit\n");
            finish({ kind: "forwarded", exitCode: 1 });
            return;
          }
          carry += tail;
          break;
        }
        const piece = text.slice(start, nl);
        rawLineBytes += Buffer.byteLength(piece, "utf8");
        if (rawLineBytes > SHIP_QUEUE_FORWARD_MAX_REPLY_LINE_BYTES) {
          handlers.stderr("ship-queue: forwarded reply line exceeds size limit\n");
          finish({ kind: "forwarded", exitCode: 1 });
          return;
        }
        const line = (carry + piece).trim();
        carry = "";
        rawLineBytes = 0;
        start = nl + 1;
        handleLine(line);
        if (settled) return;
      }
    });

    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (!connected && (err.code === "ENOENT" || err.code === "ECONNREFUSED")) {
        finish({ kind: "unavailable" });
        return;
      }
      if (!wroteRequest) {
        finish({ kind: "unavailable" });
        return;
      }
      handlers.stderr("ship-queue: lost connection to local T3 server while forwarding command\n");
      finish({ kind: "forwarded", exitCode: 1 });
    });

    socket.once("end", () => {
      if (settled) return;
      const rem = (carry + decoder.end()).trim();
      if (rem) {
        handleLine(rem);
        if (settled) return;
      }
      if (!wroteRequest) {
        finish({ kind: "unavailable" });
        return;
      }
      handlers.stderr("ship-queue: local T3 server closed connection before command finished\n");
      finish({ kind: "forwarded", exitCode: 1 });
    });
  });
}

export function probeShipQueueForward(
  options: ForwardCommandOptions = {},
): Promise<ShipQueueForwardResult> {
  return forwardShipQueueCommand(
    { v: SHIP_QUEUE_FORWARD_PROTOCOL_VERSION, op: "probe" },
    { stdout: () => {}, stderr: () => {} },
    { ...options, timeoutMs: options.timeoutMs ?? SHIP_QUEUE_FORWARD_PROBE_TIMEOUT_MS },
  );
}
