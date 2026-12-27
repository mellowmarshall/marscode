// oxlint-disable effecttsgo/node-builtin-import -- Detached ship-queue controller worker launch helper shared by PeerShipQueueReceiver.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { defaultDeps } from "@t3tools/ship-queue/cli";
import {
  launchDetachedWorker,
  resolveSystemdScopeRunner,
  withoutAppImageRuntime,
  withoutEphemeralTempDir,
  withoutTestOverrides,
  withoutUnsafeWorkerEnv,
} from "@t3tools/ship-queue/workerLauncher";
import { readCurrentWorkerVersion } from "@t3tools/ship-queue/workerVersion";

import { resolveShipQueueBinary } from "./PeerShipQueueDeploy.ts";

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
