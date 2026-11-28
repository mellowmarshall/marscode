// @effect-diagnostics nodeBuiltinImport:off - Out-of-process proof that a queue job outlives its submitter and its first watcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { cleanupTempHomes, tempHomeEnv } from "@t3tools/guard-protocol/testing/cli-home";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runShipQueueCli } from "./cli.ts";
import { jobsDir, readJob, readLog } from "./jobStore.ts";
import { workerLockPath } from "./processLocks.ts";
import { withoutAppImageRuntime, withoutTestOverrides } from "./workerLauncher.ts";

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

describe("detached worker", () => {
  it("lands a job after its submitter and first watcher are gone, and a new watch reattaches", async () => {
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
    const wt = NodePath.join(tmp, "worktrees", "feat-20-detached");
    sh(primary, ["worktree", "add", "-q", "-b", "feat/20-detached", wt, "origin/main"]);
    NodeFS.writeFileSync(NodePath.join(wt, "z.txt"), "z\n");
    sh(wt, ["add", "z.txt"]);
    sh(wt, ["commit", "-q", "-m", "add z"]);

    const bin = NodePath.join(tmp, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.writeFileSync(NodePath.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
    // Shadows the host's playbook so the advisory challenge never reaches a live reviewer.
    NodeFS.writeFileSync(
      NodePath.join(bin, "playbook"),
      '#!/usr/bin/env bash\nenv > "$WORKER_ENV_DUMP"\nwhile [ $# -gt 0 ]; do [ "$1" = --out ] && printf "PLAYBOOK REVIEW: PASS\\n" > "$2"; shift; done\n',
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(NodePath.join(tmp, "body.md"), "Adds z.\n\nCloses #20\n");
    const root = NodePath.join(tmp, "queue");
    // The CLI and its detached worker run under a temporary HOME, never the real one.
    const env = {
      ...tempHomeEnv(),
      PATH: `${bin}${NodePath.delimiter}${process.env.PATH ?? ""}`,
      SHIP_QUEUE_ROOT: root,
      // A submitter that asks for test mode and its overrides: the worker gets none of them.
      // The socket override is never a live broker: the worker must end with an empty one.
      T3_GUARD_GRANT_SOCKET: NodePath.join(tmp, "forged-broker.sock"),
      HOST_GUARDS_TEST: "1",
      SHIP_QUEUE_CI_HOSTS: NodePath.join(tmp, "forged-ci-hosts.json"),
      DEVTOOLS_CI_HOSTS: NodePath.join(tmp, "forged-ci-hosts.json"),
      DEVTOOLS_EXCEPTIONS: NodePath.join(tmp, "forged-exceptions.json"),
      FAKE_GH_STATE: NodePath.join(tmp, "gh-state"),
      FAKE_GH_REMOTE: remote,
      WORKER_ENV_DUMP: NodePath.join(tmp, "worker-env"),
      // MarsCode's AppImage runtime: the worker must not carry it past a restart.
      LD_LIBRARY_PATH: "/tmp/.mount_MarsCoTest/usr/lib",
      APPDIR: "/tmp/.mount_MarsCoTest",
    };

    const submitter = NodeChildProcess.spawnSync(
      process.execPath,
      [CLI, "submit", wt, "feat/20-detached", "Add z", "body.md"],
      { cwd: tmp, env, encoding: "utf8" },
    );
    expect(submitter.stderr).not.toMatch(/refused/);
    expect(submitter.status).toBe(0);
    const id = /^job=(\d+)/m.exec(submitter.stdout)?.[1] ?? "";
    expect(submitter.stdout).toMatch(/^worker=(systemd-scope|detached)$/m);
    expect(id).not.toBe("");

    const firstWatch = NodeChildProcess.spawn(process.execPath, [CLI, "watch", id], {
      cwd: tmp,
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(await outputUntil(firstWatch, `STARTED job=${id}`)).toContain(`STARTED job=${id}`);
    firstWatch.kill("SIGKILL");

    const printed: string[] = [];
    const code = await runShipQueueCli(["watch", id], {
      io: { stdout: (t) => printed.push(t), stderr: (t) => printed.push(t), env, cwd: tmp },
    });
    const lines = printed.join("").trim().split("\n");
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

    const workerEnv = NodeFS.readFileSync(NodePath.join(tmp, "worker-env"), "utf8");
    expect(workerEnv).not.toMatch(/^LD_LIBRARY_PATH=/m);
    expect(workerEnv).not.toMatch(/^APPDIR=/m);
    for (const key of [
      "HOST_GUARDS_TEST",
      "SHIP_QUEUE_CI_HOSTS",
      "DEVTOOLS_CI_HOSTS",
      "DEVTOOLS_EXCEPTIONS",
    ]) {
      expect(workerEnv).not.toMatch(new RegExp(`^${key}=`, "m"));
    }
    expect(workerEnv).toMatch(/^T3_GUARD_GRANT_SOCKET=$/m);

    // The worker releases its claim once the queue is empty, and wrote no failure of its own.
    await gone(workerLockPath(root));
    expect(NodeFS.existsSync(NodePath.join(root, "worker.log"))).toBe(false);
  });
});

describe("worker environment", () => {
  it("drops test mode and every override it unlocks, and empties a guard socket override", () => {
    expect(
      withoutTestOverrides({
        HOME: "/srv/lane",
        HOST_GUARDS_TEST: "1",
        SHIP_QUEUE_CI_HOSTS: "/tmp/forged.json",
        DEVTOOLS_CI_HOSTS: "/tmp/forged.json",
        DEVTOOLS_EXCEPTIONS: "/tmp/exceptions.json",
        T3_GUARD_GRANT_SOCKET: "/tmp/forged.sock",
      }),
    ).toEqual({ HOME: "/srv/lane", T3_GUARD_GRANT_SOCKET: "" });
    expect(withoutTestOverrides({ HOME: "/srv/lane" })).toEqual({ HOME: "/srv/lane" });
  });

  it("drops the AppImage's runtime variables and mount paths, keeping the rest", () => {
    expect(
      withoutAppImageRuntime({
        PATH: "/tmp/.mount_MarsCoX:/tmp/.mount_MarsCoX/usr/sbin:/usr/bin",
        LD_LIBRARY_PATH: "/tmp/.mount_MarsCoX/usr/lib:/opt/cuda/lib64",
        APPDIR: "/tmp/.mount_MarsCoX",
        APPIMAGE: "/opt/MarsCode.AppImage",
        XDG_DATA_DIRS: "/tmp/.mount_MarsCoX/usr/share",
        HOME: "/srv/lane",
      }),
    ).toEqual({ PATH: "/usr/bin", HOME: "/srv/lane" });
  });
});
