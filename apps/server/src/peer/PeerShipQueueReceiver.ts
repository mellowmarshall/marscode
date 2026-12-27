// oxlint-disable effecttsgo/node-builtin-import -- Controller-side ship-queue execution service for PeerLink-forwarded CLI commands (no SSH).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { PEER_LINK_SHIP_QUEUE_MAX_STATUS_RESPONSE_BYTES } from "@t3tools/contracts/peerLink";
import { requestChallengeOverride } from "@t3tools/ship-queue/challengeGate";
import {
  defaultDeps,
  resolveQueueRoot,
  runStatus,
  watchJobWithWorker,
  type CliIo,
} from "@t3tools/ship-queue/cli";
import { isJobId, readJob } from "@t3tools/ship-queue/jobStore";
import type { ShipQueueDeps } from "@t3tools/ship-queue/types";
import { cancelJob } from "@t3tools/ship-queue/worker";
import {
  launchDetachedWorker,
  resolveSystemdScopeRunner,
  withoutAppImageRuntime,
  withoutEphemeralTempDir,
  withoutTestOverrides,
  withoutUnsafeWorkerEnv,
} from "@t3tools/ship-queue/workerLauncher";
import { readCurrentWorkerVersion } from "@t3tools/ship-queue/workerVersion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { GuardGrantBroker } from "../devtools/GuardGrantBroker.ts";
import { GuardGrantBrokerService } from "../devtools/GuardGrantBrokerService.ts";
import type { GuardResolveInput } from "../devtools/GuardRequestResolver.ts";
import {
  createSpokeStateReader,
  decideSpokeApprovalOnController,
  readJobLogOnController,
  type PeerShipQueueApprovalDecideResult,
  type PeerShipQueueLogResult,
  type PeerShipQueueSpokeStateResult,
  type SpokeShipQueueJobSnapshot,
} from "./PeerShipQueueSpokeReceiver.ts";
import {
  handlePeerDeploy,
  resolveShipQueueBinary,
  type PeerShipQueueDeployEvent,
  type PeerShipQueueDeployPayload,
} from "./PeerShipQueueDeploy.ts";
import {
  handlePeerSubmit,
  type PeerShipQueueJsonResult,
  type PeerShipQueueSubmitPayload,
} from "./PeerShipQueueSubmit.ts";

export type {
  PeerShipQueueApprovalDecideResult,
  PeerShipQueueDeployPayload,
  PeerShipQueueJsonResult,
  PeerShipQueueLogResult,
  PeerShipQueueSpokeStateResult,
  PeerShipQueueSubmitPayload,
  SpokeShipQueueJobSnapshot,
};

const MAX_REASON_CHARS = 1_000;
const MAX_STATUS_LIMIT = 1_000;
const MAX_STATUS_IDS = 100;

export type PeerShipQueueStreamEvent = PeerShipQueueDeployEvent | { readonly type: "ping" };

export interface PeerShipQueueStatusPayload {
  readonly json: boolean;
  readonly all: boolean;
  readonly limit?: number | undefined;
  readonly ids: ReadonlyArray<string>;
}

export interface PeerShipQueueReceiverOptions {
  readonly queueRoot?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly broker?: GuardGrantBroker | undefined;
  readonly makeDeps?: ((root: string) => ShipQueueDeps) | undefined;
  readonly startWorker?: ((root: string, jobId?: string) => string) | undefined;
  readonly runDeploy?:
    | ((input: {
        readonly root: string;
        readonly primary: string;
        readonly repoSlug: string;
        readonly runId: string;
        readonly args: ReadonlyArray<string>;
        readonly write: (event: PeerShipQueueDeployEvent) => void;
      }) => Promise<number>)
    | undefined;
  readonly quietMs?: number | undefined;
  readonly waitForChange?:
    | ((root: string, id: string, signal?: AbortSignal) => () => Promise<void>)
    | undefined;
}

export class PeerShipQueueReceiver extends Context.Service<
  PeerShipQueueReceiver,
  {
    readonly submit: (
      input: PeerShipQueueSubmitPayload,
      callerLabel: string,
    ) => Promise<PeerShipQueueJsonResult>;
    readonly status: (input: PeerShipQueueStatusPayload) => Promise<PeerShipQueueJsonResult>;
    readonly cancel: (jobId: string) => Promise<PeerShipQueueJsonResult>;
    readonly watch: (
      jobId: string,
      write: (event: PeerShipQueueStreamEvent) => void,
      signal: AbortSignal,
    ) => Promise<void>;
    readonly resume: (
      input: {
        readonly jobId: string;
        readonly reason: string;
        readonly verb?: "resume" | "override" | undefined;
      },
      write: (event: PeerShipQueueStreamEvent) => void,
      signal: AbortSignal,
    ) => Promise<void>;
    readonly deploy: (
      input: PeerShipQueueDeployPayload,
      callerLabel: string,
      write: (event: PeerShipQueueStreamEvent) => void,
    ) => Promise<void>;
    readonly spokeState: (input: {
      readonly originSessionId: string;
      readonly trackedJobIds?: ReadonlyArray<string> | undefined;
    }) => Promise<PeerShipQueueSpokeStateResult>;
    readonly decideApproval: (input: {
      readonly originSessionId: string;
      readonly requestId: string;
      readonly resolve: GuardResolveInput;
    }) => Promise<PeerShipQueueApprovalDecideResult>;
    readonly readJobLog: (input: {
      readonly jobId: string;
      readonly includeLive?: boolean | undefined;
    }) => Promise<PeerShipQueueLogResult>;
  }
>()("t3/peer/PeerShipQueueReceiver") {}

export function defaultStartControllerWorker(
  root: string,
  platform: NodeJS.Platform,
  jobId?: string,
  deps?: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly launch?: typeof launchDetachedWorker | undefined;
    readonly resolveBin?: (() => string | null) | undefined;
  },
): string {
  const baseEnv = deps?.env ?? process.env;
  const staged = readCurrentWorkerVersion(root);
  if (staged?.entryPath) {
    try {
      const res = (deps?.launch ?? launchDetachedWorker)({
        root,
        cliPath: staged.entryPath,
        env: baseEnv,
        isAlive: defaultDeps(root).isProcessAlive,
        platform,
        ...(jobId ? { jobId } : {}),
      });
      return res.kind === "spawned" ? `worker=${res.via}` : `worker=running pid=${res.pid}`;
    } catch {
      return "worker=unavailable";
    }
  }
  const bin = (deps?.resolveBin ?? resolveShipQueueBinary)();
  if (!bin) return "worker=unavailable";
  try {
    const env: Record<string, string | undefined> = {
      ...withoutUnsafeWorkerEnv(
        withoutEphemeralTempDir(withoutTestOverrides(withoutAppImageRuntime(baseEnv)), platform),
      ),
      SHIP_QUEUE_ROOT: root,
    };
    const scope = resolveSystemdScopeRunner(platform, env);
    if (scope) {
      env.XDG_RUNTIME_DIR = scope.runtimeDir;
      if (scope.dbusAddress && !env.DBUS_SESSION_BUS_ADDRESS?.trim()) {
        env.DBUS_SESSION_BUS_ADDRESS = scope.dbusAddress;
      }
    }
    const workerArgv = scope
      ? [
          scope.bin,
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          "--description=ship-queue-worker:fallback",
          "-p",
          "TimeoutStopSec=5s",
          "--",
          bin,
          "work",
        ]
      : [bin, "work"];
    const setsid =
      platform === "linux"
        ? ["/usr/bin/setsid", "/bin/setsid"].find((p) => {
            try {
              return (
                NodeFS.statSync(p).isFile() && (NodeFS.accessSync(p, NodeFS.constants.X_OK), true)
              );
            } catch {
              return false;
            }
          })
        : undefined;
    const [command, args] = setsid
      ? [setsid, ["--fork", ...workerArgv]]
      : [workerArgv[0]!, workerArgv.slice(1)];
    const child = NodeChildProcess.spawn(command, args, {
      detached: true,
      stdio: "ignore",
      env,
      cwd: root,
    });
    child.unref();
    return scope ? "worker=systemd-scope" : "worker=detached";
  } catch {
    return "worker=unavailable";
  }
}

export function makePeerShipQueueReceiver(
  options: PeerShipQueueReceiverOptions = {},
): PeerShipQueueReceiver["Service"] {
  const root = options.queueRoot ?? resolveQueueRoot(process.env);
  const makeDeps = options.makeDeps ?? ((r: string) => defaultDeps(r));
  const platform = options.platform ?? "linux";
  const startWorker =
    options.startWorker ??
    ((r: string, jobId?: string) => defaultStartControllerWorker(r, platform, jobId));
  const branchLocks = new Map<string, Promise<unknown>>();
  const repoLocks = new Map<string, Promise<unknown>>();
  const inFlightWorktrees = new Set<string>();

  const withMapLock = async <T>(
    map: Map<string, Promise<unknown>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const previous = map.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(() => current);
    map.set(key, chain);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (map.get(key) === chain) map.delete(key);
    }
  };

  const withBranchLock = <T>(key: string, fn: () => Promise<T>) =>
    withMapLock(branchLocks, key, fn);
  const withRepoLock = <T>(repo: string, fn: () => Promise<T>) => withMapLock(repoLocks, repo, fn);

  const getDeps = () => {
    NodeFS.mkdirSync(root, { recursive: true });
    return makeDeps(root);
  };

  const submit: PeerShipQueueReceiver["Service"]["submit"] = (payload) =>
    handlePeerSubmit({
      root,
      deps: getDeps(),
      payload,
      startWorker,
      withBranchLock,
      withRepoLock,
      inFlightWorktrees,
      ...(options.broker
        ? { bindRemoteJob: (bindInput) => options.broker!.bindRemoteJob(bindInput) }
        : {}),
    });

  const status: PeerShipQueueReceiver["Service"]["status"] = async (input) => {
    if (input.all) {
      return {
        httpStatus: 400,
        exitCode: 64,
        stdout: "",
        stderr: `ship-queue: status --all is not supported over PeerLink; use --limit N (max ${MAX_STATUS_LIMIT})\n`,
      };
    }
    const args: string[] = [];
    if (input.json) args.push("--json");
    if (input.limit !== undefined) {
      if (!Number.isInteger(input.limit) || input.limit <= 0 || input.limit > MAX_STATUS_LIMIT) {
        return {
          httpStatus: 400,
          exitCode: 64,
          stdout: "",
          stderr: `ship-queue: status --limit must be an integer between 1 and ${MAX_STATUS_LIMIT}\n`,
        };
      }
      args.push("--limit", String(input.limit));
    }
    if (input.ids.length > MAX_STATUS_IDS) {
      return {
        httpStatus: 400,
        exitCode: 64,
        stdout: "",
        stderr: `ship-queue: too many job IDs (max ${MAX_STATUS_IDS})\n`,
      };
    }
    for (const id of input.ids) {
      if (isJobId(id)) args.push(id);
    }
    let stdout = "";
    let stderr = "";
    const deps = getDeps();
    const exitCode = runStatus(
      deps,
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
        env: process.env,
        cwd: root,
      },
      args,
    );
    if (Buffer.byteLength(stdout, "utf8") > PEER_LINK_SHIP_QUEUE_MAX_STATUS_RESPONSE_BYTES) {
      return {
        httpStatus: 413,
        exitCode: 1,
        stdout: "",
        stderr: "ship-queue: status output exceeds maximum PeerLink response size\n",
      };
    }
    return { httpStatus: 200, exitCode, stdout, stderr };
  };

  const cancel: PeerShipQueueReceiver["Service"]["cancel"] = async (jobId) => {
    const deps = getDeps();
    if (!isJobId(jobId) || !readJob(root, jobId)) {
      return {
        httpStatus: 200,
        exitCode: 64,
        stdout: "",
        stderr: `ship-queue: no such job: ${jobId} in ${root}\n`,
      };
    }
    const res = cancelJob(deps, jobId);
    return res.ok
      ? { httpStatus: 200, exitCode: 0, stdout: `${res.message}\n`, stderr: "" }
      : { httpStatus: 200, exitCode: 1, stdout: "", stderr: `${res.message}\n` };
  };

  const streamWatch = async (
    deps: ShipQueueDeps,
    jobId: string,
    write: (event: PeerShipQueueStreamEvent) => void,
    signal: AbortSignal,
    initialLaunchedAt: string | null = null,
  ) => {
    const io: CliIo = {
      stdout: (text) => write({ type: "stdout", text }),
      stderr: (text) => write({ type: "stderr", text }),
      env: process.env,
      cwd: root,
    };
    const code = await watchJobWithWorker(
      deps,
      io,
      jobId,
      {
        quietMs: options.quietMs,
        signal,
        ...(options.waitForChange
          ? { waitForChange: (r, id) => options.waitForChange!(r, id, signal) }
          : {}),
      },
      startWorker,
      initialLaunchedAt,
    );
    if (!signal.aborted) {
      write({ type: "exit", code });
    }
  };

  const watch: PeerShipQueueReceiver["Service"]["watch"] = async (jobId, write, signal) => {
    const deps = getDeps();
    if (!isJobId(jobId) || !readJob(root, jobId)) {
      write({ type: "stderr", text: `ship-queue: no such job: ${jobId} in ${root}\n` });
      write({ type: "exit", code: 64 });
      return;
    }
    await streamWatch(deps, jobId, write, signal);
  };

  const resume: PeerShipQueueReceiver["Service"]["resume"] = async (input, write, signal) => {
    const deps = getDeps();
    const verb = input.verb === "override" ? "override" : "resume";
    if (!isJobId(input.jobId) || !input.reason.trim()) {
      write({ type: "stderr", text: `usage: ship-queue ${verb} JOB --reason "<why>"\n` });
      write({ type: "exit", code: 64 });
      return;
    }
    const reason = input.reason.slice(0, MAX_REASON_CHARS);
    const res = requestChallengeOverride(root, input.jobId, reason, deps.clock);
    if (!res.ok) {
      write({ type: "stderr", text: `${res.message}\n` });
      write({ type: "exit", code: 1 });
      return;
    }
    write({ type: "stdout", text: `${res.message}\n` });
    startWorker(root, input.jobId);
    await streamWatch(deps, input.jobId, write, signal, deps.clock.now());
  };

  const deploy: PeerShipQueueReceiver["Service"]["deploy"] = (payload, callerLabel, write) =>
    handlePeerDeploy({
      root,
      deps: getDeps(),
      payload,
      callerLabel,
      platform,
      runDeploy: options.runDeploy,
      write,
    });

  const readSpokeState = createSpokeStateReader(root, options.broker);
  const spokeState: PeerShipQueueReceiver["Service"]["spokeState"] = async (input) =>
    readSpokeState({
      originSessionId: input.originSessionId,
      trackedJobIds: input.trackedJobIds,
    });

  const decideApproval: PeerShipQueueReceiver["Service"]["decideApproval"] = (input) =>
    decideSpokeApprovalOnController({
      root,
      broker: options.broker,
      originSessionId: input.originSessionId,
      requestId: input.requestId,
      resolve: input.resolve,
    });

  const readJobLog: PeerShipQueueReceiver["Service"]["readJobLog"] = async (input) =>
    readJobLogOnController({
      root,
      jobId: input.jobId,
      includeLive: input.includeLive,
    });

  return PeerShipQueueReceiver.of({
    submit,
    status,
    cancel,
    watch,
    resume,
    deploy,
    spokeState,
    decideApproval,
    readJobLog,
  });
}

const makeReceiverLayer = (options?: PeerShipQueueReceiverOptions) =>
  Layer.effect(
    PeerShipQueueReceiver,
    Effect.gen(function* () {
      const platform = options?.platform ?? (yield* HostProcess.Platform);
      const brokerOpt = yield* Effect.serviceOption(GuardGrantBrokerService);
      const broker =
        options?.broker ?? (Option.isSome(brokerOpt) ? brokerOpt.value.broker : undefined);
      return makePeerShipQueueReceiver({ ...options, platform, broker });
    }),
  );

export const layerReceiver = makeReceiverLayer();
