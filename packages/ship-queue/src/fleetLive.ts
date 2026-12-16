// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- `ship-queue live`: every registered repo's live fleet check and the provision log, a page and an incident when what it finds changes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { hostsCommandManifestOverride, loadCiHostsManifest } from "./ciHosts.ts";
import type { SubcommandIo } from "./cliSubcommands.ts";
import { assessLive, writeLiveReport } from "./fleetLiveAssess.ts";
import {
  LIVE_RETRY_S,
  liveNotifyConfig,
  tryLiveNotices,
  type LiveNotifyPorts,
} from "./fleetLiveNotify.ts";
import { runLiveRepoCheck } from "./fleetLiveRepoCheck.ts";
import { jobsDir } from "./jobStore.ts";
import { claimLock, releaseLock } from "./processLocks.ts";
import { discoverRegisteredRepos } from "./repoRequirements.ts";
import { sshRemoteCommandRunner } from "./sshExec.ts";
import type { ShipQueueDeps } from "./types.ts";

const DEFAULT_EVERY_S = 3600;

export const liveDir = (root: string) => NodePath.join(root, "live");

function nowMsOf(deps: ShipQueueDeps): number {
  const parsed = Date.parse(deps.clock.now());
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/** `date +%Y-%m-%dT%H:%M:%S` in local time, as the queue's daemon log stamps a line. */
function logStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function notifyPorts(root: string, io: SubcommandIo, deps: ShipQueueDeps): LiveNotifyPorts {
  return {
    run: deps.run,
    runRemote: deps.runRemote ?? sshRemoteCommandRunner,
    env: io.env,
    nowMs: () => nowMsOf(deps),
    log: (line) =>
      NodeFS.appendFileSync(
        NodePath.join(root, "daemon.log"),
        `${logStamp(nowMsOf(deps))} ${line}\n`,
      ),
  };
}

function mtimeMs(path: string): number | null {
  try {
    const st = NodeFS.statSync(path);
    return st.isFile() ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

/** The last hosts update by job id, or a newer full `hosts update` log beside the queue's hosts. */
export function newestProvisionLog(root: string): string {
  let names: string[] = [];
  try {
    names = NodeFS.readdirSync(jobsDir(root));
  } catch {
    names = [];
  }
  const logs = names
    .filter((n) => mtimeMs(NodePath.join(jobsDir(root), n, "provision.log")) !== null)
    .toSorted((a, b) => {
      const na = Number.parseFloat(a);
      const nb = Number.parseFloat(b);
      const d = (Number.isFinite(na) ? na : 0) - (Number.isFinite(nb) ? nb : 0);
      return d !== 0 ? d : a < b ? -1 : a > b ? 1 : 0;
    });
  const last = logs[logs.length - 1];
  let newest = last === undefined ? "" : NodePath.join(jobsDir(root), last, "provision.log");
  const hostsLog = NodePath.join(root, "hosts", "provision.log");
  const hostsAt = mtimeMs(hostsLog);
  if (hostsAt !== null && (!newest || hostsAt > (mtimeMs(newest) ?? 0))) newest = hostsLog;
  return newest;
}

/** This host's name in the CI hosts manifest (the entry with no ssh alias), else its hostname. */
function localHostName(io: SubcommandIo): string {
  const loaded = loadCiHostsManifest({
    overridePath: hostsCommandManifestOverride(io.env),
    env: io.env,
  });
  const local = loaded.manifest?.hosts.find((h) => !h.ssh);
  return local?.name || NodeOS.hostname();
}

/** One whole run: every repo's check, the provision log, the page. 0 done; 2 could not run. */
export async function runLiveCheck(
  root: string,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  const d = liveDir(root);
  const repos = NodePath.join(d, "repos");
  try {
    NodeFS.mkdirSync(repos, { recursive: true });
  } catch {
    return 2;
  }
  const lock = NodePath.join(d, "lock");
  if (!claimLock(lock, deps.self, deps.isProcessAlive)) {
    io.stdout(`another live check holds ${lock}\n`);
    return 2;
  }
  try {
    for (const f of NodeFS.readdirSync(repos))
      NodeFS.rmSync(NodePath.join(repos, f), { force: true });
    for (const { repo, primary } of discoverRegisteredRepos(root)) {
      const out = NodePath.join(repos, `${repo}.out`);
      NodeFS.writeFileSync(out, "");
      const rc = await runLiveRepoCheck(
        {
          run: deps.run,
          env: io.env,
          liveDir: d,
          emit: (text) => NodeFS.appendFileSync(out, text),
        },
        repo,
        primary,
      );
      NodeFS.writeFileSync(NodePath.join(repos, `${repo}.rc`), `${rc}\n`);
    }
    io.stdout(
      assessLive(
        d,
        localHostName(io),
        newestProvisionLog(root),
        nowMsOf(deps),
        io.env.SHIP_QUEUE_LIVE_ISSUE_MARK?.trim() || undefined,
      ),
    );
    NodeFS.writeFileSync(NodePath.join(d, "checked"), `${Math.floor(nowMsOf(deps) / 1000)}\n`);
    await tryLiveNotices(d, liveNotifyConfig(io.env), notifyPorts(root, io, deps));
    writeLiveReport(d);
    return 0;
  } finally {
    releaseLock(lock, deps.self);
  }
}

/** `ship-queue live`: runs the check now and prints the report. */
export async function runLiveSubcommand(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  if (args.length > 0) {
    io.stderr("ship-queue: usage: live\n");
    return 1;
  }
  const rc = await runLiveCheck(root, io, deps);
  const report = NodePath.join(liveDir(root), "report.json");
  try {
    if (NodeFS.statSync(report).size > 0) io.stdout(NodeFS.readFileSync(report, "utf8"));
  } catch {
    // no report yet
  }
  return rc;
}

/** Seconds between scheduled checks: `SHIP_QUEUE_LIVE_EVERY_S`; never in a test root unless set. */
export function liveEverySeconds(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env.SHIP_QUEUE_LIVE_EVERY_S;
  if (raw !== undefined) return /^\s*-?\d+\s*$/.test(raw) ? Number.parseInt(raw, 10) : 0;
  return env.SHIP_QUEUE_TEST_ROOT ? 0 : DEFAULT_EVERY_S;
}

/** What the schedule keeps between ticks in one long-running queue process. */
export interface LiveScheduleState {
  /** Epoch seconds of the last check this process started. */
  at: number;
  running: Promise<void> | null;
}

function readSeconds(path: string): number {
  try {
    const n = Number.parseInt(NodeFS.readFileSync(path, "utf8").trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

const nonEmpty = (path: string) => {
  try {
    return NodeFS.statSync(path).size > 0;
  } catch {
    return false;
  }
};

/**
 * One tick of the schedule a long-running queue process calls: the check when the last is older than
 * `liveEverySeconds` (by the `checked` stamp, so a restarted process does not check at once), else a
 * pending page or incident note once `LIVE_RETRY_S` has passed since its last try. Starts the work in
 * the background and returns it, or null when nothing is due.
 */
export function tickLiveSchedule(
  root: string,
  io: SubcommandIo,
  deps: ShipQueueDeps,
  state: LiveScheduleState,
): Promise<void> | null {
  const every = liveEverySeconds(io.env);
  if (!(every > 0) || state.running) return null;
  const d = liveDir(root);
  const now = Math.floor(nowMsOf(deps) / 1000);
  let last = readSeconds(NodePath.join(d, "checked"));
  if (state.at > last) last = state.at;
  const ports = notifyPorts(root, io, deps);
  const quiet: SubcommandIo = { ...io, stdout: () => {} };
  let work: () => Promise<void>;
  if (now - last >= every) {
    state.at = now;
    work = async () => {
      await runLiveCheck(root, quiet, deps);
    };
  } else {
    let tried: number;
    if (nonEmpty(NodePath.join(d, "pending")))
      tried = readSeconds(NodePath.join(d, "pending.tried"));
    else if (nonEmpty(NodePath.join(d, "issue.pending")))
      tried = readSeconds(NodePath.join(d, "issue.tried"));
    else return null;
    if (now - tried < LIVE_RETRY_S) return null;
    work = async () => {
      const lock = NodePath.join(d, "lock");
      if (!claimLock(lock, deps.self, deps.isProcessAlive)) return;
      try {
        await tryLiveNotices(d, liveNotifyConfig(io.env), ports);
        writeLiveReport(d);
      } finally {
        releaseLock(lock, deps.self);
      }
    };
  }
  const running = work()
    .catch((err: unknown) =>
      ports.log(`live: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`),
    )
    .finally(() => {
      state.running = null;
    });
  state.running = running;
  return running;
}
