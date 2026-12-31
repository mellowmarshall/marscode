import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { clearToolPathCache, execJsonTool } from "../devtools/CliProcessExec.ts";
import { execFileSafe } from "../devtools/fleet/LocalProcessInspect.ts";
import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";
import * as ProcessLauncher from "./ProcessLauncher.ts";
import { runServerProcess, spawnServerChild } from "./serverChildProcess.ts";
import * as SpawnWorker from "./SpawnWorker.ts";

function cleanNodeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_OPTIONS;
  return env;
}

async function withPrependedPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const origPath = process.env.PATH;
  process.env.PATH = `${dir}:${origPath ?? ""}`;
  clearToolPathCache();
  try {
    return await fn();
  } finally {
    process.env.PATH = origPath;
    clearToolPathCache();
  }
}

async function runAbortedProcess(isLinux: boolean) {
  const ac = new AbortController();
  const promise = runServerProcess(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    env: cleanNodeEnv(),
    detached: isLinux,
    signal: ac.signal,
  });
  queueMicrotask(() => ac.abort());
  return await promise;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

describe("serverChildProcess", () => {
  it.live("falls back cleanly when no Linux ProcessLauncher is active", () =>
    Effect.gen(function* () {
      expect(ProcessLauncher.activeProcessLauncherSpawner()).toBeUndefined();
      const res = yield* Effect.promise(() =>
        runServerProcess(process.execPath, ["-e", 'process.stdout.write("ok")'], {
          env: cleanNodeEnv(),
        }),
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("ok");
      expect(res.timedOut).toBe(false);
      expect(res.aborted).toBe(false);
    }),
  );

  it.live(
    "enforces timeout, abort, stdin, EPIPE safety, stdout overflow, ENOENT, sync spawn error, and execFileSafe exitCode",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        const isLinux = platform === "linux";
        const env = cleanNodeEnv();

        const stdinRes = yield* Effect.promise(() =>
          runServerProcess(
            process.execPath,
            [
              "-e",
              'let s=""; process.stdin.on("data", d => s += d); process.stdin.on("end", () => process.stdout.write(s.toUpperCase()));',
            ],
            { env, stdin: "hello-launcher" },
          ),
        );
        expect(stdinRes.exitCode).toBe(0);
        expect(stdinRes.stdout).toBe("HELLO-LAUNCHER");

        // Regression (R2 HIGH #1): large stdin to an immediately-exiting child must not crash on EPIPE
        const epipeRes = yield* Effect.promise(() =>
          runServerProcess(process.execPath, ["-e", "process.exit(0)"], {
            env,
            stdin: "x".repeat(256 * 1024),
          }),
        );
        expect(epipeRes.exitCode).toBe(0);

        const timeoutRes = yield* Effect.promise(() =>
          runServerProcess(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
            env,
            detached: isLinux,
            timeoutMs: 150,
          }),
        );
        expect(timeoutRes.timedOut).toBe(true);

        const abortRes = yield* Effect.promise(() => runAbortedProcess(isLinux));
        expect(abortRes.aborted).toBe(true);

        const overflowRes = yield* Effect.promise(() =>
          runServerProcess(process.execPath, ["-e", 'process.stdout.write("x".repeat(2048))'], {
            env,
            maxStdoutBytes: 128,
            failOnStdoutOverflow: true,
          }),
        );
        expect(overflowRes.outputExceeded).toBe(true);

        // Regression (#5): execFileSafe must return exitCode !== 0 when ok === false on maxBuffer overflow
        const safeOverflow = yield* Effect.promise(() =>
          execFileSafe("/bin/sh", ["-c", 'head -c 512 /dev/zero | tr "\\0" x'], 5_000, 64),
        );
        expect(safeOverflow.ok).toBe(false);
        expect(safeOverflow.exitCode).toBe(1);

        const missingRes = yield* Effect.promise(() =>
          runServerProcess("/nonexistent/marscode-missing-bin-xyz", []),
        );
        expect(missingRes.errnoCode).toBe("ENOENT");
        expect(missingRes.error).toBeDefined();

        // Regression (#4): synchronous NodeChildProcess.spawn throw (NUL byte) must resolve with error, not reject
        const invalidArgRes = yield* Effect.promise(() => runServerProcess("bad\0bin", []));
        expect(invalidArgRes.exitCode).toBeNull();
        expect(invalidArgRes.error).toBeDefined();
      }),
  );

  it.live(
    "routes runServerProcess, CliProcessExec, execFileSafe, and spawnServerChild through the Linux ProcessLauncher helper and cleans up detached groups, hung pipes, and late spawns",
    () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform !== "linux") return;

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scope = yield* Scope.make();
        const tmpDir = yield* fs.makeTempDirectory({ prefix: "marscode-launcher-test-" });

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const layer = ProcessLauncher.layerServer.pipe(
              Layer.provide(SpawnWorker.layerServer),
              Layer.provide(NodeServices.layer),
            );
            const ctx = yield* Layer.buildWithScope(layer, scope);
            const launcher = Context.get(ctx, ProcessLauncher.ProcessLauncher);
            const realSpawner = Context.get(ctx, ChildProcessSpawner.ChildProcessSpawner);
            const launcherPid = yield* launcher.currentPid;
            expect(launcherPid).toBeTypeOf("number");
            expect(launcherPid).not.toBe(process.pid);
            expect(ProcessLauncher.activeProcessLauncherSpawner()).toBeDefined();

            const env = cleanNodeEnv();

            // 1. runServerProcess (detached) must have launcherPid as PPID, never process.pid
            const directRes = yield* Effect.promise(() =>
              runServerProcess(
                process.execPath,
                ["-e", "process.stdout.write(String(process.ppid))"],
                { env, detached: true },
              ),
            );
            expect(directRes.exitCode).toBe(0);
            expect(Number(directRes.stdout.trim())).toBe(launcherPid);
            expect(Number(directRes.stdout.trim())).not.toBe(process.pid);

            // 2. execFileSafe (used by NativeServersScanner / Docker checks) must launch via ProcessLauncher
            const safeRes = yield* Effect.promise(() =>
              execFileSafe("/bin/sh", ["-c", 'printf %s "$PPID"'], 5_000),
            );
            expect(safeRes.ok).toBe(true);
            expect(Number(safeRes.stdout.trim())).toBe(launcherPid);

            // 3. CliProcessExec.execJsonTool (detached) must launch via ProcessLauncher
            const toolName = "marscode-ppid-probe";
            const toolPath = path.join(tmpDir, toolName);
            yield* fs.writeFileString(toolPath, '#!/bin/sh\nprintf "{\\"ppid\\":%s}" "$PPID"\n');
            yield* fs.chmod(toolPath, 0o755);
            const cliRes = yield* Effect.promise(() =>
              withPrependedPath(tmpDir, () => execJsonTool(toolName, [], { timeoutMs: 5_000 })),
            );
            expect(cliRes.ok).toBe(true);
            expect((cliRes.data as { ppid?: number })?.ppid).toBe(launcherPid);

            // 4. spawnServerChild (used by PeerNameLookup) must launch via ProcessLauncher; await both exit and stdout end
            const spawnedPpid = yield* Effect.promise(
              () =>
                new Promise<number>((resolve, reject) => {
                  const child = spawnServerChild(
                    process.execPath,
                    ["-e", "process.stdout.write(String(process.ppid))"],
                    { env, stdio: ["ignore", "pipe", "pipe"] },
                  );
                  let out = "";
                  let exited = false;
                  let ended = false;
                  const maybeResolve = () => {
                    if (exited && ended) resolve(Number(out.trim()));
                  };
                  child.stdout?.on("data", (chunk: Buffer) => {
                    out += chunk.toString("utf8");
                  });
                  child.stdout?.once("end", () => {
                    ended = true;
                    maybeResolve();
                  });
                  child.once("error", reject);
                  child.once("exit", () => {
                    exited = true;
                    maybeResolve();
                  });
                }),
            );
            expect(spawnedPpid).toBe(launcherPid);

            // 5. Timeout, abort, stdin, EPIPE, and ENOENT through ProcessLauncher
            const stdinThroughLauncher = yield* Effect.promise(() =>
              runServerProcess(
                process.execPath,
                [
                  "-e",
                  'let s=""; process.stdin.on("data", d => s += d); process.stdin.on("end", () => process.stdout.write(s));',
                ],
                { env, stdin: "via-proxy" },
              ),
            );
            expect(stdinThroughLauncher.exitCode).toBe(0);
            expect(stdinThroughLauncher.stdout).toBe("via-proxy");

            const epipeThroughLauncher = yield* Effect.promise(() =>
              runServerProcess(process.execPath, ["-e", "process.exit(0)"], {
                env,
                stdin: "x".repeat(256 * 1024),
              }),
            );
            expect(epipeThroughLauncher.exitCode).toBe(0);

            const timeoutThroughLauncher = yield* Effect.promise(() =>
              runServerProcess(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
                env,
                detached: true,
                timeoutMs: 150,
              }),
            );
            expect(timeoutThroughLauncher.timedOut).toBe(true);

            const abortThroughLauncher = yield* Effect.promise(() => runAbortedProcess(true));
            expect(abortThroughLauncher.aborted).toBe(true);

            const missingThroughLauncher = yield* Effect.promise(() =>
              runServerProcess("/nonexistent/marscode-launcher-missing-bin-xyz", []),
            );
            expect(missingThroughLauncher.errnoCode).toBe("ENOENT");

            // 6. Regression (R1 #2 & #3): detached leader exits on SIGTERM while a SIGTERM-ignoring
            // grandchild holds stdout open -> runServerProcess settles cleanly AND SIGKILL kills the grandchild
            const gcPidFile = path.join(tmpDir, "grandchild.pid");
            const gcRes = yield* Effect.promise(() =>
              runServerProcess(
                "/bin/sh",
                [
                  "-c",
                  `trap "" TERM; sleep 30 & echo $! > "${gcPidFile}"; trap "exit 0" TERM; while :; do sleep 1; done`,
                ],
                { env, detached: true, timeoutMs: 250 },
              ),
            );
            expect(gcRes.timedOut).toBe(true);
            const gcPidText = yield* fs.readFileString(gcPidFile);
            const gcPid = Number(gcPidText.trim());
            expect(Number.isInteger(gcPid) && gcPid > 1).toBe(true);
            yield* Effect.promise(() =>
              expect.poll(() => isPidAlive(gcPid), { timeout: 4_000 }).toBe(false),
            );

            // 7. Regression (R2 HIGH #2): spawn completes AFTER finish() (drainGraceTimer) ->
            // post-finish cleanup must still escalate to SIGKILL on a SIGTERM-ignoring process
            const releaseSpawn = yield* Deferred.make<void>();
            const latePidRef: { pid: number | undefined } = { pid: undefined };
            const gatedSpawner = ChildProcessSpawner.make((command) =>
              Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* Deferred.await(releaseSpawn);
                  const handle = yield* Effect.provideService(
                    realSpawner.spawn(command),
                    NonBlockingSpawner.InterruptiblePathChecks,
                    false,
                  );
                  latePidRef.pid = handle.pid;
                  return handle;
                }),
              ),
            );
            const lateRes = yield* Effect.promise(() =>
              runServerProcess("/bin/sh", ["-c", 'trap "" TERM; sleep 30'], {
                env,
                detached: true,
                timeoutMs: 50,
                spawner: gatedSpawner,
              }),
            );
            expect(lateRes.timedOut).toBe(true);
            expect(latePidRef.pid).toBeUndefined();
            yield* Deferred.succeed(releaseSpawn, undefined);
            yield* Effect.promise(() =>
              expect.poll(() => latePidRef.pid !== undefined, { timeout: 4_000 }).toBe(true),
            );
            const latePid = latePidRef.pid!;
            yield* Effect.promise(() =>
              expect.poll(() => isPidAlive(latePid), { timeout: 5_000 }).toBe(false),
            );
          }),
          Effect.gen(function* () {
            yield* fs.remove(tmpDir, { recursive: true, force: true }).pipe(Effect.ignore);
            yield* Scope.close(scope, Exit.void);
          }),
        );

        // Finalizer must unregister the spawner cleanly
        expect(ProcessLauncher.activeProcessLauncherSpawner()).toBeUndefined();
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
