import { describe, expect, it } from "vite-plus/test";

import type { DevdeckSessionItem } from "./devdeckTypes";
import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import type { JobSummary } from "./jobs/jobTypes";
import {
  matchThreadJobs,
  matchThreadSessions,
  selectVisibleThreadManagedJobs,
  selectVisibleThreadShipJobs,
} from "./threadShipStatus";

describe("matchThreadJobs and selectVisibleThreadShipJobs", () => {
  it("matches jobs by thread_id, worktree, or non-default branch within the same checkout", () => {
    const jobs: ShipQueueJob[] = [
      { id: "1", thread_id: "thread-a", state: "running" },
      { id: "2", worktree: "/data/wt/b", branch: "feat/b", state: "running" },
      {
        id: "3",
        primary: "/home/dev/Dev/app-one",
        branch: "feat/shared",
        state: "running",
      },
      {
        id: "4",
        primary: "/home/dev/Dev/app-two",
        branch: "feat/shared",
        state: "running",
      },
    ];

    expect(
      matchThreadJobs(jobs, "thread-a", "main", "", "/home/dev/Dev/app-one").map((j) => j.id),
    ).toEqual(["1"]);
    expect(
      matchThreadJobs(jobs, "thread-b", "feat/b", "/data/wt/b", "/home/dev/Dev/app-one").map(
        (j) => j.id,
      ),
    ).toEqual(["2"]);
    expect(
      matchThreadJobs(jobs, "thread-c", "feat/shared", "", "/home/dev/Dev/app-one").map(
        (j) => j.id,
      ),
    ).toEqual(["3"]);
  });

  it("returns live ship jobs first and lingers the latest completed job until expiry or dismissal", () => {
    const nowMs = Date.parse("2026-12-16T12:02:00.000Z");
    const doneJob: ShipQueueJob = {
      id: "10",
      state: "done",
      ended_at: "2026-12-16T12:00:00.000Z",
    };
    const visible = selectVisibleThreadShipJobs([doneJob], nowMs);
    expect(visible.jobs.map((j) => j.id)).toEqual(["10"]);
    expect(visible.lingerUntilMs).toBe(Date.parse("2026-12-16T12:05:00.000Z"));
    expect(selectVisibleThreadShipJobs([doneJob], nowMs, new Set(["10"])).jobs).toEqual([]);
    expect(selectVisibleThreadShipJobs([doneJob], nowMs + 10 * 60_000).jobs).toEqual([]);
  });
});

describe("selectVisibleThreadManagedJobs and matchThreadSessions", () => {
  it("caps visible live managed jobs at 3 and hides cancelled terminal jobs", () => {
    const mkJob = (id: string, state: JobSummary["state"], startedAt: string): JobSummary => ({
      id,
      revision: 1,
      source: "background",
      kind: "command",
      title: id,
      phaseLabel: state,
      state,
      binding: { threadId: "t1", host: "dev-host" },
      timing: {
        startedAt,
        ...(state === "running" ? {} : { endedAt: startedAt }),
      },
      cancellable: state === "running",
    });
    const live = [1, 2, 3, 4].map((n) => mkJob(`j${n}`, "running", `2026-12-16T12:0${n}:00.000Z`));
    const res = selectVisibleThreadManagedJobs(live, Date.parse("2026-12-16T12:10:00.000Z"));
    expect(res.jobs.map((j) => j.id)).toEqual(["j4", "j3", "j2"]);
    expect(res.hiddenLiveCount).toBe(1);

    const cancelled = mkJob("jc", "cancelled", "2026-12-16T12:09:00.000Z");
    expect(
      selectVisibleThreadManagedJobs([cancelled], Date.parse("2026-12-16T12:10:00.000Z")).jobs,
    ).toEqual([]);
  });

  it("filters passive observed sessions and matches actionable worktree sessions", () => {
    const sessions: DevdeckSessionItem[] = [
      {
        id: "s1",
        name: "Observed daemon",
        managed: "observed",
        cwd: "/data/wt/a",
        close_allowed: false,
      },
      { id: "s2", name: "agent", cwd: "/data/wt/a/sub", close_allowed: true },
    ];
    expect(
      matchThreadSessions(sessions, "feat/a", "/data/wt/a", "/home/dev/Dev/repo").map((s) => s.id),
    ).toEqual(["s2"]);
  });
});
