import { describe, expect, it } from "vite-plus/test";

import { aggregateFleetAlerts, isAlertFiring, mergeFleetHosts } from "./devdeckTypes";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import {
  buildSafePrUrl,
  formatShipJobElapsed,
  isShipQueueJobLive,
  resolveShipJobDisplayState,
  shipQueueStatusVariant,
} from "./shipQueueJobDisplay";
import { deriveShipJobSteps } from "./ShipQueueSteps";
import {
  matchThreadJobs,
  matchThreadSessions,
  selectVisibleThreadShipJobs,
} from "./threadShipStatus";

const LABELS = {
  queued: "Queued",
  watcher: "Watcher",
  ci: "CI & Checks",
  push: "Push",
  pr: "Pull Request",
  merge: "Merge Gate",
  land: "Land & Sync",
} as const;

describe("deriveShipJobSteps", () => {
  it("places a failure after STARTED in CI even when only the log stage records the start", () => {
    const steps = deriveShipJobSteps(
      {
        id: "300",
        state: "failed",
        reason: "rebase_conflict",
        stage: "rebase",
        last_marker: "FAILED reason=rebase_conflict",
      },
      LABELS,
    );
    expect(steps.find((s) => s.id === "queued")?.state).toBe("done");
    expect(steps.find((s) => s.id === "ci")).toMatchObject({
      state: "failed",
      detail: "rebase_conflict",
    });
  });

  it("shows a superseded or cancelled job whose recorded steps all passed as stopped, not failed", () => {
    // Shaped like a job superseded while its CHALLENGED review waited: CI steps all passed.
    const passedSteps = [
      { name: "ship_body_check", host: "local", exit: 0, ms: 394 },
      { name: "ship_install", host: "ci-host-a", exit: 0, ms: 2926 },
      { name: "ship_ci", host: "ci-host-a", exit: 0, ms: 43_096 },
    ];
    const superseded = deriveShipJobSteps(
      {
        id: "1060",
        state: "failed",
        reason: "superseded",
        stage: "ci",
        last_marker: "FAILED reason=superseded",
        challenged_tip: "e9a3801dda3cf35400be013578eb82773bf46cf1",
        steps: passedSteps,
      },
      LABELS,
    );
    expect(superseded.map((s) => s.state)).toEqual([
      "done",
      "done",
      "done",
      "stopped",
      "pending",
      "pending",
    ]);
    expect(superseded.find((s) => s.id === "push")?.detail).toBe("superseded");
    expect(superseded.some((s) => s.state === "failed")).toBe(false);

    // Cancelled mid-CI before ship_ci recorded a result: stopped at CI.
    const cancelledInCi = deriveShipJobSteps(
      {
        id: "1061",
        state: "failed",
        reason: "cancelled",
        stage: "ci",
        steps: passedSteps.slice(0, 2),
      },
      LABELS,
    );
    expect(cancelledInCi.find((s) => s.id === "ci")).toMatchObject({
      state: "stopped",
      detail: "cancelled",
    });

    // A recorded step that failed keeps the failure, whatever the final reason.
    const failedStep = deriveShipJobSteps(
      {
        id: "1062",
        state: "failed",
        reason: "superseded",
        stage: "ci",
        steps: [{ name: "ship_ci", host: "ci-host-a", exit: 1, ms: 9000 }],
      },
      LABELS,
    );
    expect(failedStep.find((s) => s.id === "ci")?.state).toBe("failed");
  });

  it("times a finished job from its millisecond `at=` stamp or ended_at, keeping the zone", () => {
    const base = { id: "301", state: "done", submitted_at: "2026-01-02T10:00:00.000Z" };
    expect(
      formatShipJobElapsed(
        { ...base, last_marker: "DONE job=301 pr=63 at=2026-01-02T10:00:42.898Z" },
        0,
      ),
    ).toBe("42s");
    expect(formatShipJobElapsed({ ...base, ended_at: "2026-01-02T10:03:05.000Z" }, 0)).toBe(
      "3m 05s",
    );
  });

  it("marks CI & Checks failed when ci_done=1 on a CI failure", () => {
    const steps = deriveShipJobSteps(
      {
        id: "j1",
        state: "failed",
        ci_done: 1,
        route: { host: "builder-1" },
        reason: "pytest failed",
      },
      LABELS,
    );
    expect(steps.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "failed"],
      ["push", "pending"],
      ["pr", "pending"],
      ["merge", "pending"],
    ]);
  });

  it("ignores stale needs_root when hosts is empty and highlights waiting when hosts is non-empty", () => {
    const resolved = deriveShipJobSteps(
      {
        id: "j2",
        state: "running",
        route: { host: "builder-1" },
        needs_root: { request: "install pkg", hosts: [] },
      },
      LABELS,
    );
    expect(resolved.find((s) => s.id === "ci")?.state).toBe("active");

    const blocked = deriveShipJobSteps(
      {
        id: "j3",
        state: "running",
        route: { host: "builder-1" },
        needs_root: { request: "install pkg", hosts: ["builder-1"] },
      },
      LABELS,
    );
    expect(blocked.find((s) => s.id === "ci")?.state).toBe("waiting");
  });

  it("marks Round-2 retry (running + merge_exit=75) as re-running CI with Merge Gate waiting", () => {
    const steps = deriveShipJobSteps(
      {
        id: "j4",
        state: "running",
        ci_done: 1,
        push_exit: 0,
        pr: 42,
        pr_repo: "example-org/example-repo",
        merge_exit: 75,
        last_marker: "WAITING_CHECKS",
      },
      LABELS,
    );
    expect(steps.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "active"],
      ["push", "pending"],
      ["pr", "done"],
      ["merge", "waiting"],
    ]);
  });

  it("marks CI & Checks failed when Round-2 CI fails after a Round-1 merge_exit=75", () => {
    const steps = deriveShipJobSteps(
      {
        id: "j4b",
        state: "failed",
        ci_done: 1,
        push_exit: 0,
        pr: 42,
        merge_exit: 75,
        reason: "ci failed on round 2",
      },
      LABELS,
    );
    expect(steps.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "failed"],
      ["push", "pending"],
      ["pr", "pending"],
      ["merge", "pending"],
    ]);
  });

  it("marks Pull Request failed on Round-2 pr_head_stale with push_exit=0 and Round-1 merge_exit=75", () => {
    const steps = deriveShipJobSteps(
      {
        id: "j4c",
        state: "failed",
        ci_done: 1,
        push_exit: 0,
        pr: 42,
        merge_exit: 75,
        reason: "pr_head_stale",
      },
      LABELS,
    );
    expect(steps.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "done"],
      ["push", "done"],
      ["pr", "failed"],
      ["merge", "pending"],
    ]);
  });

  it("marks Pull Request failed on Round-1 pr_head_stale and Round-2 push failure without blaming Merge Gate", () => {
    const r1Pr = deriveShipJobSteps(
      {
        id: "j4d",
        state: "failed",
        ci_done: 1,
        push_exit: 0,
        pr: 42,
        reason: "pr_head_stale",
      },
      LABELS,
    );
    expect(r1Pr.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "done"],
      ["push", "done"],
      ["pr", "failed"],
      ["merge", "pending"],
    ]);

    const r2Push = deriveShipJobSteps(
      {
        id: "j4e",
        state: "failed",
        ci_done: 1,
        push_exit: 1,
        pr: 42,
        merge_exit: 75,
        reason: "push rejected",
      },
      LABELS,
    );
    expect(r2Push.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "done"],
      ["push", "failed"],
      ["pr", "pending"],
      ["merge", "pending"],
    ]);
  });

  it("marks Push failed before PR when push_exit != 0 even if an older PR number exists", () => {
    const steps = deriveShipJobSteps(
      {
        id: "j5",
        state: "failed",
        ci_done: 1,
        push_exit: 1,
        pr: 42,
        reason: "non-fast-forward",
      },
      LABELS,
    );
    expect(steps.find((s) => s.id === "push")?.state).toBe("failed");
    expect(steps.find((s) => s.id === "pr")?.state).toBe("pending");
  });

  it("marks Land & Sync failed when merge_exit=0 and landing/sync fails", () => {
    const steps = deriveShipJobSteps(
      {
        id: "j6",
        state: "failed",
        ci_done: 1,
        push_exit: 0,
        pr: 42,
        merge_exit: 0,
        sync_exit: 1,
        reason: "rebase conflict on main",
      },
      LABELS,
    );
    expect(steps.find((s) => s.id === "merge")?.state).toBe("done");
    expect(steps.find((s) => s.id === "land")?.state).toBe("failed");
  });

  it("keeps parked jobs waiting at Queued without marking Watcher started", () => {
    const steps = deriveShipJobSteps(
      {
        id: "j7",
        state: "queued",
        parked: { for: "ci-slot", hosts: ["builder-1"] },
        last_marker: "STARTED_PREV",
      },
      LABELS,
    );
    expect(steps.find((s) => s.id === "queued")?.state).toBe("waiting");
    expect(steps.find((s) => s.id === "watcher")?.state).toBe("pending");
  });

  it("marks Queued stopped for a pre-start cancellation, and failed for a pre-start failure", () => {
    const steps = deriveShipJobSteps(
      {
        id: "j8",
        state: "cancelled",
        reason: "cancelled before start",
      },
      LABELS,
    );
    expect(steps.find((s) => s.id === "queued")?.state).toBe("stopped");
    expect(
      deriveShipJobSteps({ id: "j8f", state: "failed", reason: "lock_timeout" }, LABELS).find(
        (s) => s.id === "queued",
      )?.state,
    ).toBe("failed");
    expect(steps.find((s) => s.id === "watcher")?.state).toBe("pending");
  });

  it("marks all 7 steps done ONLY when sync_exit=0 ran and omits Deploy completely on repos with no post-merge step", () => {
    const withDeploy = {
      id: "j9",
      state: "done",
      ci_done: 1,
      push_exit: 0,
      pr: 108,
      pr_repo: "example-org/example-repo",
      merge_exit: 0,
      sync_exit: 0,
    };
    const withDeploySteps = deriveShipJobSteps(withDeploy, LABELS);
    expect(withDeploySteps).toHaveLength(7);
    expect(withDeploySteps.every((s) => s.state === "done")).toBe(true);
    expect(withDeploySteps.find((s) => s.id === "pr")?.href).toBe(
      "https://github.com/example-org/example-repo/pull/108",
    );
    expect(buildSafePrUrl({ id: "bad", pr: 1, pr_repo: "../evil/repo" })).toBeNull();
    // The queue keys jobs by `owner/name`, so a job without `pr_repo` still links its PR.
    expect(buildSafePrUrl({ id: "63", pr: 63, repo: "example-org/example-repo" })).toBe(
      "https://github.com/example-org/example-repo/pull/63",
    );
    expect(buildSafePrUrl({ id: "64", pr: 64, repo: "example-repo" })).toBeNull();

    // Exact job 10984 shape (tools): DONE with MERGE_EXIT=0 -> CLEANED -> DONE, NO POST_MERGE, NO sync_exit.
    const noDeployDone = {
      id: "10984",
      repo: "tools",
      state: "done",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      pr_repo: "example-org/tools",
      merge_exit: "0",
      last_marker: "DONE job=10984 pr=110 at=2026-11-22T18:02:18",
    };
    const noDeploySteps = deriveShipJobSteps(noDeployDone, LABELS);
    expect(noDeploySteps.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "done"],
      ["push", "done"],
      ["pr", "done"],
      ["merge", "done"],
    ]);
    expect(noDeploySteps.find((s) => s.id === "land")).toBeUndefined();

    // Live job after MERGE_EXIT=0 / CLEANED with NO POST_MERGE is NOT "deploying" and has no Deploy step.
    const cleaningLive = {
      id: "201",
      state: "running",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      merge_exit: "0",
      stage: "post-merge",
      last_marker: "CLEANED worktree=/tmp/wt",
    };
    expect(resolveShipJobDisplayState(cleaningLive)).toBe("running");
    expect(deriveShipJobSteps(cleaningLive, LABELS).find((s) => s.id === "land")).toBeUndefined();
    // Its cleanup still runs: the last rendered step stays active, never every step done.
    expect(deriveShipJobSteps(cleaningLive, LABELS).find((s) => s.id === "merge")?.state).toBe(
      "active",
    );

    // Live job that entered POST_MERGE shows Deploy active and display state "deploying".
    const deployingLive = {
      id: "202",
      state: "running",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      merge_exit: "0",
      stage: "deploy",
      last_marker: "POST_MERGE job=202",
    };
    expect(resolveShipJobDisplayState(deployingLive)).toBe("deploying");
    const deployingSteps = deriveShipJobSteps(deployingLive, LABELS);
    expect(deployingSteps.find((s) => s.id === "merge")?.state).toBe("done");
    expect(deployingSteps.find((s) => s.id === "land")?.state).toBe("active");

    // Live job after SYNC_EXIT=0 keeps Deploy active until DONE, with display state "post-merge".
    const deployedLive = {
      id: "204",
      state: "running",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      merge_exit: "0",
      sync_exit: "0",
      stage: "deployed",
      last_marker: "SYNC_EXIT=0",
    };
    expect(resolveShipJobDisplayState(deployedLive)).toBe("post-merge");
    expect(deriveShipJobSteps(deployedLive, LABELS).find((s) => s.id === "land")?.state).toBe(
      "active",
    );
    expect(
      deriveShipJobSteps({ ...deployedLive, state: "done" }, LABELS).find((s) => s.id === "land")
        ?.state,
    ).toBe("done");

    // Failed job that crashed mid-POST_MERGE before writing SYNC_EXIT= shows Deploy failed.
    const crashedMidDeploy = {
      id: "205",
      state: "failed",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      merge_exit: "0",
      post_merge: true,
      reason: "post_merge timeout",
    };
    expect(deriveShipJobSteps(crashedMidDeploy, LABELS).find((s) => s.id === "land")?.state).toBe(
      "failed",
    );

    // A done job's non-zero SYNC_EXIT is a warning on Deploy (the PR stays merged), never done or failed.
    const failedSyncDone = {
      id: "206",
      state: "done",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      merge_exit: "0",
      sync_exit: "1",
      stage: "deployed",
      post_merge: true,
    };
    const failedSyncLand = deriveShipJobSteps(
      { ...failedSyncDone, sync_reason: "install.sh: unknown argument" },
      LABELS,
    ).find((s) => s.id === "land");
    expect(failedSyncLand?.state).toBe("warning");
    expect(failedSyncLand?.detail).toBe("exit 1: install.sh: unknown argument");
    expect(
      deriveShipJobSteps({ ...failedSyncDone, state: "failed" }, LABELS).find(
        (s) => s.id === "land",
      )?.state,
    ).toBe("failed");

    // M2: Post-merge failures on repos with NO Deploy step (remote_branch_left, pre_cleanup_failed, post-merge cancel)
    // must mark Merge failed instead of rendering 6 green done steps, and L5 must not misclassify pre_cleanup_failed as PR failure.
    const remoteBranchLeft = {
      id: "207",
      repo: "tools",
      state: "failed",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      merge_exit: "0",
      reason: "remote_branch_left pr=110 (merged)",
    };
    const rblSteps = deriveShipJobSteps(remoteBranchLeft, LABELS);
    expect(rblSteps).toHaveLength(6);
    expect(rblSteps.find((s) => s.id === "pr")?.state).toBe("done");
    expect(rblSteps.find((s) => s.id === "merge")?.state).toBe("failed");

    const preCleanupFailed = {
      id: "208",
      repo: "tools",
      state: "failed",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      merge_exit: "0",
      reason: "pre_cleanup_failed pr=110 (merged)",
    };
    const pcfSteps = deriveShipJobSteps(preCleanupFailed, LABELS);
    expect(pcfSteps).toHaveLength(6);
    expect(pcfSteps.find((s) => s.id === "pr")?.state).toBe("done");
    expect(pcfSteps.find((s) => s.id === "merge")?.state).toBe("failed");

    // A repo with has_post_merge=true shows all 7 steps from submission and never reverts a done step back to active.
    const deployLifecycle: ReadonlyArray<ShipQueueJob> = [
      { id: "301", state: "queued", has_post_merge: true },
      { id: "301", state: "waiting_watcher", has_post_merge: true },
      { id: "301", state: "running", has_post_merge: true, last_marker: "STARTED job=301" },
      { id: "301", state: "running", has_post_merge: true, ci_done: 1 },
      { id: "301", state: "running", has_post_merge: true, ci_done: 1, push_exit: 0 },
      { id: "301", state: "running", has_post_merge: true, ci_done: 1, push_exit: 0, pr: 99 },
      {
        id: "301",
        state: "running",
        has_post_merge: true,
        ci_done: 1,
        push_exit: 0,
        pr: 99,
        merge_exit: 0,
        stage: "cleanup",
        last_marker: "MERGE_EXIT=0",
      },
      {
        id: "301",
        state: "running",
        has_post_merge: true,
        ci_done: 1,
        push_exit: 0,
        pr: 99,
        merge_exit: 0,
        stage: "deploy",
        post_merge: true,
        last_marker: "POST_MERGE job=301",
      },
      {
        id: "301",
        state: "running",
        has_post_merge: true,
        ci_done: 1,
        push_exit: 0,
        pr: 99,
        merge_exit: 0,
        sync_exit: 0,
        stage: "deployed",
        post_merge: true,
        last_marker: "SYNC_EXIT=0",
      },
      {
        id: "301",
        state: "done",
        has_post_merge: true,
        ci_done: 1,
        push_exit: 0,
        pr: 99,
        merge_exit: 0,
        sync_exit: 0,
        stage: "deployed",
        post_merge: true,
      },
    ];
    let prevDeployStates: ReadonlyArray<string> | null = null;
    for (const snap of deployLifecycle) {
      const derived = deriveShipJobSteps(snap, LABELS);
      expect(derived).toHaveLength(7);
      const currStates = derived.map((s) => s.state);
      if (prevDeployStates) {
        for (let i = 0; i < currStates.length; i += 1) {
          if (prevDeployStates[i] === "done") {
            expect(currStates[i]).toBe("done");
          }
        }
      }
      prevDeployStates = currStates;
    }
    expect(
      deriveShipJobSteps(deployLifecycle[0]!, LABELS).find((s) => s.id === "land")?.state,
    ).toBe("pending");
    expect(
      deriveShipJobSteps(deployLifecycle[6]!, LABELS).find((s) => s.id === "merge")?.state,
    ).toBe("done");
    expect(
      deriveShipJobSteps(deployLifecycle[6]!, LABELS).find((s) => s.id === "land")?.state,
    ).toBe("active");
    expect(deriveShipJobSteps(deployLifecycle[9]!, LABELS).every((s) => s.state === "done")).toBe(
      true,
    );

    // Failures before POST_MERGE on a has_post_merge repo leave Deploy pending.
    const failedCiWithDeploy = deriveShipJobSteps(
      {
        id: "302",
        state: "failed",
        has_post_merge: true,
        last_marker: "STARTED job=302",
        reason: "ci failed",
      },
      LABELS,
    );
    expect(failedCiWithDeploy).toHaveLength(7);
    expect(failedCiWithDeploy.find((s) => s.id === "ci")?.state).toBe("failed");
    expect(failedCiWithDeploy.find((s) => s.id === "land")?.state).toBe("pending");

    const failedCleanupWithDeploy = deriveShipJobSteps(
      {
        id: "303",
        state: "failed",
        has_post_merge: true,
        ci_done: 1,
        push_exit: 0,
        pr: 99,
        merge_exit: 0,
        reason: "remote_branch_left pr=99 (merged)",
      },
      LABELS,
    );
    expect(failedCleanupWithDeploy).toHaveLength(7);
    expect(failedCleanupWithDeploy.find((s) => s.id === "merge")?.state).toBe("failed");
    expect(failedCleanupWithDeploy.find((s) => s.id === "land")?.state).toBe("pending");

    const cancelledAfterMerge = {
      id: "209",
      repo: "tools",
      state: "cancelled",
      ci_done: "1",
      push_exit: "0",
      pr: "110",
      merge_exit: "0",
      reason: "cancelled",
    };
    const camSteps = deriveShipJobSteps(cancelledAfterMerge, LABELS);
    expect(camSteps).toHaveLength(6);
    // A cancel never reads as a failure, and never as every step green either (M2).
    expect(camSteps.find((s) => s.id === "merge")?.state).toBe("stopped");
  });
  it("cleans noisy REBASED and STARTED CI markers into concise details", () => {
    const rebasedSteps = deriveShipJobSteps(
      {
        id: "j10",
        state: "running",
        route: { host: "host-d-linux" },
        last_marker: "REBASED 6f2a82fbde60 ship-queue: some very long commit title here",
      },
      LABELS,
    );
    expect(rebasedSteps.find((s) => s.id === "ci")?.detail).toBe("rebased 6f2a82f");

    const startedSteps = deriveShipJobSteps(
      {
        id: "j11",
        state: "running",
        route: { host: "host-d-linux" },
        last_marker: "STARTED job=11 host=host-d-linux",
      },
      LABELS,
    );
    expect(startedSteps.find((s) => s.id === "ci")?.detail).toBeUndefined();
  });

  it("formats elapsed time for live and completed jobs and hides only the redundant running badge", () => {
    const baseMs = Date.parse("2026-11-20T18:00:00Z");
    expect(
      formatShipJobElapsed(
        { id: "j1", state: "running", submitted_at: "2026-11-20T17:59:15Z" },
        baseMs,
      ),
    ).toBe("45s");
    expect(
      formatShipJobElapsed(
        { id: "j2", state: "running", submitted_at: "2026-11-20T17:58:51Z" },
        baseMs,
      ),
    ).toBe("1m 09s");
    expect(
      formatShipJobElapsed(
        { id: "j3", state: "running", submitted_at: "2026-11-20T16:55:00Z" },
        baseMs,
      ),
    ).toBe("1h 05m");
    expect(
      formatShipJobElapsed(
        {
          id: "j4",
          state: "done",
          submitted_at: "2026-11-20T17:50:00Z",
          last_marker: "DONE job=j4 pr=1 at=2026-11-20T17:55:26Z",
        },
        baseMs,
      ),
    ).toBe("5m 26s");
    expect(
      formatShipJobElapsed(
        {
          id: "j5",
          state: "failed",
          submitted_at: "2026-11-20T17:50:00Z",
          last_marker: "FAILED reason=ci",
        },
        baseMs,
      ),
    ).toBeNull();
  });

  it("renders a challenged job on hold with CI done, yellow push waiting, and shipJobCiHost badge", () => {
    const heldJob: ShipQueueJob = {
      id: "1070",
      state: "waiting",
      waiting_for: "challenge",
      challenged_tip: "abcdef1234567890",
      steps_tip: "abcdef1234567890",
      steps: [
        { name: "ship_body_check", host: "local", exit: 0, ms: 300 },
        { name: "ship_ci", host: "ci-host-builder-02", exit: 0, ms: 24_000 },
      ],
    };
    expect(resolveShipJobDisplayState(heldJob)).toBe("on hold");
    expect(shipQueueStatusVariant(resolveShipJobDisplayState(heldJob))).toBe("warning");

    const steps = deriveShipJobSteps(heldJob, LABELS);
    expect(steps.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "done"],
      ["push", "waiting"],
      ["pr", "pending"],
      ["merge", "pending"],
    ]);
    expect(steps.find((s) => s.id === "ci")?.badge).toBe("ci-host-builder-02");
    expect(steps.find((s) => s.id === "push")?.detail).toBe("on hold pending agent review");

    // A live CI lease also feeds the CI host badge without legacy route.host.
    const leasedSteps = deriveShipJobSteps(
      {
        id: "1071",
        state: "running",
        ci_lease: { host: "ci-host-builder-03" },
      },
      LABELS,
    );
    expect(leasedSteps.find((s) => s.id === "ci")?.badge).toBe("ci-host-builder-03");
  });

  it("keeps steps strictly monotonic across CI pass, challenge hold, resume, merge, and auto-deploy", () => {
    const baseOnto = "f337bab64060d48b77c089d2521a86cf7b596152";
    const headSha = "9c6552004615496efc8b3feef3c0e735437f1f54";
    const passedSteps = [
      { name: "ship_body_check", host: "local", exit: 0, ms: 480 },
      { name: "ship_ci", host: "ci-host-a", exit: 0, ms: 3859 },
    ];
    const frames: ReadonlyArray<{
      readonly label: string;
      readonly job: ShipQueueJob;
      readonly expected: ReadonlyArray<string>;
    }> = [
      {
        label: "queued",
        job: { id: "2002", state: "queued", has_post_merge: true },
        expected: ["active", "pending", "pending", "pending", "pending", "pending", "pending"],
      },
      {
        label: "waiting_watcher",
        job: {
          id: "2002",
          state: "queued",
          has_post_merge: true,
          last_marker: "WAITING_WATCHER job=2002 (up to 60s)",
        },
        expected: ["done", "waiting", "pending", "pending", "pending", "pending", "pending"],
      },
      {
        label: "running CI",
        job: {
          id: "2002",
          state: "running",
          has_post_merge: true,
          rebased_onto: baseOnto,
          last_marker: "REBASED 9c65520 fix",
        },
        expected: ["done", "done", "active", "pending", "pending", "pending", "pending"],
      },
      {
        label: "CI passed (steps_tip recorded, playbook review running)",
        job: {
          id: "2002",
          state: "running",
          has_post_merge: true,
          rebased_onto: baseOnto,
          steps_tip: `${baseOnto} ${headSha}`,
          steps: passedSteps,
          stage: "ci",
        },
        expected: ["done", "done", "done", "active", "pending", "pending", "pending"],
      },
      {
        label: "challenge hold",
        job: {
          id: "2002",
          state: "waiting",
          waiting_for: "challenge",
          has_post_merge: true,
          rebased_onto: baseOnto,
          steps_tip: `${baseOnto} ${headSha}`,
          challenged_tip: headSha,
          steps: passedSteps,
          stage: "ci",
        },
        expected: ["done", "done", "done", "waiting", "pending", "pending", "pending"],
      },
      {
        label: "resumed after challenge hold (push_exit still unset — must NOT revert to CI)",
        job: {
          id: "2002",
          state: "running",
          has_post_merge: true,
          rebased_onto: baseOnto,
          steps_tip: `${baseOnto} ${headSha}`,
          challenge_override: { reason: "low-value finding", at: "2026-12-04T22:13:26.160Z" },
          steps: passedSteps,
          stage: "ci",
          last_marker: "OVERRIDDEN job=2002 reason=low-value finding",
        },
        expected: ["done", "done", "done", "active", "pending", "pending", "pending"],
      },
      {
        label: "pushed",
        job: {
          id: "2002",
          state: "running",
          has_post_merge: true,
          rebased_onto: baseOnto,
          steps_tip: `${baseOnto} ${headSha}`,
          steps: passedSteps,
          push_exit: 0,
          stage: "pr",
        },
        expected: ["done", "done", "done", "done", "active", "pending", "pending"],
      },
      {
        label: "PR open",
        job: {
          id: "2002",
          state: "running",
          has_post_merge: true,
          rebased_onto: baseOnto,
          steps_tip: `${baseOnto} ${headSha}`,
          steps: passedSteps,
          push_exit: 0,
          pr: 38,
          stage: "github",
        },
        expected: ["done", "done", "done", "done", "done", "active", "pending"],
      },
      {
        label: "merged and auto-deploying",
        job: {
          id: "2002",
          state: "running",
          has_post_merge: true,
          rebased_onto: baseOnto,
          steps_tip: `${baseOnto} ${headSha}`,
          steps: [...passedSteps, { name: "ship_merge", host: "local", exit: 0, ms: 3510 }],
          push_exit: 0,
          pr: 38,
          merge_exit: 0,
          stage: "deploy",
          last_marker:
            "DEPLOY_APPROVED job=2002 env=default sha=c971631a6320 approval=t3d_auto auto=true",
        },
        expected: ["done", "done", "done", "done", "done", "done", "active"],
      },
      {
        label: "done",
        job: {
          id: "2002",
          state: "done",
          has_post_merge: true,
          rebased_onto: baseOnto,
          steps_tip: `${baseOnto} ${headSha}`,
          steps: [...passedSteps, { name: "ship_merge", host: "local", exit: 0, ms: 3510 }],
          push_exit: 0,
          pr: 38,
          merge_exit: 0,
          deploy_exit: 0,
          stage: "deployed",
        },
        expected: ["done", "done", "done", "done", "done", "done", "done"],
      },
    ];

    const rank: Record<string, number> = { pending: 0, waiting: 1, active: 2, done: 3 };
    let prev: ReadonlyArray<string> | null = null;
    for (const frame of frames) {
      const states = deriveShipJobSteps(frame.job, LABELS).map((s) => s.state);
      expect(states, frame.label).toEqual(frame.expected);
      if (prev) {
        for (let i = 0; i < states.length; i += 1) {
          if (prev[i] === "done") expect(states[i], `${frame.label} step ${i}`).toBe("done");
          expect(
            rank[states[i]!]!,
            `${frame.label} step ${i} never reverts to pending`,
          ).toBeGreaterThanOrEqual(prev[i] === "pending" ? 0 : 1);
        }
      }
      prev = states;
    }

    // Manual deploy approval waits in yellow on Deploy, and a failed deploy_exit on a done job warns on Deploy.
    const manualDeployWait = deriveShipJobSteps(
      {
        id: "2003",
        state: "running",
        waiting_for: "deploy",
        has_post_merge: true,
        push_exit: 0,
        pr: 39,
        merge_exit: 0,
        stage: "deploy",
        last_marker: "DEPLOY_APPROVAL job=2003 repo=acme/app sha=abc1234",
      },
      LABELS,
    );
    expect(manualDeployWait.find((s) => s.id === "land")).toMatchObject({
      state: "waiting",
      detail: "Post-merge deploy approval",
    });
    const failedDeployDone = deriveShipJobSteps(
      {
        id: "2000",
        state: "done",
        has_post_merge: true,
        push_exit: 0,
        pr: 36,
        merge_exit: 0,
        deploy_exit: 1,
        stage: "deployed",
      },
      LABELS,
    );
    expect(failedDeployDone.find((s) => s.id === "land")).toMatchObject({
      state: "warning",
      detail: "exit 1",
    });

    // Round-2 CI failure recorded via merge_retries (without merge_exit=75) blames CI, not Merge.
    const round2CiFail = deriveShipJobSteps(
      {
        id: "2001",
        state: "failed",
        rebased_onto: baseOnto,
        steps_tip: `4c7f33cc9a16d54b92918e036340758d1b00487d ${headSha}`,
        steps: [
          { name: "ship_body_check", host: "local", exit: 0, ms: 476 },
          { name: "ship_ci", host: "ci-host-a", exit: 1, ms: 2581 },
        ],
        push_exit: 0,
        pr: 38,
        merge_retries: 1,
        reason: "ci step=ship_ci exit=1",
      },
      LABELS,
    );
    expect(round2CiFail.map((s) => [s.id, s.state])).toEqual([
      ["queued", "done"],
      ["watcher", "done"],
      ["ci", "failed"],
      ["push", "pending"],
      ["pr", "pending"],
      ["merge", "pending"],
    ]);

    // Merge-gate / precondition failures after a merge retry (including failed ship_merge_gate) blame Merge Gate, never CI.
    const mergeGateCases = [
      {
        reason: "merge_gate pr=38",
        extraStep: { name: "ship_merge_gate", host: "local", exit: 1, ms: 400 },
      },
      {
        reason: "dependency_refresh pr=38",
        extraStep: { name: "ship_merge_gate", host: "local", exit: 1, ms: 400 },
      },
      {
        reason: "precondition pr=38",
        extraStep: { name: "ship_merge", host: "local", exit: 76, ms: 200 },
      },
    ];
    for (const { reason: mergeReason, extraStep } of mergeGateCases) {
      const mergeGateFail = deriveShipJobSteps(
        {
          id: "2004",
          state: "failed",
          rebased_onto: baseOnto,
          steps_tip: `${baseOnto} ${headSha}`,
          steps: [...passedSteps, extraStep],
          push_exit: 0,
          pr: 38,
          merge_retries: 1,
          reason: mergeReason,
        },
        LABELS,
      );
      expect(
        mergeGateFail.map((s) => [s.id, s.state]),
        mergeReason,
      ).toEqual([
        ["queued", "done"],
        ["watcher", "done"],
        ["ci", "done"],
        ["push", "done"],
        ["pr", "done"],
        ["merge", "failed"],
      ]);
      expect(mergeGateFail.find((s) => s.id === "merge")?.detail).toBe(mergeReason);
    }
  });
});

describe("devdeckTypes & ThreadDevtoolsPanel helpers", () => {
  it("merges local host, remote nodes, member-joined probes (host-d <-> host-d-linux), and ship.hosts drift", () => {
    const merged = mergeFleetHosts({
      localHost: { name: "host-a", cpu_pct: 12, cpus: 16, load1: 0.7 },
      localServers: [{ id: "devdeck", service: "devdeck", state: "up", port: 3210 }],
      localSessions: [],
      localAlerts: [{ source: "alerts", name: "disk", state: "ok" }],
      nodes: {
        "host-d": {
          status: "up",
          ssh: "host-d",
          members: ["host-d", "host-d-linux"],
          host: { name: "host-d", cpu_pct: 8, load1: 1.2 },
          sessions: [{ id: "s-air", name: "claude", project: "devtools" }],
        },
        "host-b": {
          status: "offline",
          error: "ssh timeout",
        },
      },
      hostsReport: {
        report: {
          hosts: [
            {
              name: "host-a",
              ssh: null,
              reached: true,
              platform: "linux",
              tools: [{ name: "uv", version: "0.13.8", state: "ok" }],
              drift: [],
            },
            {
              name: "host-d-linux",
              ssh: "host-d-linux",
              reached: true,
              platform: "linux-arm64",
              ci_off: true,
              ci_off_reason: "on battery",
              tools: [{ name: "go", version: "1.24", state: "stale" }],
              drift: [{ text: "go 1.24 != 1.25", state: "drift" }],
            },
            {
              name: "host-c",
              ssh: "host-c-wsl",
              reached: true,
              platform: "wsl",
              tools: [{ name: "node", version: "22", state: "ok" }],
            },
          ],
        },
      },
      shipPanel: {
        hosts: {
          hosts: [
            {
              name: "host-d-linux",
              drift: ["go 1.24 != 1.25", "uv missing"],
              notes: ["guest vm"],
            },
          ],
        },
      },
    });

    expect(merged.map((h) => h.id)).toEqual(["host-a", "host-d", "host-b", "host-c"]);
    const local = merged[0]!;
    expect(local.isLocal).toBe(true);
    expect(local.shortName).toBe("host-a");
    expect(local.status).toBe("online");
    expect(local.probeHostName).toBe("host-a");

    const air = merged[1]!;
    expect(air.probeHostName).toBe("host-d-linux");
    expect(air.ciOff).toBe(true);
    expect(air.ciOffReason).toBe("on battery");
    // Routine auto-syncable drift stays online without raising a problem badge on the card.
    expect(air.status).toBe("online");
    expect(air.problem).toBeNull();
    expect(air.drift).toEqual(["go 1.24 != 1.25", "uv missing"]);
    expect(air.sessions).toHaveLength(1);

    const offline = merged[2]!;
    expect(offline.status).toBe("offline");
    expect(offline.problem?.kind).toBe("offline");

    const probeOnly = merged[3]!;
    expect(probeOnly.status).toBe("online");
    expect(probeOnly.ssh).toBe("host-c-wsl");
  });

  it("does not mark a live online node offline when an older hosts-check probe has reached=false", () => {
    const merged = mergeFleetHosts({
      localHost: { name: "host-a" },
      localServers: [],
      localSessions: [],
      localAlerts: [],
      nodes: {
        "host-b": {
          status: "up",
          ssh: "host-b",
          host: { name: "host-b", cpu_pct: 5, load1: 0.2 },
        },
      },
      hostsReport: {
        report: {
          hosts: [
            {
              name: "host-b",
              ssh: "host-b",
              reached: false,
              ci_off: false,
            },
          ],
        },
      },
      shipPanel: null,
    });
    const remote = merged.find((h) => h.id === "host-b");
    expect(remote?.status).toBe("online");
    expect(remote?.problem).toBeNull();
  });

  it("links the manifest local (ssh: null) probe to the local host when OS hostname differs, avoiding duplicate cards", () => {
    const merged = mergeFleetHosts({
      localHost: { name: "Laptop-Host.local", platform: "darwin", cpu_pct: 10, load1: 1.5 },
      localServers: [],
      localSessions: [],
      localAlerts: [],
      nodes: {
        "Laptop-Host.local": {
          status: "up",
          is_local: true,
          host: { name: "Laptop-Host.local", platform: "darwin", cpu_pct: 10, load1: 1.5 },
        },
        "linux-box": {
          status: "up",
          is_local: false,
          host: { name: "linux-box", platform: "linux", cpu_pct: 5, load1: 0.4 },
        },
      },
      hostsReport: {
        report: {
          hosts: [
            {
              name: "laptop-alias",
              ssh: null,
              reached: true,
              platform: "darwin",
              ci_off: false,
            },
            {
              name: "linux-box",
              ssh: "linux-box",
              reached: true,
              platform: "linux",
              ci_off: false,
            },
          ],
        },
      },
      shipPanel: null,
    });

    expect(merged.map((h) => h.id)).toEqual(["Laptop-Host.local", "linux-box"]);
    expect(merged[0]?.probeHostName).toBe("laptop-alias");
    expect(merged[0]?.platform).toBe("darwin");
    expect(merged[1]?.probeHostName).toBe("linux-box");
    expect(merged[1]?.platform).toBe("linux");
  });

  it("does not steal a remote peer node's ssh: null probe onto the local host and prefers live telemetry platform", () => {
    const merged = mergeFleetHosts({
      localHost: { name: "Laptop-Host.local", platform: "darwin", cpu_pct: 12 },
      localServers: [],
      localSessions: [],
      localAlerts: [],
      nodes: {
        "Laptop-Host.local": {
          status: "up",
          is_local: true,
          members: ["laptop-alias"],
          host: { name: "Laptop-Host.local", platform: "darwin", cpu_pct: 12 },
        },
        "linux-box": {
          status: "up",
          is_local: false,
          host: { name: "linux-box", platform: "linux", cpu_pct: 4 },
        },
      },
      hostsReport: {
        report: {
          hosts: [
            {
              name: "linux-box",
              ssh: null,
              reached: true,
              platform: "darwin",
              ci_off: false,
            },
            {
              name: "laptop-alias",
              ssh: "laptop-alias",
              reached: true,
              platform: "darwin",
              ci_off: false,
            },
          ],
        },
      },
      shipPanel: null,
    });

    expect(merged.map((h) => h.id)).toEqual(["Laptop-Host.local", "linux-box"]);
    expect(merged[0]?.probeHostName).toBe("laptop-alias");
    expect(merged[0]?.platform).toBe("darwin");
    expect(merged[1]?.probeHostName).toBe("linux-box");
    expect(merged[1]?.platform).toBe("linux");

    // Also ensure a remote node's `members` prevents the local fallback from stealing that probe.
    const withRemoteMembers = mergeFleetHosts({
      localHost: { name: "Laptop-Host.local", platform: "darwin", cpu_pct: 8 },
      localServers: [],
      localSessions: [],
      localAlerts: [],
      nodes: {
        "Laptop-Host.local": {
          status: "up",
          is_local: true,
          host: { name: "Laptop-Host.local", platform: "darwin", cpu_pct: 8 },
        },
        "remote-parent": {
          status: "up",
          is_local: false,
          members: ["remote-guest"],
          host: { name: "remote-parent", platform: "linux", cpu_pct: 4 },
        },
      },
      hostsReport: {
        report: {
          hosts: [
            {
              name: "remote-guest",
              ssh: null,
              reached: true,
              platform: "darwin",
              ci_off: false,
            },
          ],
        },
      },
      shipPanel: null,
    });
    expect(withRemoteMembers[0]?.probeHostName).toBeNull();
    expect(withRemoteMembers[1]?.probeHostName).toBe("remote-guest");

    // Multiple local aliases in `members` must all be consumed into the single local card,
    // preferring the `ssh: null` probe rather than leaking a second local card.
    const multiLocalAliases = mergeFleetHosts({
      localHost: { name: "Mac.local", platform: "darwin", cpu_pct: 6 },
      localServers: [],
      localSessions: [],
      localAlerts: [],
      nodes: {
        "Mac.local": {
          status: "up",
          is_local: true,
          members: ["alias-ssh", "alias-null"],
          host: { name: "Mac.local", platform: "darwin", cpu_pct: 6 },
        },
      },
      hostsReport: {
        report: {
          hosts: [
            {
              name: "alias-ssh",
              ssh: "alias-ssh",
              reached: true,
              platform: "darwin",
              ci_off: false,
            },
            {
              name: "alias-null",
              ssh: null,
              reached: true,
              platform: "darwin",
              ci_off: false,
            },
          ],
        },
      },
      shipPanel: null,
    });
    expect(multiLocalAliases.map((h) => h.id)).toEqual(["Mac.local"]);
    expect(multiLocalAliases[0]?.probeHostName).toBe("alias-null");
  });

  it("classifies live states and status badge variants accurately", () => {
    expect(isShipQueueJobLive({ id: "a", state: "needs-root" })).toBe(true);
    expect(isShipQueueJobLive({ id: "b", state: "parked" })).toBe(true);
    expect(isShipQueueJobLive({ id: "c", state: "done" })).toBe(false);
    expect(shipQueueStatusVariant("needs-root")).toBe("warning");
    expect(shipQueueStatusVariant("parked")).toBe("warning");
    expect(shipQueueStatusVariant("ci")).toBe("info");
    expect(shipQueueStatusVariant("failed")).toBe("error");
    expect(shipQueueStatusVariant("done")).toBe("success");
  });

  it("isolates parent-thread jobs and sessions without leaking across main or unrelated repos", () => {
    const jobs = [
      { id: "mine-tid", thread_id: "t1", branch: "main", repo: "other" },
      { id: "other-tid", thread_id: "t2", branch: "feat/a", worktree: "/wt/t1", repo: "devtools" },
      { id: "wt-match", worktree: "/wt/t1", branch: "main", repo: "devtools" },
      { id: "main-leak", branch: "main", repo: "devtools" },
      { id: "other-repo-branch", branch: "feat/a", repo: "unrelated" },
      {
        id: "twin-basename-diff-checkout",
        branch: "feat/a",
        repo: "example-org/example-repo",
        primary: "/other/devtools",
      },
      {
        id: "same-repo-branch",
        branch: "feat/a",
        repo: "example-org/example-repo",
        primary: "/data/devtools",
      },
    ];
    expect(
      matchThreadJobs(jobs, "t1", "feat/a", "/wt/t1", "/data/devtools").map((j) => j.id),
    ).toEqual(["mine-tid", "wt-match", "same-repo-branch"]);
    expect(matchThreadJobs(jobs, "t1", "main", "", "/data/devtools").map((j) => j.id)).toEqual([
      "mine-tid",
    ]);

    const sessions = [
      { id: "s1", lease_id: "l1", project: "other" },
      { id: "s2", cwd: "/wt/t1/pkg", branch: "main" },
      { id: "s3", branch: "feat/a", project: "devtools" },
      { id: "s4", branch: "feat/a", project: "other" },
    ];
    expect(
      matchThreadSessions(sessions, "feat/a", "/wt/t1", "/data/devtools").map((s) => s.id),
    ).toEqual(["s2", "s3"]);
  });

  it("normalizes array node.alerts and deduplicates fleet alerts without dropping distinct details", () => {
    const hosts = mergeFleetHosts({
      localHost: { name: "host-a" },
      localServers: [],
      localSessions: [],
      localAlerts: [
        { source: "local", name: "port collision", state: "firing", detail: "port 5432 collision" },
        { source: "local", name: "port collision", state: "firing", detail: "port 8090 collision" },
        { source: "local", name: "port collision", state: "firing", detail: "port 9090 collision" },
        {
          source: "disk",
          name: "host-b:/",
          state: "firing",
          detail: "90.1% full (42.7 GB free)",
        },
      ],
      nodes: {
        "host-b": {
          status: "online",
          alerts: [
            {
              source: "disk",
              name: "host-b:/",
              state: "firing",
              detail: "90.1% full (42.7 GB free)",
            },
          ],
        },
        "host-d": {
          status: "online",
          members: ["host-d", "host-d-linux"],
          alerts: [
            {
              source: "disk",
              name: "host-d-linux:/",
              state: "ok",
              detail: "5.4% full (731.8 GB free)",
            },
          ],
        },
      },
      hostsReport: null,
      shipPanel: null,
    });

    const remoteA34 = hosts.find((h) => h.id === "host-b");
    expect(remoteA34?.alerts).toHaveLength(1);

    const aggregated = aggregateFleetAlerts(hosts);
    const firing = aggregated.filter((a) => isAlertFiring(a.alert.state));
    // All 3 distinct port collisions are preserved + 1 deduplicated disk alert = 4 firing (not 2, not 5).
    expect(firing).toHaveLength(4);
    const diskAlert = firing.find((a) => a.alert.name === "host-b:/");
    expect(diskAlert?.hostShort).toBe("host-b");
    const guestDisk = aggregated.find((a) => a.alert.name === "host-d-linux:/");
    expect(guestDisk?.hostShort).toBe("host-d");
  });

  it("selectVisibleThreadShipJobs shows live jobs, and done or failed jobs only for the 5-minute linger window", () => {
    const t0 = Date.parse("2026-11-21T12:00:00Z");
    const doneRecent = {
      id: "101",
      state: "done",
      submitted_at: "2026-11-21T11:58:00Z",
      last_marker: "DONE job=101 pr=10 at=2026-11-21T12:00:00Z",
    };
    const failedEndMs = Date.parse("2026-11-21T11:52:00Z");
    const failedOld = {
      id: "100",
      state: "failed",
      submitted_at: "2026-11-21T11:50:00Z",
      ended_at: "2026-11-21T11:52:00Z",
      reason: "ci",
      last_marker: "FAILED reason=ci",
    };
    const liveNew = {
      id: "102",
      state: "running",
      submitted_at: "2026-11-21T12:01:00Z",
    };

    // Live job supersedes older failed and done jobs.
    const withLive = selectVisibleThreadShipJobs([failedOld, doneRecent, liveNew], t0 + 60_000);
    expect(withLive.jobs.map((j) => j.id)).toEqual(["102"]);
    expect(withLive.lingerUntilMs).toBeNull();

    // Latest failed job lingers within 5 minutes and exposes exact expiry timestamp.
    const failedLingering = selectVisibleThreadShipJobs([failedOld], failedEndMs + 4 * 60_000);
    expect(failedLingering.jobs.map((j) => j.id)).toEqual(["100"]);
    expect(failedLingering.lingerUntilMs).toBe(failedEndMs + 5 * 60_000);

    // Dismissing the failed job during the linger window hides it immediately.
    const dismissedFailed = selectVisibleThreadShipJobs(
      [failedOld],
      failedEndMs + 4 * 60_000,
      new Set(["100"]),
    );
    expect(dismissedFailed.jobs).toEqual([]);

    // Once the 5-minute linger window expires, the failed job hides automatically.
    const failedExpired = selectVisibleThreadShipJobs([failedOld], failedEndMs + 5 * 60_000);
    expect(failedExpired.jobs).toEqual([]);
    expect(failedExpired.lingerUntilMs).toBeNull();

    // Setting lingerMs to 0 hides failed jobs immediately.
    const failedNoLinger = selectVisibleThreadShipJobs(
      [failedOld],
      failedEndMs + 1_000,
      undefined,
      0,
    );
    expect(failedNoLinger.jobs).toEqual([]);

    // Done job lingers within 5 minutes and exposes exact expiry timestamp.
    const lingering = selectVisibleThreadShipJobs([failedOld, doneRecent], t0 + 4 * 60_000);
    expect(lingering.jobs.map((j) => j.id)).toEqual(["101"]);
    expect(lingering.lingerUntilMs).toBe(t0 + 5 * 60_000);

    // Once the 5-minute linger expires, neither done nor the older superseded failure shows.
    const expired = selectVisibleThreadShipJobs([failedOld, doneRecent], t0 + 5 * 60_000);
    expect(expired.jobs).toEqual([]);
    expect(expired.lingerUntilMs).toBeNull();

    // Cancelled jobs (including ship-queue's failed+reason=cancelled) hide immediately.
    const cancelled = selectVisibleThreadShipJobs(
      [
        {
          id: "103",
          state: "failed",
          reason: "cancelled",
          submitted_at: "2026-11-21T12:02:00Z",
          last_marker: "FAILED reason=cancelled",
        },
      ],
      t0 + 121_000,
    );
    expect(cancelled.jobs).toEqual([]);
  });

  it("selectVisibleThreadShipJobs hides a finished job 5 minutes after its real end in any time zone", () => {
    // Job 1112's `status --json` record (repo names neutral): done, merged, sync clean, and a DONE
    // marker whose `at=` carries milliseconds. Away from UTC, a zone lost at the milliseconds put
    // the end hours late and the card stayed.
    const previousTz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const endMs = Date.parse("2026-11-28T08:50:37.370Z");
      const done: ShipQueueJob = {
        id: "1112",
        repo: "acme-fixture/sample-repo",
        primary: "/work/sample-repo",
        worktree: "/work/wt-148",
        branch: "fix/148-sample",
        title: "fix(sample): hosts check (#148)",
        thread_id: "thread-ship",
        state: "done",
        submitted_at: "2026-11-28T08:45:46.388Z",
        key: "1795855546-j1112",
        steps: [
          { name: "ship_body_check", host: "local", exit: 0, ms: 468 },
          { name: "ship_install", host: "ci-box", exit: 0, ms: 4072 },
          { name: "ship_ci", host: "ci-box", exit: 0, ms: 56365 },
          { name: "ship_merge", host: "local", exit: 0, ms: 3268 },
        ],
        push_exit: 0,
        pr: 154,
        merge_exit: 0,
        sync_exit: 0,
        ended_at: "2026-11-28T08:50:37.370Z",
        last_marker: "DONE job=1112 pr=154 at=2026-11-28T08:50:37.370Z",
        stage: "deployed",
      };
      const { ended_at: _endedAt, ...markerOnly } = done;
      const merged: ShipQueueJob = { ...done, state: "merged", sync_exit: 1 };

      for (const job of [done, markerOnly, merged]) {
        expect(isShipQueueJobLive(job)).toBe(false);
        const shown = selectVisibleThreadShipJobs([job], endMs + 4 * 60_000);
        expect(shown.jobs.map((j) => j.id)).toEqual(["1112"]);
        expect(shown.lingerUntilMs).toBe(endMs + 5 * 60_000);
        expect(selectVisibleThreadShipJobs([job], endMs + 6 * 60_000).jobs).toEqual([]);
        // The elapsed time stops at the end.
        expect(formatShipJobElapsed(job, endMs + 4 * 60_000)).toBe("4m 50s");
        expect(formatShipJobElapsed(job, endMs + 6 * 3_600_000)).toBe("4m 50s");
      }

      // A failed job that ended later lingers for 5 minutes and then hides automatically.
      const failedEndMs = Date.parse("2026-11-28T08:51:02.455Z");
      const failed: ShipQueueJob = {
        id: "1113",
        thread_id: "thread-ship",
        state: "failed",
        submitted_at: "2026-11-28T08:45:53.334Z",
        ended_at: "2026-11-28T08:51:02.455Z",
        reason: "ci step=ship_ci exit=1",
        last_marker: "FAILED reason=ci step=ship_ci exit=1",
      };
      const shownFailed = selectVisibleThreadShipJobs([done, failed], failedEndMs + 4 * 60_000);
      expect(shownFailed.jobs.map((j) => j.id)).toEqual(["1113"]);
      expect(shownFailed.lingerUntilMs).toBe(failedEndMs + 5 * 60_000);
      expect(
        selectVisibleThreadShipJobs([done, failed], failedEndMs + 4 * 60_000, new Set(["1113"]))
          .jobs,
      ).toEqual([]);
      expect(selectVisibleThreadShipJobs([done, failed], failedEndMs + 5 * 60_000).jobs).toEqual(
        [],
      );
      const later = endMs + 6 * 3_600_000;
      expect(selectVisibleThreadShipJobs([done, failed], later).jobs).toEqual([]);

      // A live job shows while it runs, with a running elapsed time.
      const live: ShipQueueJob = {
        id: "1114",
        thread_id: "thread-ship",
        state: "running",
        submitted_at: "2026-11-28T09:00:00.000Z",
        merge_exit: 0,
        last_marker: "POST_MERGE job=1114",
      };
      const running = selectVisibleThreadShipJobs([done, failed, live], later);
      expect(running.jobs.map((j) => j.id)).toEqual(["1114"]);
      expect(formatShipJobElapsed(live, Date.parse("2026-11-28T09:02:05.000Z"))).toBe("2m 05s");
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });
});
