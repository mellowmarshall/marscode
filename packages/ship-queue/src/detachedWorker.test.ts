// oxlint-disable effecttsgo/node-builtin-import -- Out-of-process proof that a queue job outlives its submitter and its first watcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  findUnsafeWorkerEnvKey,
  UNSAFE_WORKER_ENV_KEYS,
  UNSAFE_WORKER_ENV_PREFIXES,
} from "@t3tools/host-guards/t3-server-trust";
import { cleanupTempHomes, tempHomeEnv } from "@t3tools/guard-protocol/testing/cli-home";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runShipQueueCli } from "./cli.ts";
import { jobsDir, readJob, readLog } from "./jobStore.ts";
import { isProcessAlive } from "./processIdentity.ts";
import { pruneDeadWorkerLocks, versionWorkerLockPath, workerLockPath } from "./processLocks.ts";
import {
  launchDetachedWorker,
  resolveSystemdScopeRunner,
  withoutAppImageRuntime,
  withoutEphemeralTempDir,
  withoutTestOverrides,
  withoutUnsafeWorkerEnv,
} from "./workerLauncher.ts";
import { isExecutableFile, resolveWorkerNodeBinary } from "./workerNodeBinary.ts";
import {
  isOwnedWorkerScopeUnit,
  parseTransientScopeFromCgroup,
  stopDeadWorkerScopeUnit,
} from "./workerScope.ts";
import { stageWorkerVersion } from "./workerVersion.ts";

const CLI = NodePath.join(import.meta.dirname, "cli.ts");
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  cleanupTempHomes();
});

// A stand-in for `gh` on PATH: pull requests as files, squash merges into the bare fixture remote.
const FAKE_GH = String.raw`#!/usr/bin/env bash
set -euo pipefail
state=$FAKE_GH_STATE; remote=$FAKE_GH_REMOTE
mkdir -p "$state/prs" "$state/bodies"
sub="$1 $2"; shift 2
first=""; head=""; base=""; title=""; match=""; subject=""
while [ $# -gt 0 ]; do case "$1" in
  --head) head=$2; shift 2 ;; --base) base=$2; shift 2 ;; --title) title=$2; shift 2 ;;
  --match-head-commit) match=$2; shift 2 ;; --subject) subject=$2; shift 2 ;;
  --repo|--state|--json|--limit|--body-file) shift 2 ;; --squash) shift ;;
  *) [ -n "$first" ] || first=$1; shift ;;
esac; done
g() { git -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }
case "$sub" in
  "pr list")
    for f in "$state"/prs/*; do
      [ -e "$f" ] || continue
      if [ "$(sed -n 1p "$f")" = "$head" ] && [ "$(sed -n 4p "$f")" = open ]; then echo "[{\"number\":$(basename "$f")}]"; exit 0; fi
    done
    echo "[]" ;;
  "pr create")
    n=$(( $(ls "$state/prs" | wc -l) + 1 ))
    printf '%s\n%s\n%s\nopen\n' "$head" "$base" "$title" > "$state/prs/$n"
    cat > "$state/bodies/$n"
    echo "https://github.com/acme-fixture/sample-repo/pull/$n" ;;
  "pr view")
    if [ "$(sed -n 4p "$state/prs/$first")" = merged ]; then echo '{"state":"MERGED"}'; else echo '{"state":"OPEN"}'; fi ;;
  "pr merge")
    n=$first; f="$state/prs/$n"; head=$(sed -n 1p "$f"); base=$(sed -n 2p "$f"); c="$state/clone"
    if [ ! -d "$c" ]; then
      g clone -q "$remote" "$c"; g -C "$c" config user.name "Fixture Forge"; g -C "$c" config user.email forge@example.invalid
    fi
    g -C "$c" fetch -q origin
    [ "$(g -C "$c" rev-parse "origin/$head")" = "$match" ] || { echo "head moved" >&2; exit 1; }
    g -C "$c" checkout -q -B "$base" "origin/$base"
    g -C "$c" merge -q --squash "origin/$head"
    { printf '%s\n\n' "$subject"; cat "$state/bodies/$n"; } > "$state/msg"
    g -C "$c" commit -q -F "$state/msg"
    g -C "$c" push -q origin "HEAD:refs/heads/$base"
    sed -i 4s/open/merged/ "$f"
    echo "merged #$n" ;;
  "api repos/"*) echo private ;;
  *) echo "fake gh: unsupported $sub" >&2; exit 2 ;;
esac
`;

function sh(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** Resolves once `file` no longer exists, on directory events rather than a timer. */
function gone(file: string): Promise<void> {
  return new Promise((resolve) => {
    const watcher = NodeFS.watch(NodePath.dirname(file), () => {
      if (!NodeFS.existsSync(file)) {
        watcher.close();
        resolve();
      }
    });
    if (!NodeFS.existsSync(file)) {
      watcher.close();
      resolve();
    }
  });
}

/** Resolves with the child's output once it prints `needle` or exits. */
function outputUntil(child: NodeChildProcess.ChildProcess, needle: string): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (text.includes(needle)) resolve(text);
    });
    child.on("close", () => resolve(text));
  });
}

interface Lane {
  readonly tmp: string;
  readonly remote: string;
  readonly wt: string;
  readonly root: string;
  readonly brokerDir: string;
  readonly env: Record<string, string | undefined>;
}

/**
 * A repo, its bare remote, a worktree with one commit, a fake `gh` and `playbook`, and a queue
 * whose staged worker entry is a test harness: before it runs the real CLI's `work`, it points
 * the guard client's canonical broker folder (in-process, never through the environment) at
 * `brokerDir`, so no worker of a test reaches the live broker.
 */
function makeSocketDir(prefix: string): string {
  // Linux AF_UNIX sun_path is capped at 108 bytes; fall back to /tmp when TMPDIR is deeply nested.
  const base = NodeOS.tmpdir().length > 48 && NodeFS.existsSync("/tmp") ? "/tmp" : NodeOS.tmpdir();
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(base, prefix)));
  NodeFS.chmodSync(dir, 0o700);
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeLane(branch: string, file: string, content: string): Lane {
  const tmp = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-detached-")),
  );
  cleanups.push(() => NodeFS.rmSync(tmp, { recursive: true, force: true }));
  const remote = NodePath.join(tmp, "remotes", "acme-fixture", "sample-repo.git");
  NodeFS.mkdirSync(remote, { recursive: true });
  sh(remote, ["init", "-q", "--bare", "-b", "main"]);
  const primary = NodePath.join(tmp, "sample-repo");
  sh(tmp, ["clone", "-q", remote, primary]);
  sh(primary, ["config", "user.name", "Fixture Lane"]);
  sh(primary, ["config", "user.email", "lane@example.invalid"]);
  NodeFS.writeFileSync(NodePath.join(primary, "README.md"), "# sample\n");
  sh(primary, ["add", "README.md"]);
  sh(primary, ["commit", "-q", "-m", "init"]);
  sh(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  const wt = NodePath.join(tmp, "worktrees", branch.replaceAll("/", "-"));
  sh(primary, ["worktree", "add", "-q", "-b", branch, wt, "origin/main"]);
  NodeFS.writeFileSync(NodePath.join(wt, file), content);
  sh(wt, ["add", file]);
  sh(wt, ["commit", "-q", "-m", `add ${file}`]);

  const bin = NodePath.join(tmp, "bin");
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(NodePath.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  // Shadows the host's playbook so the advisory challenge never reaches a live reviewer.
  NodeFS.writeFileSync(
    NodePath.join(bin, "playbook"),
    '#!/usr/bin/env bash\nenv > "$WORKER_ENV_DUMP"\nwhile [ $# -gt 0 ]; do [ "$1" = --out ] && printf "PLAYBOOK REVIEW: PASS\\n" > "$2"; shift; done\n',
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(tmp, "body.md"),
    `Adds ${file}.\n\nCloses #20\n\n## Adversarial Review\n\nReviewed the diff for correctness: no findings.\n`,
  );

  const root = NodePath.join(tmp, "queue");
  const brokerDir = makeSocketDir("sq-broker-");
  const harness = NodePath.join(tmp, "harness");
  NodeFS.mkdirSync(harness);
  const clientUrl = NodeURL.pathToFileURL(
    NodeFS.realpathSync(NodePath.join(import.meta.dirname, "../../guard-protocol/src/client.ts")),
  ).href;
  const configHomeUrl = NodeURL.pathToFileURL(
    NodeFS.realpathSync(
      NodePath.join(import.meta.dirname, "../../guard-protocol/src/configHome.ts"),
    ),
  ).href;
  const forwardUrl = NodeURL.pathToFileURL(
    NodeFS.realpathSync(
      NodePath.join(import.meta.dirname, "../../guard-protocol/src/shipQueueControllerState.ts"),
    ),
  ).href;
  const cliUrl = NodeURL.pathToFileURL(NodeFS.realpathSync(CLI)).href;
  // The CLI and its detached worker run under a temporary HOME, never the real one.
  const testHomeEnv = tempHomeEnv();
  NodeFS.writeFileSync(
    NodePath.join(harness, "cli.mjs"),
    [
      `import { setCanonicalGuardSocketDirForTests } from ${JSON.stringify(clientUrl)};`,
      `import { setCanonicalConfigHomeDirForTests } from ${JSON.stringify(configHomeUrl)};`,
      `import { setShipQueueForwardDirForTests } from ${JSON.stringify(forwardUrl)};`,
      `import { runShipQueueCli } from ${JSON.stringify(cliUrl)};`,
      `setCanonicalGuardSocketDirForTests(${JSON.stringify(brokerDir)});`,
      `setCanonicalConfigHomeDirForTests(${JSON.stringify(testHomeEnv.HOME)});`,
      `setShipQueueForwardDirForTests(${JSON.stringify(brokerDir)});`,
      "process.exitCode = await runShipQueueCli(process.argv.slice(2));",
      "",
    ].join("\n"),
  );
  stageWorkerVersion({ root, version: "harness", sourceDir: harness, entryRelPath: "cli.mjs" });

  const env = {
    ...testHomeEnv,
    PATH: `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`,
    SHIP_QUEUE_ROOT: root,
    FAKE_GH_STATE: NodePath.join(tmp, "gh-state"),
    FAKE_GH_REMOTE: remote,
    WORKER_ENV_DUMP: NodePath.join(tmp, "worker-env"),
  };
  return { tmp, remote, wt, root, brokerDir, env };
}

interface FakeBroker {
  readonly received: Array<Record<string, unknown>>;
  readonly close: () => Promise<void>;
}

/** A broker on `sockPath` (0600, in a 0700 folder): `approve()` says whether a grant exists. */
async function startBroker(sockPath: string, approve: () => boolean): Promise<FakeBroker> {
  const received: Array<Record<string, unknown>> = [];
  const server = NodeNet.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      received.push(req);
      const granted = (req.op === "check" || req.op === "use") && approve();
      const reply = granted
        ? { ok: true, grant_id: "grant-1", scope: "bundle", approved_by: "human" }
        : { ok: false, reason: "no grant" };
      conn.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      NodeFS.chmodSync(sockPath, 0o600);
      resolve();
    });
  });
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(() => void close());
  return { received, close };
}

function submit(
  lane: Lane,
  branch: string,
  title: string,
  env: Record<string, string | undefined>,
) {
  const res = NodeChildProcess.spawnSync(
    process.execPath,
    [CLI, "submit", lane.wt, branch, title, "body.md"],
    { cwd: lane.tmp, env, encoding: "utf8" },
  );
  expect(res.stderr).not.toMatch(/refused/);
  expect(res.status, res.stderr).toBe(0);
  expect(res.stdout).toMatch(/^worker=(systemd-scope|detached)$/m);
  const id = /^job=(\d+)/m.exec(res.stdout)?.[1] ?? "";
  expect(id).not.toBe("");
  return { id, pid: res.pid };
}

async function watchToEnd(lane: Lane, id: string, env: Record<string, string | undefined>) {
  const printed: string[] = [];
  const code = await runShipQueueCli(["watch", id], {
    forwardSocketPath: "",
    t3StateDir: lane.tmp,
    io: { stdout: (t) => printed.push(t), stderr: (t) => printed.push(t), env, cwd: lane.tmp },
  });
  return { code, lines: printed.join("").trim().split("\n") };
}

describe("detached worker", () => {
  it("lands a job after its submitter and first watcher are gone, and a new watch reattaches", async () => {
    const branch = "feat/20-detached";
    const lane = makeLane(branch, "z.txt", "z\n");
    const { root, remote, wt } = lane;
    const env = {
      ...lane.env,
      // A submitter that asks for test mode and its overrides: the worker gets none of them.
      T3_GUARD_GRANT_SOCKET: NodePath.join(lane.tmp, "forged-broker.sock"),
      HOST_GUARDS_TEST: "1",
      SHIP_QUEUE_CI_HOSTS: NodePath.join(lane.tmp, "forged-ci-hosts.json"),
      DEVTOOLS_CI_HOSTS: NodePath.join(lane.tmp, "forged-ci-hosts.json"),
      DEVTOOLS_EXCEPTIONS: NodePath.join(lane.tmp, "forged-exceptions.json"),
      PLAYBOOK_HOST_CONFIG: NodePath.join(lane.tmp, "forged-host-config.json"),
      // MarsCode's AppImage runtime: the worker must not carry it past a restart.
      LD_LIBRARY_PATH: "/tmp/.mount_MarsCoTest/usr/lib",
      APPDIR: "/tmp/.mount_MarsCoTest",
      TMPDIR: NodePath.join(lane.tmp, "vanished-submitter-tmp"),
      TEMP: NodePath.join(lane.tmp, "vanished-submitter-tmp"),
      TMP: NodePath.join(lane.tmp, "vanished-submitter-tmp"),
    };

    const submitter = submit(lane, branch, "Add z", env);
    const id = submitter.id;
    const firstWatch = NodeChildProcess.spawn(process.execPath, [CLI, "watch", id], {
      cwd: lane.tmp,
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(await outputUntil(firstWatch, `STARTED job=${id}`)).toContain(`STARTED job=${id}`);
    firstWatch.kill("SIGKILL");

    const { code, lines } = await watchToEnd(lane, id, env);
    expect(code, readLog(root, id)).toBe(0);
    expect(lines[0]).toMatch(new RegExp(`^QUEUED job=${id} branch=feat/20-detached`));
    expect(lines).toEqual(expect.arrayContaining(["PUSH_EXIT=0", "PR=1", "MERGE_EXIT=0"]));
    expect(lines.findLast((line) => line.startsWith("DONE "))).toMatch(
      new RegExp(`^DONE job=${id} pr=1 at=`),
    );

    // DONE lands in the log before the record ends; the open entry goes last.
    await gone(NodePath.join(jobsDir(root), "open", id));
    const job = readJob(root, id);
    expect(job?.state).toBe("done");
    expect(job?.worker?.pid).not.toBe(submitter.pid);
    expect(job?.worker?.pid).not.toBe(process.pid);
    expect(job?.worker?.startTicks).toMatch(/^\d+$/);
    expect(sh(remote, ["log", "--format=%s", "-1", "main"])).toBe("Add z (#1)");
    expect(sh(remote, ["log", "--format=%b", "-1", "main"])).toContain("Closes #20");
    expect(NodeFS.existsSync(wt)).toBe(false);

    const workerEnv = NodeFS.readFileSync(NodePath.join(lane.tmp, "worker-env"), "utf8");
    expect(workerEnv).not.toMatch(/^LD_LIBRARY_PATH=/m);
    expect(workerEnv).not.toMatch(/^APPDIR=/m);
    for (const key of [
      "HOST_GUARDS_TEST",
      "SHIP_QUEUE_CI_HOSTS",
      "DEVTOOLS_CI_HOSTS",
      "DEVTOOLS_EXCEPTIONS",
      "PLAYBOOK_HOST_CONFIG",
      "T3_GUARD_GRANT_SOCKET",
      "TMPDIR",
      "TEMP",
      "TMP",
    ]) {
      expect(workerEnv).not.toMatch(new RegExp(`^${key}=`, "m"));
    }

    // The worker releases its claim once the queue is empty, and wrote no failure of its own.
    await gone(workerLockPath(root));
    expect(NodeFS.existsSync(NodePath.join(root, "worker.log"))).toBe(false);
  });

  it("resumes an approved protected job through the canonical broker, never a submitter's socket", async () => {
    const branch = "feat/20-protected";
    // `.gitleaksignore` is a protected path: the worker needs the owner's grant to land it.
    const lane = makeLane(branch, ".gitleaksignore", "fixture-only\n");
    let approved = false;
    const canonical = await startBroker(
      NodePath.join(lane.brokerDir, "t3-guard-grant.sock"),
      () => approved,
    );
    // An agent's socket that approves everything: the worker must never ask it.
    const forgedDir = makeSocketDir("sq-forged-");
    const forgedSock = NodePath.join(forgedDir, "t3-guard-grant.sock");
    const forged = await startBroker(forgedSock, () => true);
    // Production-shaped: no test mode, only the submitter's own socket path.
    const env = { ...lane.env, T3_GUARD_GRANT_SOCKET: forgedSock };

    const { id } = submit(lane, branch, "Add ignore", env);
    const parked = await watchToEnd(lane, id, env);
    expect(parked.lines.join("\n"), readLog(lane.root, id)).toMatch(
      new RegExp(`^ACTION_REQUIRED job=${id} gates=allowlist paths=\\.gitleaksignore`, "m"),
    );
    expect(readJob(lane.root, id)?.waiting_for).toBe("action");
    expect(canonical.received.some((r) => r.op === "use" && r.job_id === id)).toBe(true);

    approved = true;
    const { code, lines } = await watchToEnd(lane, id, env);
    expect(code, readLog(lane.root, id)).toBe(0);
    expect(readLog(lane.root, id)).toContain("protected diff approved: .gitleaksignore");
    expect(lines.findLast((line) => line.startsWith("DONE "))).toMatch(
      new RegExp(`^DONE job=${id} pr=1 at=`),
    );
    expect(sh(lane.remote, ["log", "--format=%s", "-1", "main"])).toBe("Add ignore (#1)");
    expect(forged.received).toEqual([]);
    await gone(workerLockPath(lane.root));
  });
});

const hasLiveUserSystemd =
  process.env.SHIP_QUEUE_NO_SYSTEMD !== "1" &&
  Boolean(process.env.XDG_RUNTIME_DIR) &&
  NodeFS.existsSync(NodePath.join(process.env.XDG_RUNTIME_DIR!, "systemd", "private")) &&
  NodeChildProcess.spawnSync("systemd-run", ["--version"], { stdio: "ignore" }).status === 0 &&
  NodeChildProcess.spawnSync("systemctl", ["--version"], { stdio: "ignore" }).status === 0;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isSystemdUnitInactive(unitName: string): boolean {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  const unitFile = runtimeDir ? NodePath.join(runtimeDir, "systemd", "transient", unitName) : null;
  if (unitFile && NodeFS.existsSync(unitFile)) return false;
  const res = NodeChildProcess.spawnSync("systemctl", ["--user", "is-active", unitName], {
    stdio: "ignore",
  });
  return res.status !== 0;
}

describe("systemd worker scope cleanup", () => {
  it.runIf(hasLiveUserSystemd)(
    "reaps SIGTERM-ignoring orphaned grandchildren and collects the transient scope on worker exit",
    async () => {
      const branch = "feat/911-scope-exit";
      const lane = makeLane(branch, "scope.txt", "scope\n");
      const orphanPidFile = NodePath.join(lane.tmp, "orphan.pid");
      const scopeCgroupFile = NodePath.join(lane.tmp, "worker.cgroup");

      NodeFS.writeFileSync(
        NodePath.join(lane.tmp, "bin", "playbook"),
        [
          "#!/usr/bin/env bash",
          'cat /proc/self/cgroup > "$ORPHAN_CGROUP_FILE"',
          "setsid bash -c 'trap \"\" TERM; while true; do sleep 60; done' </dev/null >/dev/null 2>&1 &",
          'echo "$!" > "$ORPHAN_PID_FILE"',
          'while [ $# -gt 0 ]; do [ "$1" = --out ] && printf "PLAYBOOK REVIEW: PASS\\n" > "$2"; shift; done',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );

      cleanups.push(() => {
        if (NodeFS.existsSync(orphanPidFile)) {
          const pid = Number.parseInt(NodeFS.readFileSync(orphanPidFile, "utf8").trim(), 10);
          if (Number.isInteger(pid) && pid > 1 && isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // already gone
            }
          }
        }
        if (NodeFS.existsSync(scopeCgroupFile)) {
          const scope = parseTransientScopeFromCgroup(NodeFS.readFileSync(scopeCgroupFile, "utf8"));
          if (scope) stopDeadWorkerScopeUnit(scope.unitName);
        }
      });

      const env = {
        ...lane.env,
        ORPHAN_PID_FILE: orphanPidFile,
        ORPHAN_CGROUP_FILE: scopeCgroupFile,
      };
      const { id } = submit(lane, branch, "Reap scope orphan", env);
      const { code } = await watchToEnd(lane, id, env);
      expect(code, readLog(lane.root, id)).toBe(0);

      await gone(workerLockPath(lane.root));
      await gone(versionWorkerLockPath(lane.root, "harness"));

      const orphanPid = Number.parseInt(NodeFS.readFileSync(orphanPidFile, "utf8").trim(), 10);
      expect(orphanPid).toBeGreaterThan(1);
      const scope = parseTransientScopeFromCgroup(NodeFS.readFileSync(scopeCgroupFile, "utf8"));
      expect(scope).not.toBeNull();

      await expect.poll(() => !isPidAlive(orphanPid), { timeout: 5_000 }).toBe(true);
      await expect
        .poll(() => isSystemdUnitInactive(scope!.unitName), { timeout: 5_000 })
        .toBe(true);
    },
  );

  it.runIf(hasLiveUserSystemd)(
    "stops and collects an orphaned transient scope after a worker crashes with SIGKILL",
    async () => {
      const branch = "feat/911-scope-sigkill";
      const lane = makeLane(branch, "crash.txt", "crash\n");
      const orphanPidFile = NodePath.join(lane.tmp, "orphan.pid");
      const scopeCgroupFile = NodePath.join(lane.tmp, "worker.cgroup");
      const lockPath = versionWorkerLockPath(lane.root, "harness");

      NodeFS.writeFileSync(
        NodePath.join(lane.tmp, "bin", "playbook"),
        [
          "#!/usr/bin/env bash",
          'if [ ! -f "$ORPHAN_PID_FILE" ]; then',
          '  cat /proc/self/cgroup > "$ORPHAN_CGROUP_FILE"',
          "  setsid sleep 120 </dev/null >/dev/null 2>&1 &",
          '  echo "$!" > "$ORPHAN_PID_FILE"',
          "fi",
          'while [ $# -gt 0 ]; do [ "$1" = --out ] && printf "PLAYBOOK REVIEW: CHALLENGED\\n- hold worker for SIGKILL test\\n" > "$2"; shift; done',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );

      let recordedWorkerPid = 0;
      let recordedScopeUnit: string | null = null;
      cleanups.push(() => {
        if (recordedWorkerPid > 1 && isPidAlive(recordedWorkerPid)) {
          try {
            process.kill(recordedWorkerPid, "SIGKILL");
          } catch {
            // already gone
          }
        }
        if (NodeFS.existsSync(orphanPidFile)) {
          const pid = Number.parseInt(NodeFS.readFileSync(orphanPidFile, "utf8").trim(), 10);
          if (Number.isInteger(pid) && pid > 1 && isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // already gone
            }
          }
        }
        if (recordedScopeUnit) stopDeadWorkerScopeUnit(recordedScopeUnit);
      });

      const env = {
        ...lane.env,
        ORPHAN_PID_FILE: orphanPidFile,
        ORPHAN_CGROUP_FILE: scopeCgroupFile,
      };
      const { id } = submit(lane, branch, "Recover SIGKILL scope", env);
      const parked = await watchToEnd(lane, id, env);
      expect(parked.code, readLog(lane.root, id)).toBe(4);

      const lock = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as {
        pid: number;
        scopeUnit?: string;
      };
      const orphanPid = Number.parseInt(NodeFS.readFileSync(orphanPidFile, "utf8").trim(), 10);
      const scope = parseTransientScopeFromCgroup(NodeFS.readFileSync(scopeCgroupFile, "utf8"));
      expect(scope).not.toBeNull();
      recordedWorkerPid = lock.pid;
      recordedScopeUnit = scope!.unitName;

      expect(lock.scopeUnit).toBe(scope!.unitName);
      expect(isOwnedWorkerScopeUnit(scope!.unitName)).toBe(true);
      const unitFile = NodePath.join(
        process.env.XDG_RUNTIME_DIR!,
        "systemd",
        "transient",
        scope!.unitName,
      );
      expect(NodeFS.readFileSync(unitFile, "utf8")).toContain("TimeoutStopSec=5s");
      expect(isPidAlive(lock.pid)).toBe(true);
      expect(isPidAlive(orphanPid)).toBe(true);

      // Simulate OOM/SIGKILL so the worker's finally block never runs.
      process.kill(lock.pid, "SIGKILL");
      await expect.poll(() => !isPidAlive(lock.pid), { timeout: 5_000 }).toBe(true);
      // Confirm the orphaned grandchild keeps the transient scope leaked until recovery runs.
      expect(isPidAlive(orphanPid)).toBe(true);
      expect(isOwnedWorkerScopeUnit(scope!.unitName)).toBe(true);

      // Recovery prunes the dead lock and asks systemd to stop the orphaned scope.
      pruneDeadWorkerLocks(lane.root, isProcessAlive);
      expect(NodeFS.existsSync(lockPath)).toBe(false);

      await expect.poll(() => !isPidAlive(orphanPid), { timeout: 5_000 }).toBe(true);
      await expect
        .poll(() => isSystemdUnitInactive(scope!.unitName), { timeout: 5_000 })
        .toBe(true);
    },
  );
});

describe("worker environment", () => {
  it("drops test mode, every override it unlocks, and a broker socket path", () => {
    expect(
      withoutTestOverrides({
        HOME: "/srv/lane",
        HOST_GUARDS_TEST: "1",
        SHIP_QUEUE_CI_HOSTS: "/tmp/forged.json",
        DEVTOOLS_CI_HOSTS: "/tmp/forged.json",
        DEVTOOLS_EXCEPTIONS: "/tmp/exceptions.json",
        T3_GUARD_GRANT_SOCKET: "/tmp/forged.sock",
      }),
    ).toEqual({ HOME: "/srv/lane" });
    expect(withoutTestOverrides({ HOME: "/srv/lane" })).toEqual({ HOME: "/srv/lane" });
  });

  it("drops the AppImage's runtime variables and mount paths, keeping the rest", () => {
    expect(
      withoutAppImageRuntime({
        PATH: "/tmp/.mount_MarsCoX:/tmp/.mount_MarsCoX/usr/sbin:/usr/bin",
        LD_LIBRARY_PATH: "/tmp/.mount_MarsCoX/usr/lib:/opt/cuda/lib64",
        APPDIR: "/tmp/.mount_MarsCoX",
        APPIMAGE: "/opt/MarsCode.AppImage",
        ELECTRON_RUN_AS_NODE: "1",
        XDG_DATA_DIRS: "/tmp/.mount_MarsCoX/usr/share",
        HOME: "/srv/lane",
      }),
    ).toEqual({ PATH: "/usr/bin", HOME: "/srv/lane" });
  });

  it("resolves a host node binary outside AppImage and temp mounts for detached workers", () => {
    const ciNode = "/home/dev/.local/share/ship-queue-ci/node/bin/node";
    const ciNodeReal = "/home/dev/.local/share/ship-queue-ci/node-v24.24.0-linux-x64/bin/node";
    const execs = new Set([
      "/tmp/.mount_MarsCoABC/t3code",
      "/tmp/.mount_MarsCoABC/usr/bin/node",
      "/tmp/fake-bin/node",
      "/dev/shm/node",
      "/var/folders/xx/node",
      "/opt/poison-symlink/node",
      "/opt/volta-shim/node",
      ciNode,
      ciNodeReal,
      "/usr/bin/node",
    ]);
    const realpaths = new Map<string, string>([
      [ciNode, ciNodeReal],
      ["/opt/poison-symlink/node", "/tmp/evil/node"],
      ["/opt/volta-shim/node", "/opt/volta/volta-shim"],
    ]);
    const opts = {
      homeDir: "/home/dev",
      isExecutable: (p: string) => execs.has(p),
      realpath: (p: string) => realpaths.get(p) ?? p,
    };

    // Never falls back to Electron AppImage execPath; prefers managed CI node.
    expect(
      resolveWorkerNodeBinary(
        { PATH: "/tmp/.mount_MarsCoABC/usr/bin:/tmp/fake-bin:/usr/bin" },
        { ...opts, execPath: "/tmp/.mount_MarsCoABC/t3code" },
      ),
    ).toBe(ciNode);

    // Continues scanning PATH past /dev/shm, /var/folders, symlinks into /tmp, and non-node shims.
    expect(
      resolveWorkerNodeBinary(
        {
          PATH: "/tmp/.mount_MarsCoABC/usr/bin:/dev/shm:/var/folders/xx:/opt/poison-symlink:/opt/volta-shim:/usr/bin",
        },
        {
          ...opts,
          execPath: "/tmp/.mount_MarsCoABC/t3code",
          isExecutable: (p) => p !== ciNode && execs.has(p),
        },
      ),
    ).toBe("/usr/bin/node");

    // Fails closed if realpath throws or returns empty.
    expect(
      resolveWorkerNodeBinary(
        { PATH: "/opt/broken:/usr/bin" },
        {
          homeDir: "/home/dev",
          execPath: "/tmp/.mount_MarsCoABC/t3code",
          isExecutable: (p) => p === "/opt/broken/node" || p === "/usr/bin/node",
          realpath: (p) => {
            if (p === "/opt/broken/node") throw new Error("ELOOP");
            return p;
          },
        },
      ),
    ).toBe("/usr/bin/node");

    // Keeps a real host node execPath outside temp dirs.
    expect(resolveWorkerNodeBinary({ PATH: "/usr/bin" }, { ...opts, execPath: ciNodeReal })).toBe(
      ciNodeReal,
    );

    // Rejects a directory named `node` on disk.
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-node-dir-"));
    cleanups.push(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true }));
    const dirAsNode = NodePath.join(tmpDir, "node");
    NodeFS.mkdirSync(dirAsNode, { mode: 0o755 });
    expect(isExecutableFile(dirAsNode)).toBe(false);

    // Rejects untrusted explicit nodePath in launchDetachedWorker.
    expect(() =>
      launchDetachedWorker({
        root: tmpDir,
        cliPath: CLI,
        env: {},
        isAlive: () => false,
        platform: "linux",
        nodePath: "/tmp/.mount_MarsCoABC/t3code",
      }),
    ).toThrow(/no trusted host node binary/);

    // Returns null if only temp or AppImage binaries exist.
    expect(
      resolveWorkerNodeBinary(
        { PATH: "/tmp/.mount_MarsCoABC/usr/bin:/tmp/fake-bin:/dev/shm:/var/folders/xx" },
        {
          homeDir: "/home/dev",
          execPath: "/tmp/.mount_MarsCoABC/t3code",
          isExecutable: (p) =>
            p.startsWith("/tmp/") || p.startsWith("/dev/shm/") || p.startsWith("/var/folders/"),
          realpath: (p) => p,
        },
      ),
    ).toBeNull();
  });

  it("drops caller temp directory overrides on POSIX while keeping them on Windows", () => {
    expect(
      withoutEphemeralTempDir(
        {
          HOME: "/srv/lane",
          TMPDIR: "/tmp/ephemeral-agent-run",
          TEMP: "/tmp/ephemeral-agent-run",
          TMP: "/tmp/ephemeral-agent-run",
        },
        "linux",
      ),
    ).toEqual({ HOME: "/srv/lane" });
    expect(
      withoutEphemeralTempDir({ HOME: "/srv/lane", TMPDIR: "/var/folders/ephemeral" }, "darwin"),
    ).toEqual({ HOME: "/srv/lane" });
    expect(
      withoutEphemeralTempDir(
        { HOME: "C:\\Users\\dev", TEMP: "C:\\Temp", TMP: "C:\\Temp" },
        "win32",
      ),
    ).toEqual({ HOME: "C:\\Users\\dev", TEMP: "C:\\Temp", TMP: "C:\\Temp" });
  });

  it("strips all host-guard unsafe worker env keys/prefixes and AI agent session markers", () => {
    const dirty: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: "/srv/lane",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      SHIP_QUEUE_ROOT: "/srv/queue",
      LD_LIBRARY_PATH: "/tmp/evil/lib",
      T3_WORKTREE_ROOT: "/tmp/wt",
      T3CODE_PROJECT_ROOT: "/tmp/proj",
      T3CODE_THREAD_ID: "thread-1",
      CLAUDECODE: "1",
      CLAUDE_CODE: "1",
      ANTIGRAVITY_AGENT: "1",
      CODEX_SANDBOX: "seatbelt",
      CURSOR_TRACE_ID: "trace-1",
      TERM_PROGRAM: "t3code",
      CUSTOM_SESSION_ID: "sess-1",
    };
    for (const key of UNSAFE_WORKER_ENV_KEYS) {
      dirty[key] = `/tmp/${key.toLowerCase()}`;
    }
    for (const prefix of UNSAFE_WORKER_ENV_PREFIXES) {
      dirty[`${prefix}TEST`] = "/tmp/prefixed";
    }

    const cleaned = withoutUnsafeWorkerEnv(dirty);
    expect(cleaned).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/srv/lane",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      SHIP_QUEUE_ROOT: "/srv/queue",
    });

    const serializeEnv = (e: Readonly<Record<string, string | undefined>>) =>
      `${Object.entries(e)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${v}`)
        .join("\0")}\0`;
    const procFsFor = (e: Readonly<Record<string, string | undefined>>) => ({
      hasProc: () => true,
      selfPid: () => 123,
      currentUid: () => 1000,
      readText: (p: string) => (p === "/proc/123/environ" ? serializeEnv(e) : null),
      readLink: () => null,
      readDir: () => null,
      stat: () => null,
      lstat: () => null,
      realpath: (p: string) => p,
      canonicalHome: () => "/srv/lane",
    });
    expect(findUnsafeWorkerEnvKey(123, procFsFor(dirty))).not.toBeNull();
    expect(findUnsafeWorkerEnvKey(123, procFsFor(cleaned))).toBeNull();
  });

  it("prefers /run/user/<uid> and /usr/bin/systemd-run over poisoned XDG_RUNTIME_DIR/PATH", () => {
    const ownedSockets = new Set([
      "/run/user/1000/systemd/private",
      "/run/user/1000/bus",
      "/tmp/fake-xdg/systemd/private",
    ]);
    const execs = new Set(["/usr/bin/systemd-run", "/tmp/evil-bin/systemd-run"]);
    expect(
      resolveSystemdScopeRunner(
        "linux",
        { PATH: "/tmp/evil-bin:/usr/bin", XDG_RUNTIME_DIR: "/tmp/fake-xdg" },
        {
          uid: 1000,
          isOwnedSocket: (p, uid) => uid === 1000 && ownedSockets.has(p),
          isExecutable: (p) => execs.has(p),
        },
      ),
    ).toEqual({
      bin: "/usr/bin/systemd-run",
      runtimeDir: "/run/user/1000",
      dbusAddress: "unix:path=/run/user/1000/bus",
    });

    // Rejects /tmp XDG_RUNTIME_DIR when /run/user/<uid> lacks a live owned socket.
    expect(
      resolveSystemdScopeRunner(
        "linux",
        { PATH: "/tmp/evil-bin:/usr/bin", XDG_RUNTIME_DIR: "/tmp/fake-xdg" },
        {
          uid: 1000,
          isOwnedSocket: (p) => p === "/tmp/fake-xdg/systemd/private",
          isExecutable: (p) => execs.has(p),
        },
      ),
    ).toBeNull();

    expect(
      resolveSystemdScopeRunner(
        "linux",
        { SHIP_QUEUE_NO_SYSTEMD: "1", XDG_RUNTIME_DIR: "/run/user/1000" },
        {
          uid: 1000,
          isOwnedSocket: (p) => ownedSockets.has(p),
          isExecutable: (p) => execs.has(p),
        },
      ),
    ).toBeNull();

    expect(
      resolveSystemdScopeRunner(
        "darwin",
        { XDG_RUNTIME_DIR: "/run/user/1000" },
        { uid: 1000, isOwnedSocket: () => true, isExecutable: () => true },
      ),
    ).toBeNull();
  });
});
