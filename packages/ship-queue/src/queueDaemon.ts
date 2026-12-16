// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- `ship-queue daemon`: advances due jobs, runs each idle repo's `ship_idle` step, and runs the host sweep on schedule; `daemon-unit` installs it as a systemd user unit.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { loadDeployRepo } from "./deployCli.ts";
import { extractBaseStepTree } from "./declarationValidation.ts";
import { repoKey } from "./jobStore.ts";
import { claimLock, releaseLock } from "./processLocks.ts";
import { discoverRegisteredRepos } from "./repoRequirements.ts";
import { runLocalStep } from "./stepRunner.ts";
import type { ShipQueueDeps } from "./types.ts";
import { openJobsByRepo, runDueWork } from "./worker.ts";
import { runSweepSubcommand } from "./worktreeSweep.ts";

const TICK_MS = 2_000;
const IDLE_STEP_TIMEOUT_MS = 30 * 60_000;
export const DAEMON_UNIT = "ship-queue-daemon.service";

function everySeconds(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** A line to `<root>/daemon.log`, as the legacy daemon's `dlog`. */
function dlog(root: string, now: string, text: string): void {
  NodeFS.appendFileSync(NodePath.join(root, "daemon.log"), `${now} ${text}\n`);
}

/** The daemon's idle schedule: when each repo last started its idle step, and the ones running. */
export interface IdleState {
  readonly lastAt: Map<string, number>;
  readonly running: Map<string, Promise<void>>;
}

/** One repo's `ship_idle`, from the base's step scripts, in its primary checkout, as a plain step. */
async function runIdleStep(
  root: string,
  io: SubcommandIo,
  deps: ShipQueueDeps,
  repo: string,
  primary: string,
): Promise<void> {
  const loaded = await loadDeployRepo(root, primary, deps);
  if (typeof loaded === "string" || !loaded.decl.idle.trim()) return;
  const stepTree = NodePath.join(root, "repos", repoKey(repo), "idle-steps");
  NodeFS.rmSync(stepTree, { recursive: true, force: true });
  const extracted = await extractBaseStepTree({
    run: deps.run,
    primary: loaded.primary,
    baseSha: loaded.sha,
    decl: loaded.decl,
    destDir: stepTree,
  });
  if (!extracted.ok) return;
  dlog(root, deps.clock.now(), `idle step for ${repo}`);
  const res = await runLocalStep({
    mode: "plain",
    ctx: {
      jobId: "idle",
      repo,
      primary: loaded.primary,
      worktree: loaded.primary,
      branch: "",
      baseRef: loaded.decl.baseRef || loaded.ref,
      baseSha: loaded.sha,
      ghRepo: loaded.decl.ghRepo,
      queueRoot: root,
      stepTree,
      dataRoot: io.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "",
    },
    cmdline: loaded.decl.idle.trim(),
    cwd: loaded.primary,
    timeoutMs: IDLE_STEP_TIMEOUT_MS,
    run: deps.run,
  });
  dlog(root, deps.clock.now(), `idle step for ${repo} exit=${res.exitCode}`);
}

/**
 * Starts each registered repo's idle step, at most every SHIP_QUEUE_IDLE_EVERY_S (600 s), while
 * it has no open job and no idle step still running; never waits for one. Returns the ones started.
 */
export function startIdleSteps(
  root: string,
  io: SubcommandIo,
  deps: ShipQueueDeps,
  state: IdleState,
): ReadonlyArray<Promise<void>> {
  const every = everySeconds(io.env.SHIP_QUEUE_IDLE_EVERY_S, 600);
  const now = Math.floor(Date.parse(deps.clock.now()) / 1000);
  // A repo with an open job is not idle; repos are matched by their directory key.
  const open = new Set([...openJobsByRepo(root).keys()].map((r) => repoKey(r).toLowerCase()));
  const started: Promise<void>[] = [];
  for (const { repo, primary } of discoverRegisteredRepos(root)) {
    if (open.has(repoKey(repo).toLowerCase()) || state.running.has(repo)) continue;
    if (now - (state.lastAt.get(repo) ?? 0) < every) continue;
    state.lastAt.set(repo, now);
    const run = runIdleStep(root, io, deps, repo, primary)
      .catch((err: unknown) =>
        dlog(root, deps.clock.now(), `idle step for ${repo}: ${String(err)}`),
      )
      .finally(() => state.running.delete(repo));
    state.running.set(repo, run);
    started.push(run);
  }
  return started;
}

/** The loop; returns only when it cannot hold the daemon lock (another daemon runs). */
export async function runDaemon(
  root: string,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  const lock = NodePath.join(root, "daemon.json");
  if (!claimLock(lock, deps.self, deps.isProcessAlive)) {
    io.stdout("ship-queue: a daemon is already running\n");
    return 0;
  }
  const idle: IdleState = { lastAt: new Map(), running: new Map() };
  const sweepEvery = everySeconds(io.env.SHIP_QUEUE_SWEEP_EVERY_S, 1800);
  let sweepAt = 0;
  let sweeping: Promise<unknown> | null = null;
  const quiet: SubcommandIo = {
    ...io,
    stdout: () => {},
    stderr: (t) => dlog(root, deps.clock.now(), t.trimEnd()),
  };
  try {
    for (;;) {
      const res = await runDueWork(deps);
      for (const id of res.ended) io.stdout(`ended job=${id}\n`);
      startIdleSteps(root, io, deps, idle);
      const now = Math.floor(Date.parse(deps.clock.now()) / 1000);
      if (!sweeping && now - sweepAt >= sweepEvery) {
        sweepAt = now;
        sweeping = runSweepSubcommand(root, [], quiet, deps)
          .catch((err: unknown) => dlog(root, deps.clock.now(), `sweep: ${String(err)}`))
          .finally(() => {
            sweeping = null;
          });
      }
      await new Promise((resolve) => setTimeout(resolve, TICK_MS));
    }
  } finally {
    releaseLock(lock, deps.self);
  }
}

/**
 * `ship-queue daemon-unit`: the daemon under a systemd user unit (restarted when it fails, started
 * at login), with the SHIP_QUEUE_* environment it was installed with, as the legacy unit was.
 */
export function resolveDaemonCliPath(cliPath: string): string {
  const normalized = NodePath.normalize(cliPath);
  if (
    NodePath.basename(normalized) === "bin.mjs" &&
    NodePath.basename(NodePath.dirname(normalized)) === "dist"
  ) {
    const releaseDir = NodePath.dirname(NodePath.dirname(normalized));
    const releasesDir = NodePath.dirname(releaseDir);
    if (
      NodePath.basename(releasesDir) === ".releases" &&
      NodePath.basename(releaseDir).startsWith("ship-queue.")
    ) {
      const stable = NodePath.join(NodePath.dirname(releasesDir), "ship-queue", "dist", "bin.mjs");
      try {
        if (NodeFS.statSync(stable).isFile()) return stable;
      } catch {
        // fall back to current cliPath
      }
    }
  }
  return cliPath;
}

export function runDaemonUnit(root: string, io: SubcommandIo, cliPath: string): number {
  const systemctl = "systemctl";
  const env = { ...process.env, ...io.env };
  if (NodeChildProcess.spawnSync(systemctl, ["--user", "show-environment"], { env }).status !== 0) {
    io.stderr("ship-queue: no user systemd here: run `ship-queue daemon` on its own\n");
    return 1;
  }
  const dir = NodePath.join(
    io.env.XDG_CONFIG_HOME ?? NodePath.join(io.env.HOME ?? NodeOS.homedir(), ".config"),
    "systemd",
    "user",
  );
  NodeFS.mkdirSync(dir, { recursive: true });
  const keep = Object.entries(io.env).filter(
    ([k, v]) => k.startsWith("SHIP_QUEUE_") && v !== undefined,
  );
  const envFile = NodePath.join(root, "daemon.env");
  NodeFS.writeFileSync(
    envFile,
    keep.map(([k, v]) => `${k}="${String(v).replace(/[\\"]/g, "\\$&")}"\n`).join(""),
  );
  const execCliPath = resolveDaemonCliPath(cliPath);
  const unit = [
    "[Unit]",
    "Description=ship queue daemon",
    "",
    "[Service]",
    `EnvironmentFile=${envFile}`,
    `ExecStart=${process.execPath} ${execCliPath} daemon`,
    "Restart=on-failure",
    "RestartSec=10",
    "KillMode=process",
    `StandardOutput=append:${NodePath.join(root, "daemon.log")}`,
    `StandardError=append:${NodePath.join(root, "daemon.log")}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  const path = NodePath.join(dir, DAEMON_UNIT);
  let old = "";
  try {
    old = NodeFS.readFileSync(path, "utf8");
  } catch {
    old = "";
  }
  if (old !== unit) {
    NodeFS.writeFileSync(path, unit);
    if (NodeChildProcess.spawnSync(systemctl, ["--user", "daemon-reload"], { env }).status !== 0) {
      io.stderr(`ship-queue: systemctl --user daemon-reload failed\n`);
      return 1;
    }
  }
  if (
    NodeChildProcess.spawnSync(systemctl, ["--user", "enable", DAEMON_UNIT], { env }).status !== 0
  ) {
    io.stderr(`ship-queue: systemctl --user enable ${DAEMON_UNIT} failed\n`);
    return 1;
  }
  io.stdout(`installed and enabled ${path}; the next daemon start runs through it\n`);
  return 0;
}
