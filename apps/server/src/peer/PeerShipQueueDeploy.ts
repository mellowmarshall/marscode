// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Detached controller-side deploy execution backed by a managed log file so server restarts never kill in-flight deploys.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";

import { VALID_DEPLOY_ENVS } from "@t3tools/ship-queue/deployCli";
import { DEPLOY_SHA_RE } from "@t3tools/ship-queue/deployState";
import { resolveRepoSlug } from "@t3tools/ship-queue/gitQueries";
import { readRegistration, repoKey } from "@t3tools/ship-queue/jobStore";
import type { ShipQueueDeps } from "@t3tools/ship-queue/types";
import {
  resolveSystemdScopeRunner,
  withoutAppImageRuntime,
  withoutEphemeralTempDir,
  withoutTestOverrides,
} from "@t3tools/ship-queue/workerLauncher";
import { isUntrustedTempDir } from "@t3tools/ship-queue/workerNodeBinary";

import { listRegisteredReposBounded, MAX_REPO_SCAN } from "./PeerShipQueuePreflight.ts";

const SAFE_DEPLOY_WHERE_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/;
const SAFE_THREAD_ID_RE = /^[A-Za-z0-9%:_.-]{1,256}$/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const LOG_TAIL_POLL_MS = 100;
const LOG_TAIL_CHUNK_BYTES = 64 * 1024;

export interface PeerShipQueueDeployPayload {
  readonly where: string;
  readonly env?: string | undefined;
  readonly sha?: string | undefined;
  readonly runId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly actor?: string | undefined;
  readonly json: boolean;
}

export type PeerShipQueueDeployEvent =
  | { readonly type: "stdout"; readonly text: string }
  | { readonly type: "stderr"; readonly text: string }
  | { readonly type: "exit"; readonly code: number };

function cleanText(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  return raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function isSafeDeployWhere(where: string): boolean {
  if (!SAFE_DEPLOY_WHERE_RE.test(where)) return false;
  return where
    .split("/")
    .every((seg) => seg && seg !== "." && seg !== ".." && !seg.startsWith("-"));
}

function isTrustedExecutableFile(candidate: string): boolean {
  if (!candidate || !NodePath.isAbsolute(candidate) || isUntrustedTempDir(candidate)) return false;
  try {
    const st = NodeFS.statSync(candidate);
    if (!st.isFile()) return false;
    NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
    const real = NodeFS.realpathSync(candidate);
    return Boolean(real) && !isUntrustedTempDir(real);
  } catch {
    return false;
  }
}

export function resolveShipQueueBinary(): string | null {
  const localBin = NodePath.join(NodeOS.homedir(), ".local", "bin", "ship-queue");
  if (isTrustedExecutableFile(localBin)) return localBin;
  const cleanPath = withoutAppImageRuntime(process.env).PATH ?? "";
  for (const dir of cleanPath.split(NodePath.delimiter)) {
    if (!dir || isUntrustedTempDir(dir)) continue;
    const candidate = NodePath.join(dir, "ship-queue");
    if (isTrustedExecutableFile(candidate)) return candidate;
  }
  return null;
}

async function resolveRegisteredPrimaryForDeploy(
  root: string,
  deps: ShipQueueDeps,
  where: string,
): Promise<string | null> {
  const target = where.toLowerCase();
  const targetKey = repoKey(target).toLowerCase();
  const direct = readRegistration(root, where);
  if (direct?.primary && NodeFS.existsSync(direct.primary)) return direct.primary;
  const registered = listRegisteredReposBounded(root, MAX_REPO_SCAN);
  const byKeyOrBase = registered.find(
    (reg) =>
      reg.repo.toLowerCase() === target ||
      reg.repo.toLowerCase() === targetKey ||
      NodePath.basename(reg.primary).toLowerCase() === target,
  );
  if (byKeyOrBase) return byKeyOrBase.primary;
  for (const reg of registered) {
    const slug = await resolveRepoSlug(deps.run, reg.primary, "origin");
    if (!slug) continue;
    if (slug.toLowerCase() === target || slug.split("/").at(-1)?.toLowerCase() === target) {
      return reg.primary;
    }
  }
  return null;
}

export function buildDeploySpawnSpec(input: {
  readonly bin: string;
  readonly fullArgs: ReadonlyArray<string>;
  readonly runId: string;
  readonly root: string;
  readonly platform: NodeJS.Platform;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly resolveScope?: typeof resolveSystemdScopeRunner | undefined;
}): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string | undefined>;
} {
  // Strip test overrides, AppImage mounts, and ephemeral temp dirs; disable forward-socket
  // probing so a concurrent settings flip can never create a forwarding loop.
  const env: Record<string, string | undefined> = {
    ...withoutEphemeralTempDir(
      withoutTestOverrides(withoutAppImageRuntime(input.baseEnv)),
      input.platform,
    ),
    SHIP_QUEUE_ROOT: input.root,
    T3_SHIP_QUEUE_FORWARD_SOCKET: "",
  };
  const scope = (input.resolveScope ?? resolveSystemdScopeRunner)(input.platform, env);
  if (scope) {
    env.XDG_RUNTIME_DIR = scope.runtimeDir;
    if (scope.dbusAddress && !env.DBUS_SESSION_BUS_ADDRESS?.trim()) {
      env.DBUS_SESSION_BUS_ADDRESS = scope.dbusAddress;
    }
    // Run inside a transient systemd user scope so restarting T3's KillMode=mixed unit never kills the deploy.
    return {
      command: scope.bin,
      args: [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        `--description=ship-queue-deploy-${input.runId}`,
        "-p",
        "TimeoutStopSec=5s",
        "--",
        input.bin,
        ...input.fullArgs,
      ],
      env,
    };
  }
  return { command: input.bin, args: input.fullArgs, env };
}

/**
 * Spawns `ship-queue deploy` detached (inside a transient systemd user scope on Linux when
 * available) with output directed to managed 0600 log files so a controller server restart never
 * kills an in-flight deploy, then tails those log files live.
 */
export function runDetachedDeployFromLog(input: {
  readonly root: string;
  readonly primary: string;
  readonly repoSlug: string;
  readonly runId: string;
  readonly args: ReadonlyArray<string>;
  readonly platform?: NodeJS.Platform | undefined;
  readonly bin?: string | null | undefined;
  readonly write: (event: PeerShipQueueDeployEvent) => void;
}): Promise<number> {
  const bin = input.bin === undefined ? resolveShipQueueBinary() : input.bin;
  if (!bin) {
    input.write({
      type: "stderr",
      text: "ship-queue: ship-queue binary is not installed on controller\n",
    });
    return Promise.resolve(127);
  }
  const logDir = NodePath.join(input.root, "repos", repoKey(input.repoSlug), "remote-deploy-logs");
  NodeFS.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logPath = NodePath.join(logDir, `${input.runId}.log`);
  const stdoutLogPath = NodePath.join(logDir, `${input.runId}.out.log`);
  const stderrLogPath = NodePath.join(logDir, `${input.runId}.err.log`);
  const existingSize = (filePath: string): number => {
    try {
      return NodeFS.statSync(filePath).size;
    } catch {
      return 0;
    }
  };
  const initialOffsets = {
    log: existingSize(logPath),
    stdout: existingSize(stdoutLogPath),
    stderr: existingSize(stderrLogPath),
  };
  const openFlags =
    NodeFS.constants.O_CREAT | NodeFS.constants.O_APPEND | NodeFS.constants.O_WRONLY;
  const outFd = NodeFS.openSync(stdoutLogPath, openFlags, 0o600);
  const errFd = NodeFS.openSync(stderrLogPath, openFlags, 0o600);
  const fullArgs = [
    "deploy",
    input.primary,
    "--run-id",
    input.runId,
    "--log-file",
    logPath,
    ...input.args,
  ];

  const spec = buildDeploySpawnSpec({
    bin,
    fullArgs,
    runId: input.runId,
    root: input.root,
    platform: input.platform ?? "linux",
    baseEnv: process.env,
  });
  let child: NodeChildProcess.ChildProcess;
  try {
    child = NodeChildProcess.spawn(spec.command, spec.args, {
      cwd: input.primary,
      detached: true,
      stdio: ["ignore", outFd, errFd],
      shell: false,
      env: spec.env,
    });
    child.unref();
  } catch (err) {
    NodeFS.closeSync(outFd);
    NodeFS.closeSync(errFd);
    input.write({
      type: "stderr",
      text: `ship-queue: failed to start deploy: ${err instanceof Error ? err.message : String(err)}\n`,
    });
    return Promise.resolve(127);
  }
  NodeFS.closeSync(outFd);
  NodeFS.closeSync(errFd);

  return new Promise((resolve) => {
    const makeTailer = (filePath: string, initialOffset: number, channel: "stdout" | "stderr") => {
      const decoder = new NodeStringDecoder.StringDecoder("utf8");
      let offset = initialOffset;
      return (flushDecoder: boolean) => {
        let fd: number | null = null;
        try {
          const size = NodeFS.statSync(filePath).size;
          if (size > offset) {
            fd = NodeFS.openSync(filePath, "r");
            const buf = Buffer.alloc(Math.min(LOG_TAIL_CHUNK_BYTES, size - offset));
            while (offset < size) {
              const want = Math.min(buf.length, size - offset);
              const n = NodeFS.readSync(fd, buf, 0, want, offset);
              if (n <= 0) break;
              offset += n;
              const text = decoder.write(buf.subarray(0, n));
              if (text) input.write({ type: channel, text });
            }
          }
        } catch {
          // Log temporarily unreadable; retry on next tick.
        } finally {
          if (fd !== null) {
            try {
              NodeFS.closeSync(fd);
            } catch {
              // ignore
            }
          }
        }
        if (flushDecoder) {
          const tail = decoder.end();
          if (tail) input.write({ type: channel, text: tail });
        }
      };
    };

    const tailers = [
      makeTailer(logPath, initialOffsets.log, "stdout"),
      makeTailer(stdoutLogPath, initialOffsets.stdout, "stdout"),
      makeTailer(stderrLogPath, initialOffsets.stderr, "stderr"),
    ];
    const drainAll = (flushDecoder: boolean) => {
      for (const tail of tailers) tail(flushDecoder);
    };
    let finished = false;
    const pollTimer = setInterval(() => drainAll(false), LOG_TAIL_POLL_MS);
    pollTimer.unref();

    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      clearInterval(pollTimer);
      drainAll(true);
      resolve(code);
    };

    child.once("error", (err) => {
      input.write({ type: "stderr", text: `ship-queue: failed to run deploy: ${err.message}\n` });
      finish(127);
    });
    child.once("close", (code, signal) => {
      finish(code ?? (signal ? 128 : 1));
    });
  });
}

export async function handlePeerDeploy(input: {
  readonly root: string;
  readonly deps: ShipQueueDeps;
  readonly payload: PeerShipQueueDeployPayload;
  readonly callerLabel: string;
  readonly platform?: NodeJS.Platform | undefined;
  readonly runDeploy?:
    | ((args: {
        readonly root: string;
        readonly primary: string;
        readonly repoSlug: string;
        readonly runId: string;
        readonly args: ReadonlyArray<string>;
        readonly platform?: NodeJS.Platform | undefined;
        readonly write: (event: PeerShipQueueDeployEvent) => void;
      }) => Promise<number>)
    | undefined;
  readonly write: (event: PeerShipQueueDeployEvent) => void;
}): Promise<void> {
  const { root, deps, payload, callerLabel, write } = input;
  if (!isSafeDeployWhere(payload.where)) {
    write({
      type: "stderr",
      text: `ship-queue: invalid deploy repository identifier '${payload.where}'\n`,
    });
    write({ type: "exit", code: 1 });
    return;
  }
  if (payload.env !== undefined && !VALID_DEPLOY_ENVS.has(payload.env)) {
    write({ type: "stderr", text: `ship-queue: invalid --env '${payload.env}'\n` });
    write({ type: "exit", code: 1 });
    return;
  }
  if (payload.sha !== undefined && !DEPLOY_SHA_RE.test(payload.sha)) {
    write({ type: "stderr", text: `ship-queue: invalid --sha '${payload.sha}'\n` });
    write({ type: "exit", code: 1 });
    return;
  }
  if (payload.runId !== undefined && !SAFE_RUN_ID_RE.test(payload.runId)) {
    write({ type: "stderr", text: `ship-queue: invalid --run-id '${payload.runId}'\n` });
    write({ type: "exit", code: 1 });
    return;
  }
  const primary = await resolveRegisteredPrimaryForDeploy(root, deps, payload.where);
  if (!primary) {
    write({
      type: "stderr",
      text: `ship-queue: unknown repo ${payload.where}: register it on this controller first\n`,
    });
    write({ type: "exit", code: 1 });
    return;
  }
  const repoSlug = (await resolveRepoSlug(deps.run, primary, "origin")) ?? payload.where;
  const runId =
    payload.runId?.trim() || `dep-${Date.now()}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  const actor = cleanText(payload.actor, 128) || `peer:${cleanText(callerLabel, 80) || "linked"}`;
  const threadId = cleanText(payload.threadId, 128);
  const args: string[] = [];
  if (payload.env) args.push("--env", payload.env);
  if (payload.sha) args.push("--sha", payload.sha.toLowerCase());
  if (threadId && SAFE_THREAD_ID_RE.test(threadId)) args.push("--thread-id", threadId);
  args.push("--actor", actor);
  if (payload.json) args.push("--json");
  const runner = input.runDeploy ?? runDetachedDeployFromLog;
  const exitCode = await runner({
    root,
    primary,
    repoSlug,
    runId,
    args,
    platform: input.platform,
    write,
  });
  write({ type: "exit", code: exitCode });
}
