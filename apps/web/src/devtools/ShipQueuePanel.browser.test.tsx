import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { ShipQueueJob } from "./devtoolsShipQueueTypes";
import type { JobSummary } from "./jobs/jobTypes";

// The owner's default desktop window (`DEFAULT_MAIN_WINDOW_SIZE`), less the 16rem thread sidebar
// and the page gutters: the width the Ship Queue table gets by default.
const WINDOW = { width: 1100, height: 780 };
const PANEL_WIDTH = 796;

const LOG_TAIL = [
  "QUEUED job=1001 branch=fix/sample-sync at=2026-01-02T10:00:00.000Z",
  "STARTED job=1001 branch=fix/sample-sync at=2026-01-02T10:00:04.000Z",
  ...Array.from({ length: 40 }, (_, i) => `  build output line ${i}`),
  "PUSH_EXIT=0",
  "PR=63",
  "MERGE_EXIT=0",
  "POST_MERGE job=1001",
  "  install.sh: unknown argument: --bin-dir",
  "  post-merge sync exited 64 (PR #63 remains merged)",
  "SYNC_EXIT=64",
  "DONE job=1001 pr=63 at=2026-01-02T10:00:42.000Z",
];

const JOBS: ReadonlyArray<ShipQueueJob> = [
  {
    id: "1000",
    repo: "acme-fixture/sample-repo",
    branch: "fix/sample-old",
    title: "fix: the oldest recent job",
    state: "failed",
    reason: "ci step=ship_ci exit=1",
    submitted_at: "2026-01-02T09:00:00.000Z",
    steps: [
      { name: "ship_body_check", host: "local", exit: 0, ms: 410 },
      { name: "ship_ci", host: "ci-host-builder-01", exit: 1, ms: 61_200 },
    ],
  },
  {
    id: "1001",
    repo: "acme-fixture/sample-repo",
    branch: "fix/sample-sync",
    title: "fix: a merged job with a broken post-merge hook",
    state: "done",
    submitted_at: "2026-01-02T10:00:00.000Z",
    push_exit: 0,
    pr: 63,
    merge_exit: 0,
    sync_exit: 64,
    sync_reason: "install.sh: unknown argument: --bin-dir",
    post_merge: true,
    stage: "deployed",
    last_marker: "DONE job=1001 pr=63 at=2026-01-02T10:00:42.000Z",
    rebased_onto: "92ff0541b17cbfde606650a8207a1d067f4917aa",
    pushed_sha: "b58f67ee6a40f6c18deeb05f651e990b20cea4ab",
    steps: [
      { name: "ship_body_check", host: "local", exit: 0, ms: 420 },
      { name: "ship_install", host: "ci-host-builder-01", exit: 0, ms: 2767 },
      { name: "ship_ci", host: "ci-host-builder-01", exit: 0, ms: 38_897 },
      { name: "ship_merge", host: "local", exit: 0, ms: 3464 },
    ],
    challenge_override: {
      reason: "The finding covers a fixed trust path that is intended.",
      at: "2026-01-02T10:00:30.000Z",
    },
  },
  {
    id: "1002",
    repo: "acme-fixture/other-repo",
    branch: "feat/sample-new",
    title: "feat: the newest recent job",
    state: "done",
    submitted_at: "2026-01-02T11:00:00.000Z",
    pr: 64,
    merge_exit: 0,
  },
];

const ACTIVE_JOBS: ReadonlyArray<ShipQueueJob> = [
  {
    id: "1003",
    repo: "acme-fixture/sample-repo",
    branch: "feat/101-older-active",
    title: "feat: older active running job (#101)",
    state: "running",
    submitted_at: "2026-01-02T12:00:00.000Z",
    ci_lease: { host: "ci-host-builder-01" },
  },
  {
    id: "1004",
    repo: "acme-fixture/sample-repo",
    branch: "feat/102-newer-active",
    title: "feat: newer active queued job (#102)",
    state: "queued",
    submitted_at: "2026-01-02T12:05:00.000Z",
  },
];

let activeMockSummaries: ReadonlyArray<JobSummary> = [];

const summaries: ReadonlyArray<JobSummary> = JOBS.map((job) => ({
  id: `ship:${job.id}`,
  revision: 1,
  source: "ship-queue",
  kind: "ship",
  title: job.title ?? "",
  phaseLabel: "Shipping",
  state: job.state === "failed" ? "failed" : "done",
  binding: { host: "queue-host" },
  timing: { startedAt: job.submitted_at ?? "" },
  cancellable: false,
  shipJob: job,
}));

const activeSummaries: ReadonlyArray<JobSummary> = ACTIVE_JOBS.map((job) => ({
  id: `ship:${job.id}`,
  revision: 1,
  source: "ship-queue",
  kind: "ship",
  title: job.title ?? "",
  phaseLabel: "Shipping",
  state: job.state === "queued" ? "queued" : "running",
  binding: { host: "queue-host" },
  timing: { startedAt: job.submitted_at ?? "" },
  cancellable: true,
  shipJob: job,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
  };
});

vi.mock("./devtoolsStreams", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsStreams")>();
  return {
    ...actual,
    useSharedDevdeck: () => ({
      panels: null,
      live: false,
      error: null,
      unsupported: false,
      status: "ready" as const,
    }),
  };
});

vi.mock("./devtoolsClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsClient")>();
  return {
    ...actual,
    fetchDevtoolsJson: () => Promise.resolve({ ok: true, status: 200, data: { repos: [] } }),
  };
});

const jobDetailSpy = vi.fn();

let mockQueueMetaError: string | undefined;

vi.mock("./jobs/jobsStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./jobs/jobsStore")>();
  return {
    ...actual,
    useSharedJobs: () => {
      const all = [...activeMockSummaries, ...summaries];
      return {
        jobs: all,
        jobsById: new Map(all.map((s) => [s.id, s])),
        queueMeta: mockQueueMetaError ? { error: mockQueueMetaError } : {},
        live: true,
        error: null,
        unsupported: false,
        legacyFallback: false,
        status: "ready" as const,
      };
    },
    useJobDetail: (env: unknown, jobId: string | null, revision: number) => {
      jobDetailSpy(env, jobId, revision);
      return {
        detail: jobId ? { id: jobId, revision: 1, series: [], logTail: LOG_TAIL } : null,
        loading: false,
        error: null,
        status: "ready" as const,
        retry: () => {},
      };
    },
  };
});

import "~/index.css";
import { render } from "../../test/render";
import { TooltipProvider } from "../components/ui/tooltip";
import { ShipQueueJobDetails } from "./ShipQueueJobDetails";
import { ShipQueueMiniCard } from "./ShipQueueMiniCard";
import { ShipQueuePanel } from "./ShipQueuePanel";
import { ThreadDevtoolsPanel } from "./ThreadDevtoolsPanel";

async function renderPanel(options: { width?: number; theme?: "light" | "dark" } = {}) {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(WINDOW.width, WINDOW.height);
  const dark = options.theme === "dark";
  document.documentElement.classList.toggle("dark", dark);
  const screen = await render(
    <TooltipProvider delay={0}>
      <div style={{ width: options.width ?? PANEL_WIDTH }}>
        <ShipQueuePanel environmentId={"env-local" as EnvironmentId} />
      </div>
    </TooltipProvider>,
  );
  return {
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      document.documentElement.classList.remove("dark");
      await page.viewport(previous.width, previous.height);
    },
  };
}

function rowFor(id: string): HTMLElement {
  const row = Array.from(
    document.querySelectorAll<HTMLElement>('[data-testid="ship-queue-row"]'),
  ).find((el) => el.textContent?.includes(`#${id}`));
  if (!row) throw new Error(`No row for #${id}`);
  return row;
}

function headerCell(label: string): HTMLElement {
  const header = page.getByText("Queue #", { exact: true }).element().parentElement!;
  const cell = Array.from(header.children).find((el) => el.textContent === label);
  if (!cell) throw new Error(`No header cell ${label}`);
  return cell as HTMLElement;
}

function fitsInBox(el: Element): boolean {
  return el.scrollWidth <= el.clientWidth + 1;
}

describe("ShipQueuePanel at the default window size", () => {
  it("shows the repo name and the CI host in full, and links the PR of a job without pr_repo", async () => {
    await using _screen = await renderPanel();
    await expect.element(page.getByText("#1001", { exact: true })).toBeVisible();

    const row = rowFor("1001");
    expect(row.textContent).toContain("sample-repo");
    expect(row.textContent).not.toContain("acme-fixture");
    const host = row.querySelector<HTMLElement>('[data-testid="ship-queue-ci-host"]')!;
    expect(host.textContent).toBe("ci-host-builder-01");
    expect(fitsInBox(host)).toBe(true);

    const prLink = Array.from(row.querySelectorAll("a")).find((a) => a.textContent === "#63");
    expect(prLink?.getAttribute("href")).toBe(
      "https://github.com/acme-fixture/sample-repo/pull/63",
    );
  });

  it("lists recent jobs newest first", async () => {
    activeMockSummaries = [];
    await using _screen = await renderPanel();
    await expect.element(page.getByText("#1002", { exact: true })).toBeVisible();
    const ids = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="ship-queue-row"]'),
    ).map((row) => /#(\d+)/.exec(row.textContent ?? "")?.[1]);
    expect(ids).toEqual(["1002", "1001", "1000"]);
  });

  it("shows status badges on running active jobs, differentiates Active vs Recent, and sorts active jobs FIFO oldest first", async () => {
    activeMockSummaries = activeSummaries;
    try {
      await using _screen = await renderPanel();
      await expect.element(page.getByText("#1004", { exact: true })).toBeVisible();
      const ids = Array.from(
        document.querySelectorAll<HTMLElement>('[data-testid="ship-queue-row"]'),
      ).map((row) => /#(\d+)/.exec(row.textContent ?? "")?.[1]);
      // Active jobs appear oldest-first (FIFO head of queue at top) above newest-first recent jobs.
      expect(ids).toEqual(["1003", "1004", "1002", "1001", "1000"]);
      const runningRow = rowFor("1003");
      expect(runningRow.dataset.live).toBe("true");
      expect(runningRow.textContent).toContain("running");
      const recentRow = rowFor("1002");
      expect(recentRow.dataset.live).toBe("false");
    } finally {
      activeMockSummaries = [];
    }
  });

  it("shows a done job's failed post-merge sync as a warning with its reason, not as a failure", async () => {
    await using _screen = await renderPanel();
    await expect.element(page.getByText("#1001", { exact: true })).toBeVisible();
    const row = rowFor("1001");
    expect(row.textContent).toContain("done");
    expect(row.textContent).not.toContain("failed");
    expect(row.textContent).toContain(
      "post-merge sync exit 64: install.sh: unknown argument: --bin-dir",
    );
    expect(row.querySelector(".text-destructive")).toBeNull();
    // Elapsed reads the DONE marker's millisecond UTC stamp, not a zone-shifted local time.
    expect(row.textContent).toContain("42s");

    await userEvent.click(page.getByRole("button", { name: "Expand job details" }).nth(1));
    const sync = row.querySelector<HTMLElement>('[data-testid="ship-job-sync"]')!;
    expect(sync.textContent).toContain("exit 64: install.sh: unknown argument: --bin-dir");
    expect(sync.textContent).toContain("PR #63 stays merged");
    expect(sync.className).toContain("text-warning");
  });

  it("expands to step hosts and timings without loading logs, and opens logs lazily in a spacious modal", async () => {
    jobDetailSpy.mockClear();
    await using _screen = await renderPanel();
    await expect.element(page.getByText("#1001", { exact: true })).toBeVisible();
    // Opening Ship Queue loads zero job log details.
    expect(jobDetailSpy).not.toHaveBeenCalled();

    await userEvent.click(page.getByRole("button", { name: "Expand job details" }).nth(1));

    const details = rowFor("1001").querySelector<HTMLElement>('[data-testid="ship-job-details"]')!;
    // The pipeline steps stay in the collapsed row; the expansion does not list them again.
    expect(details.textContent).not.toContain("CI & Checks");
    expect(details.textContent).not.toContain("Merge Gate");
    // Expanding a row shows step timings & facts without eagerly fetching logs.
    expect(jobDetailSpy).not.toHaveBeenCalled();
    expect(details.querySelector('[role="log"]')).toBeNull();

    const table = page.getByRole("table", { name: "Step timings" });
    await expect.element(table).toBeVisible();
    const cells = Array.from(table.element().querySelectorAll("tbody tr")).map((tr) =>
      Array.from(tr.querySelectorAll("td")).map((td) => td.textContent),
    );
    expect(cells).toContainEqual(["ship_ci", "ci-host-builder-01", "38.9s", "0"]);
    expect(cells).toContainEqual(["ship_body_check", "local", "420ms", "0"]);

    expect(details.textContent).toContain("Resumed after review at");
    expect(details.textContent).toContain("The finding covers a fixed trust path");
    expect(details.textContent).toContain("onto 92ff054");
    expect(details.textContent).toContain("pushed b58f67e");

    // Clicking View logs lazily opens the spacious logs modal and fetches log lines on demand.
    await userEvent.click(page.getByRole("button", { name: "View logs", exact: true }));
    const modal = page.getByTestId("ship-queue-log-modal");
    await expect.element(modal).toBeVisible();
    expect(jobDetailSpy).toHaveBeenCalledWith("env-local", "ship:1001", 1);

    const log = page.getByRole("log", { name: "Job log" });
    await expect.element(log).toBeVisible();
    const logEl = log.element() as HTMLElement;
    expect(logEl.getBoundingClientRect().height).toBeGreaterThan(WINDOW.height * 0.4);
    expect(logEl.scrollHeight).toBeGreaterThan(logEl.clientHeight);
    // The modal opens pinned to the newest lines.
    const lastLine = Array.from(logEl.querySelectorAll("div > div")).at(-1)!;
    expect(lastLine.textContent).toBe("DONE job=1001 pr=63 at=2026-01-02T10:00:42.000Z");
    const logBox = logEl.getBoundingClientRect();
    const lastBox = lastLine.getBoundingClientRect();
    expect(lastBox.bottom).toBeLessThanOrEqual(logBox.bottom + 1);
    expect(lastBox.top).toBeGreaterThanOrEqual(logBox.top - 1);
  });

  it("shows a failed job's reason and the host of its failing step", async () => {
    await using _screen = await renderPanel();
    await expect.element(page.getByText("#1000", { exact: true })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Expand job details" }).nth(2));
    const details = rowFor("1000").querySelector<HTMLElement>('[data-testid="ship-job-details"]')!;
    expect(details.textContent).toContain("ci step=ship_ci exit=1");
    const ciRow = Array.from(details.querySelectorAll("tbody tr")).find((tr) =>
      tr.textContent?.startsWith("ship_ci"),
    )!;
    expect(ciRow.textContent).toContain("ci-host-builder-01");
    expect(ciRow.textContent).toContain("1m 01s");
  });

  it.each(["light", "dark"] as const)(
    "keeps the Title column wide in a narrow panel, with PR and When under the title (%s)",
    async (theme) => {
      await using _screen = await renderPanel({ width: 560, theme });
      await expect.element(page.getByText("#1001", { exact: true })).toBeVisible();
      expect(document.documentElement.classList.contains("dark")).toBe(theme === "dark");

      const row = rowFor("1001");
      const title = Array.from(row.querySelectorAll("button")).find((b) =>
        b.textContent?.startsWith("fix: a merged job"),
      )!;
      // The full eight-column grid leaves the Title column about 20px here; the narrow grid ~186px.
      const titleCell = title.closest(".space-y-1")!;
      expect(titleCell.getBoundingClientRect().width).toBeGreaterThan(160);
      expect(title.getBoundingClientRect().width).toBeGreaterThan(150);

      const narrowMeta = row.querySelector<HTMLElement>('[data-testid="ship-queue-narrow-meta"]')!;
      expect(getComputedStyle(narrowMeta).display).toBe("flex");
      const prLink = Array.from(narrowMeta.querySelectorAll("a")).find(
        (a) => a.textContent === "#63",
      );
      expect(prLink?.getAttribute("href")).toBe(
        "https://github.com/acme-fixture/sample-repo/pull/63",
      );
      expect(headerCell("PR").getBoundingClientRect().width).toBe(0);
      expect(headerCell("When").getBoundingClientRect().width).toBe(0);
      // Nothing in the row spills past its edge.
      const rowBox = row.getBoundingClientRect();
      for (const el of Array.from(row.querySelectorAll<HTMLElement>("*"))) {
        const box = el.getBoundingClientRect();
        if (box.width === 0) continue;
        expect(box.right).toBeLessThanOrEqual(rowBox.right + 1);
      }
    },
  );

  it("keeps PR and When in their own columns at the default width", async () => {
    await using _screen = await renderPanel();
    await expect.element(page.getByText("#1001", { exact: true })).toBeVisible();
    const narrowMeta = rowFor("1001").querySelector<HTMLElement>(
      '[data-testid="ship-queue-narrow-meta"]',
    )!;
    expect(getComputedStyle(narrowMeta).display).toBe("none");
    expect(headerCell("PR").getBoundingClientRect().width).toBeGreaterThan(0);
    expect(headerCell("When").getBoundingClientRect().width).toBeGreaterThan(0);
  });

  it("shows what a waiting job waits on from the queue's waiting_for", async () => {
    const waitingJob = (waitingFor: string): ShipQueueJob => ({
      id: "1003",
      state: "waiting",
      waiting_for: waitingFor,
      ci_wait: { reason: "no CI host has room" },
    });
    {
      await using _screen = await render(<ShipQueueJobDetails job={waitingJob("action")} />);
      await expect
        .element(page.getByText("the owner's approval · no CI host has room", { exact: true }))
        .toBeVisible();
    }
    {
      await using _screen = await render(
        <ShipQueueJobDetails
          job={{ ...waitingJob("action"), action_expires_at: "2026-01-02T10:15:00.000Z" }}
        />,
      );
      await expect
        .element(page.getByText(/the owner's approval \(Expires .+\) · no CI host has room/))
        .toBeVisible();
    }
    await using _screen = await render(<ShipQueueJobDetails job={waitingJob("challenge")} />);
    await expect
      .element(
        page.getByText("on hold pending agent review · no CI host has room", {
          exact: true,
        }),
      )
      .toBeVisible();
  });

  it("renders ShipQueueMiniCard in yellow On hold state and shows the CI host from steps or ci_lease", async () => {
    const heldJob: ShipQueueJob = {
      id: "1004",
      state: "waiting",
      waiting_for: "challenge",
      challenged_tip: "abcdef1234567890",
      steps_tip: "abcdef1234567890",
      submitted_at: "2026-01-02T10:00:00.000Z",
      steps: [
        { name: "ship_body_check", host: "local", exit: 0, ms: 200 },
        { name: "ship_ci", host: "ci-host-builder-02", exit: 0, ms: 18_000 },
      ],
    };
    await using _screen = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={heldJob}
            nowMs={Date.parse("2026-01-02T10:01:00.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={() => {}}
            onDismiss={() => {}}
          />
        </div>
      </TooltipProvider>,
    );
    const label = page.getByText("On hold", { exact: true });
    await expect.element(label).toBeVisible();
    expect(label.element().parentElement?.className).toContain("text-warning-foreground");
    await expect
      .element(page.getByTestId("ship-queue-host"))
      .toHaveTextContent("ci-host-builder-02");
  });

  it("keeps ShipQueueMiniCard blue on its last step while a merged job still runs", async () => {
    const merged: ShipQueueJob = {
      id: "1005",
      state: "running",
      submitted_at: "2026-01-02T10:00:00.000Z",
      push_exit: 0,
      pr: 65,
      merge_exit: 0,
    };
    const cases: ReadonlyArray<readonly [ShipQueueJob, string]> = [
      [{ ...merged, stage: "cleanup", last_marker: "MERGE_EXIT=0" }, "Merge"],
      [{ ...merged, stage: "deploy", last_marker: "POST_MERGE job=1005" }, "Deploy"],
      [{ ...merged, stage: "deployed", sync_exit: 0, last_marker: "SYNC_EXIT=0" }, "Deploy"],
    ];
    for (const [job, step] of cases) {
      await using _screen = await render(
        <TooltipProvider delay={0}>
          <div style={{ width: 220 }}>
            <ShipQueueMiniCard
              job={job}
              nowMs={Date.parse("2026-01-02T10:01:00.000Z")}
              cancelling={false}
              actionError={null}
              onCancel={() => {}}
              onDismiss={() => {}}
            />
          </div>
        </TooltipProvider>,
      );
      const label = page.getByText(step, { exact: true });
      await expect.element(label).toBeVisible();
      expect(label.element().parentElement?.className).toContain("text-info-foreground");
      expect(document.querySelector(".bg-info.animate-pulse")).not.toBeNull();
    }
  });

  it("renders a constant 7-bar strip from start to finish when has_post_merge is set and 6 bars without it", async () => {
    const withDeployStart: ShipQueueJob = {
      id: "1006",
      state: "running",
      has_post_merge: true,
      submitted_at: "2026-01-02T10:00:00.000Z",
      push_exit: 0,
      pr: 66,
    };
    const withDeployAfterMerge: ShipQueueJob = {
      ...withDeployStart,
      merge_exit: 0,
      stage: "cleanup",
      last_marker: "MERGE_EXIT=0",
    };
    const withoutDeploy: ShipQueueJob = {
      id: "1007",
      state: "running",
      submitted_at: "2026-01-02T10:00:00.000Z",
      push_exit: 0,
      pr: 67,
    };

    const countBars = () => document.querySelectorAll(".h-1.flex-1.rounded-full");

    await using screen1 = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={withDeployStart}
            nowMs={Date.parse("2026-01-02T10:01:00.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={() => {}}
            onDismiss={() => {}}
          />
        </div>
      </TooltipProvider>,
    );
    await expect.element(page.getByText("Merge", { exact: true })).toBeVisible();
    const startBars = countBars();
    expect(startBars).toHaveLength(7);
    expect(startBars[5]?.className).toContain("bg-info");
    expect(startBars[6]?.className).toContain("bg-muted");
    await screen1[Symbol.asyncDispose]();

    await using screen2 = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={withDeployAfterMerge}
            nowMs={Date.parse("2026-01-02T10:01:00.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={() => {}}
            onDismiss={() => {}}
          />
        </div>
      </TooltipProvider>,
    );
    await expect.element(page.getByText("Deploy", { exact: true })).toBeVisible();
    const afterMergeBars = countBars();
    expect(afterMergeBars).toHaveLength(7);
    expect(afterMergeBars[5]?.className).toContain("bg-success");
    expect(afterMergeBars[6]?.className).toContain("bg-info");
    await screen2[Symbol.asyncDispose]();

    await using _screen3 = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={withoutDeploy}
            nowMs={Date.parse("2026-01-02T10:01:00.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={() => {}}
            onDismiss={() => {}}
          />
        </div>
      </TooltipProvider>,
    );
    await expect.element(page.getByText("Merge", { exact: true })).toBeVisible();
    expect(countBars()).toHaveLength(6);
  });

  it("renders live cerno signal bars and stall anomaly on ShipQueueMiniCard without duplicating jobs", async () => {
    const runningJob: ShipQueueJob = {
      id: "1990",
      repo: "acme/demo-repo",
      branch: "feat/cerno-ship",
      state: "running",
      title: "Run supervised CI",
      submitted_at: "2026-01-02T10:00:00.000Z",
      ci_lease: { host: "ci-worker" },
    };

    await using _screen = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 240 }}>
          <ShipQueueMiniCard
            job={runningJob}
            cerno={{
              checkedAt: "2026-01-02T10:03:00.000Z",
              state: "RUNNING",
              tone: "warning",
              pips: 2,
              label: "Stalled",
              confidence: 0.92,
              summary: "Silent for 185s (futex_do_wait)",
            }}
            anomaly="Silent for 185s (futex_do_wait)"
            nowMs={Date.parse("2026-01-02T10:03:05.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={() => {}}
            onDismiss={() => {}}
          />
        </div>
      </TooltipProvider>,
    );

    await expect.element(page.getByTestId("cerno-signal-bars")).toBeVisible();
    await expect
      .element(page.getByTestId("ship-queue-mini-anomaly"))
      .toHaveTextContent("Silent for 185s (futex_do_wait)");
  });

  it("keeps ShipQueueMiniCard monotonic from On hold -> Push (resumed) -> Deploy (auto-deploy) with 7 bars", async () => {
    const baseOnto = "f337bab64060d48b77c089d2521a86cf7b596152";
    const headSha = "9c6552004615496efc8b3feef3c0e735437f1f54";
    const ciSteps = [
      { name: "ship_body_check", host: "local", exit: 0, ms: 480 },
      { name: "ship_ci", host: "ci-host-a", exit: 0, ms: 3859 },
    ];
    const countBars = () => document.querySelectorAll(".h-1.flex-1.rounded-full");

    // 1. On hold after CI passed: CI green, Push yellow, label "On hold".
    const heldJob: ShipQueueJob = {
      id: "2002",
      state: "waiting",
      waiting_for: "challenge",
      has_post_merge: true,
      rebased_onto: baseOnto,
      steps_tip: `${baseOnto} ${headSha}`,
      challenged_tip: headSha,
      steps: ciSteps,
      submitted_at: "2026-01-02T10:00:00.000Z",
    };
    await using s1 = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={heldJob}
            nowMs={Date.parse("2026-01-02T10:01:00.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={() => {}}
            onDismiss={() => {}}
          />
        </div>
      </TooltipProvider>,
    );
    await expect.element(page.getByText("On hold", { exact: true })).toBeVisible();
    expect(countBars()).toHaveLength(7);
    expect(countBars()[2]?.className).toContain("bg-success");
    expect(countBars()[3]?.className).toContain("bg-warning");
    await s1[Symbol.asyncDispose]();

    // 2. Resumed before PUSH_EXIT=0 lands: CI stays green, Push turns blue (never regresses back to CI).
    const resumedJob: ShipQueueJob = {
      id: "2002",
      state: "running",
      has_post_merge: true,
      rebased_onto: baseOnto,
      steps_tip: `${baseOnto} ${headSha}`,
      challenge_override: { reason: "low-value finding", at: "2026-01-02T10:01:20.000Z" },
      steps: ciSteps,
      stage: "ci",
      last_marker: "OVERRIDDEN job=2002 reason=low-value finding",
      submitted_at: "2026-01-02T10:00:00.000Z",
    };
    await using s2 = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={resumedJob}
            nowMs={Date.parse("2026-01-02T10:01:25.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={() => {}}
            onDismiss={() => {}}
          />
        </div>
      </TooltipProvider>,
    );
    await expect.element(page.getByText("Push", { exact: true })).toBeVisible();
    expect(countBars()).toHaveLength(7);
    expect(countBars()[2]?.className).toContain("bg-success");
    expect(countBars()[3]?.className).toContain("bg-info");
    await s2[Symbol.asyncDispose]();

    // 3. Auto-deploy running after merge: Merge green, Deploy blue pulsing, label "Deploy".
    const autoDeployJob: ShipQueueJob = {
      id: "2002",
      state: "running",
      has_post_merge: true,
      rebased_onto: baseOnto,
      steps_tip: `${baseOnto} ${headSha}`,
      steps: ciSteps,
      push_exit: 0,
      pr: 38,
      merge_exit: 0,
      stage: "deploy",
      last_marker:
        "DEPLOY_APPROVED job=2002 env=default sha=c971631a6320 approval=t3d_auto auto=true",
      submitted_at: "2026-01-02T10:00:00.000Z",
    };
    await using _s3 = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={autoDeployJob}
            nowMs={Date.parse("2026-01-02T10:02:00.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={() => {}}
            onDismiss={() => {}}
          />
        </div>
      </TooltipProvider>,
    );
    await expect.element(page.getByText("Deploy", { exact: true })).toBeVisible();
    expect(countBars()).toHaveLength(7);
    expect(countBars()[5]?.className).toContain("bg-success");
    expect(countBars()[6]?.className).toContain("bg-info");
  });

  it("renders a visible banner when queueMeta.error is reported while cached jobs exist", async () => {
    mockQueueMetaError = "ship-queue output exceeded limit";
    try {
      await using _screen = await renderPanel();
      await expect.element(page.getByText("ship-queue output exceeded limit")).toBeVisible();
      await expect.element(page.getByText("#1001", { exact: true })).toBeVisible();
    } finally {
      mockQueueMetaError = undefined;
    }
  });

  it("invokes onInspect when clicking ShipQueueMiniCard status or body, but not on PR link, Cancel, or Dismiss", async () => {
    const onInspect = vi.fn();
    const onCancel = vi.fn();
    const onDismiss = vi.fn();

    const liveJob: ShipQueueJob = {
      id: "3001",
      repo: "acme-fixture/sample-repo",
      branch: "fix/clickable-card",
      title: "fix: clickable sidebar ship card",
      state: "running",
      pr: 91,
      ci_lease: { host: "ci-host-builder-01" },
      submitted_at: "2026-01-02T10:00:00.000Z",
    };

    await using s1 = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={liveJob}
            nowMs={Date.parse("2026-01-02T10:01:00.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={onCancel}
            onDismiss={onDismiss}
            onInspect={onInspect}
          />
        </div>
      </TooltipProvider>,
    );

    const inspectBtn = page.getByRole("button", {
      name: "Inspect job: fix: clickable sidebar ship card",
    });
    await expect.element(inspectBtn).toBeVisible();
    await userEvent.click(inspectBtn);
    expect(onInspect).toHaveBeenCalledTimes(1);

    await userEvent.click(page.getByTestId("ship-queue-host"));
    expect(onInspect).toHaveBeenCalledTimes(2);

    const prLink = page.getByRole("link", { name: "Open Pull Request" }).element();
    prLink.addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(prLink);
    expect(onInspect).toHaveBeenCalledTimes(2);

    await userEvent.click(page.getByRole("button", { name: "Cancel job" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onInspect).toHaveBeenCalledTimes(2);
    await s1[Symbol.asyncDispose]();

    const doneJob: ShipQueueJob = { ...liveJob, state: "done", merge_exit: 0 };
    await using _s2 = await render(
      <TooltipProvider delay={0}>
        <div style={{ width: 220 }}>
          <ShipQueueMiniCard
            job={doneJob}
            nowMs={Date.parse("2026-01-02T10:02:00.000Z")}
            cancelling={false}
            actionError={null}
            onCancel={onCancel}
            onDismiss={onDismiss}
            onInspect={onInspect}
          />
        </div>
      </TooltipProvider>,
    );

    await userEvent.click(page.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onInspect).toHaveBeenCalledTimes(2);
  });

  it("opens the Ship Queue details and logs modal when clicking a Ship Queue card in ThreadDevtoolsPanel", async () => {
    const sidebarJob: ShipQueueJob = {
      id: "3002",
      repo: "acme-fixture/sample-repo",
      branch: "fix/sidebar-modal",
      worktree: "/repo/wt/fix-sidebar-modal",
      title: "fix: open details modal from thread sidebar",
      state: "running",
      submitted_at: "2026-01-02T12:00:00.000Z",
      rebased_onto: "92ff0541b17cbfde606650a8207a1d067f4917aa",
      pushed_sha: "b58f67ee6a40f6c18deeb05f651e990b20cea4ab",
      ci_lease: { host: "ci-host-builder-01" },
      steps: [
        { name: "ship_body_check", host: "local", exit: 0, ms: 420 },
        { name: "ship_ci", host: "ci-host-builder-01", exit: 0, ms: 38_897 },
      ],
    };
    activeMockSummaries = [
      {
        id: "ship:3002",
        revision: 3,
        source: "ship-queue",
        kind: "ship",
        title: sidebarJob.title ?? "",
        phaseLabel: "Shipping",
        state: "running",
        binding: { host: "queue-host" },
        timing: { startedAt: sidebarJob.submitted_at ?? "" },
        cancellable: true,
        shipJob: sidebarJob,
      },
    ];
    jobDetailSpy.mockClear();

    try {
      await using _screen = await render(
        <TooltipProvider delay={0}>
          <div style={{ width: 240 }}>
            <ThreadDevtoolsPanel
              environmentId={"env-local" as EnvironmentId}
              threadId={"thread-sidebar-1" as ThreadId}
              gitCwd="/repo/wt/fix-sidebar-modal"
              worktreePath="/repo/wt/fix-sidebar-modal"
            />
          </div>
        </TooltipProvider>,
      );

      const card = page.getByTestId("ship-queue-mini-card");
      await expect.element(card).toBeVisible();
      expect(jobDetailSpy).not.toHaveBeenCalled();

      await userEvent.click(card);

      const modal = page.getByTestId("ship-queue-log-modal");
      await expect.element(modal).toBeVisible();
      expect(jobDetailSpy).toHaveBeenCalledWith("env-local", "ship:3002", 3);

      const details = modal.getByTestId("ship-job-details");
      await expect.element(details).toBeVisible();
      await expect.element(modal.getByRole("table", { name: "Step timings" })).toBeVisible();
      await expect.element(modal.getByText("ship_ci", { exact: true })).toBeVisible();
      await expect.element(modal.getByText("92ff054", { exact: true })).toBeVisible();
      await expect.element(modal.getByRole("log", { name: "Job log" })).toBeVisible();
    } finally {
      activeMockSummaries = [];
    }
  });
});
