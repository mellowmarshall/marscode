// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Bounded non-shell CLI process runner and tool discovery for local devtools.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { runServerProcess } from "../process/serverChildProcess.ts";
import {
  classifyCliError,
  stripHostGuardBanner,
  type DevtoolsErrorCode,
} from "./DevtoolsErrors.ts";

const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const TOOL_CACHE_TTL_MS = 30_000;

const SAFE_ENV_EXACT = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "PATH",
  "TMPDIR",
  "SSH_AUTH_SOCK",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "GOPATH",
  "GOMODCACHE",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "NVM_DIR",
  "PNPM_HOME",
]);

const SAFE_ENV_PREFIXES = ["LC_", "XDG_", "SHIP_QUEUE_", "ANDROID_", "CARGO_", "RUSTUP_"];

export interface ToolAvailabilityFlags {
  readonly devdeck: boolean;
  readonly shipQueue: boolean;
  readonly playbook: boolean;
}

export interface ExecJsonResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly data: unknown;
  readonly error?: string | undefined;
  readonly errorCode?: DevtoolsErrorCode | undefined;
}

const toolPathCache = new Map<
  string,
  { readonly path: string | null; readonly expiresAt: number }
>();

export function clearToolPathCache(): void {
  toolPathCache.clear();
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = NodeFS.statSync(candidate);
    if (!st.isFile()) return false;
    NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveToolPath(name: string): string | null {
  const now = Date.now();
  const cached = toolPathCache.get(name);
  if (cached && cached.expiresAt > now) {
    return cached.path;
  }

  const home = NodeOS.homedir();
  const localBin = NodePath.join(home, ".local", "bin", name);
  let resolved: string | null = null;
  if (isExecutableFile(localBin)) {
    resolved = localBin;
  } else {
    const pathDirs = (process.env.PATH ?? "").split(NodePath.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      const candidate = NodePath.join(dir, name);
      if (isExecutableFile(candidate)) {
        resolved = candidate;
        break;
      }
    }
  }
  toolPathCache.set(name, { path: resolved, expiresAt: now + TOOL_CACHE_TTL_MS });
  return resolved;
}

export function discoverTools(nativeFleetAvailable: boolean): ToolAvailabilityFlags {
  return {
    devdeck: nativeFleetAvailable,
    shipQueue: resolveToolPath("ship-queue") !== null,
    playbook: true,
  };
}

function buildToolEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SAFE_ENV_EXACT.has(key) || SAFE_ENV_PREFIXES.some((p) => key.startsWith(p))) {
      env[key] = value;
    }
  }
  const home = NodeOS.homedir();
  const localBin = NodePath.join(home, ".local", "bin");
  const basePath = env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const parts = basePath.split(NodePath.delimiter).filter(Boolean);
  env.PATH = parts.includes(localBin) ? basePath : `${localBin}${NodePath.delimiter}${basePath}`;
  if (!env.HOME) env.HOME = home;
  return env;
}

interface ExecRawOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string | undefined;
}

async function execProcess(
  toolName: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string | undefined;
    readonly extraEnv?: Readonly<Record<string, string>> | undefined;
    readonly timeoutMs?: number | undefined;
    readonly maxBufferBytes?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<ExecRawOutput> {
  const bin = resolveToolPath(toolName);
  if (!bin) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: "",
      error: `${toolName} not found in PATH or ~/.local/bin`,
    };
  }

  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxBufferBytes =
    typeof options.maxBufferBytes === "number" &&
    Number.isFinite(options.maxBufferBytes) &&
    options.maxBufferBytes > 0
      ? options.maxBufferBytes
      : MAX_BUFFER_BYTES;
  const detachedGroup = NodePath.sep === "/";

  if (options.signal?.aborted) {
    return { exitCode: 130, stdout: "", stderr: "", error: `${toolName} cancelled` };
  }

  const res = await runServerProcess(bin, args, {
    cwd: options.cwd,
    env: options.extraEnv ? { ...buildToolEnv(), ...options.extraEnv } : buildToolEnv(),
    detached: detachedGroup,
    timeoutMs,
    maxStdoutBytes: maxBufferBytes,
    maxStderrBytes: maxBufferBytes,
    failOnStdoutOverflow: true,
    signal: options.signal,
  });

  const stderr = res.stderr.trim();
  if (res.error !== undefined && !res.aborted && !res.timedOut && !res.outputExceeded) {
    if (res.errnoCode === "ENOENT") {
      toolPathCache.delete(toolName);
    }
    return { exitCode: 127, stdout: "", stderr: "", error: res.error };
  }
  if (res.aborted) {
    return { exitCode: 130, stdout: res.stdout, stderr, error: `${toolName} cancelled` };
  }
  if (res.timedOut) {
    return {
      exitCode: 124,
      stdout: res.stdout,
      stderr,
      error: `${toolName} timed out after ${timeoutMs}ms`,
    };
  }
  if (res.outputExceeded) {
    return { exitCode: 1, stdout: "", stderr, error: `${toolName} output exceeded limit` };
  }
  return {
    exitCode: typeof res.exitCode === "number" ? res.exitCode : 1,
    stdout: res.stdout,
    stderr,
  };
}

export async function execJsonTool(
  toolName: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly maxBufferBytes?: number | undefined;
    readonly allowNonZeroJson?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<ExecJsonResult> {
  const raw = await execProcess(toolName, args, options);
  if (raw.error) {
    const norm = classifyCliError({
      toolName,
      exitCode: raw.exitCode,
      stdout: raw.stdout,
      stderr: raw.stderr,
      rawError: raw.error,
    });
    return {
      ok: false,
      exitCode: raw.exitCode,
      data: null,
      error: norm.message,
      errorCode: norm.code,
    };
  }
  const trimmed = raw.stdout.trim();
  let parsed: unknown = null;
  let parseErr: string | undefined;
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      parseErr = `${toolName} returned non-JSON output`;
    }
  }
  if (raw.exitCode === 0) {
    if (parseErr) {
      return {
        ok: false,
        exitCode: raw.exitCode,
        data: null,
        error: parseErr,
        errorCode: "parse_error",
      };
    }
    return { ok: true, exitCode: 0, data: parsed };
  }
  if (options.allowNonZeroJson && parsed !== null) {
    return { ok: true, exitCode: raw.exitCode, data: parsed };
  }
  const norm = classifyCliError({
    toolName,
    exitCode: raw.exitCode,
    stdout: raw.stdout,
    stderr: raw.stderr,
    parseError: parseErr,
  });
  return {
    ok: false,
    exitCode: raw.exitCode,
    data: parsed,
    error: norm.message,
    errorCode: norm.code,
  };
}

export async function execTextTool(
  toolName: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string | undefined;
    readonly extraEnv?: Readonly<Record<string, string>> | undefined;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<ExecJsonResult> {
  const raw = await execProcess(toolName, args, options);
  if (raw.error) {
    const norm = classifyCliError({
      toolName,
      exitCode: raw.exitCode,
      stdout: raw.stdout,
      stderr: raw.stderr,
      rawError: raw.error,
    });
    return {
      ok: false,
      exitCode: raw.exitCode,
      data: null,
      error: norm.message,
      errorCode: norm.code,
    };
  }
  const trimmed = raw.stdout.trim();
  if (raw.exitCode === 0) {
    return { ok: true, exitCode: 0, data: { output: trimmed } };
  }
  const norm = classifyCliError({
    toolName,
    exitCode: raw.exitCode,
    stdout: trimmed,
    stderr: raw.stderr,
  });
  return {
    ok: false,
    exitCode: raw.exitCode,
    data: trimmed ? { output: stripHostGuardBanner(trimmed) } : null,
    error: norm.message,
    errorCode: norm.code,
  };
}
