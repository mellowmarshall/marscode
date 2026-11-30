// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Detached `ship-queue deploy` process spawning, 0600 approval envelope IO, and spawn-error rollback.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { SignedDeployApprovalEnvelope } from "@t3tools/guard-protocol/deploy-approval";
import {
  cleanupManagedDeployApprovalFile,
  readRepoDeployState,
  repoDeployApprovalsDir,
  writeRepoDeployState,
  type DeployEnvTarget,
} from "@t3tools/ship-queue/deployState";

export type DeployProcessSpawner = (input: {
  readonly queueRoot: string;
  readonly primary: string;
  readonly env: DeployEnvTarget;
  readonly sha: string;
  readonly runId: string;
  readonly logPath: string;
  readonly approvalFile?: string | undefined;
  readonly threadId?: string | undefined;
  readonly actor?: string | undefined;
}) => { readonly pid: number | undefined };

export function writeDeployApprovalFile(
  queueRoot: string,
  repoKey: string,
  runId: string,
  envelope: SignedDeployApprovalEnvelope,
): string {
  const dir = repoDeployApprovalsDir(queueRoot, repoKey);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = NodePath.join(dir, `${runId}.json`);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(envelope, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    NodeFS.renameSync(tmpPath, filePath);
  } finally {
    try {
      NodeFS.unlinkSync(tmpPath);
    } catch {
      // already renamed
    }
  }
  return filePath;
}

export function recordDeploySpawnError(input: {
  readonly queueRoot: string;
  readonly repoKey: string;
  readonly runId: string;
  readonly logPath: string;
  readonly approvalFile?: string | undefined;
  readonly err: Error;
}): void {
  cleanupManagedDeployApprovalFile(input.queueRoot, input.repoKey, input.approvalFile);
  const message = `failed to spawn deploy process: ${input.err.message}`;
  try {
    NodeFS.mkdirSync(NodePath.dirname(input.logPath), { recursive: true });
    NodeFS.appendFileSync(input.logPath, `ship-queue: ${message}\n`, "utf8");
  } catch {
    // ignore log write failures during spawn error handling
  }
  try {
    const fresh = readRepoDeployState(input.queueRoot, input.repoKey);
    if (!fresh?.activeRun || fresh.activeRun.runId !== input.runId) return;
    writeRepoDeployState(input.queueRoot, input.repoKey, {
      ...fresh,
      activeRun: null,
      lastRun: {
        ...fresh.activeRun,
        status: "failed",
        endedAt: new Date().toISOString(),
        exitCode: 127,
        error: message,
      },
    });
  } catch {
    // ignore state write failures during spawn error handling
  }
}

export function spawnDetachedDeployProcess(
  input: Parameters<DeployProcessSpawner>[0] & {
    readonly repoKey: string;
    readonly spawnEnv?: Readonly<Record<string, string | undefined>> | undefined;
  },
): {
  readonly pid: number | undefined;
} {
  const cliPath = NodeURL.fileURLToPath(import.meta.resolve("@t3tools/ship-queue/cli"));
  const args = [
    cliPath,
    "deploy",
    input.primary,
    "--env",
    input.env,
    "--sha",
    input.sha,
    "--run-id",
    input.runId,
    "--log-file",
    input.logPath,
    ...(input.approvalFile ? ["--approval-file", input.approvalFile] : []),
    ...(input.threadId ? ["--thread-id", input.threadId] : []),
    ...(input.actor ? ["--actor", input.actor] : []),
  ];
  NodeFS.mkdirSync(NodePath.dirname(input.logPath), { recursive: true });
  const logFd = NodeFS.openSync(input.logPath, "a", 0o600);
  try {
    const child = NodeChildProcess.spawn(process.execPath, args, {
      cwd: input.primary,
      env: { ...process.env, ...input.spawnEnv, SHIP_QUEUE_ROOT: input.queueRoot },
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.on("error", (err) => {
      recordDeploySpawnError({
        queueRoot: input.queueRoot,
        repoKey: input.repoKey,
        runId: input.runId,
        logPath: input.logPath,
        approvalFile: input.approvalFile,
        err,
      });
    });
    child.unref();
    return { pid: child.pid };
  } finally {
    NodeFS.closeSync(logFd);
  }
}
