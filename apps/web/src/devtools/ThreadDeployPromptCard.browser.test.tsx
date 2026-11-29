import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import type { ShipQueueDeployRepoSummary } from "./devtoolsShipQueueTypes";

const mockState = vi.hoisted(() => ({
  repos: [] as ReadonlyArray<ShipQueueDeployRepoSummary>,
  posts: [] as Array<{ readonly subPath: string; readonly body: unknown }>,
  nextPostError: null as string | null,
}));

vi.mock("../plugins/usePlugin", () => ({ useIsPluginDisabled: () => false }));
vi.mock("../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("./jobs/jobsStore", () => ({
  useSharedJobs: () => ({ jobs: [], connected: true, loading: false, error: null }),
}));
vi.mock("./devtoolsStreams", () => ({
  ensureCapabilities: async () => ({
    unsupported: false,
    capabilities: { tools: { shipQueue: true } },
  }),
}));
vi.mock("./devtoolsClient", () => ({
  hasConnectedEnvironment: () => true,
  subscribeEnvironmentConnected: () => () => {},
  fetchDevtoolsJson: async (
    _envId: unknown,
    subPath: string,
    opts?: { method?: string; body?: unknown },
  ) => {
    if (subPath === "/ship-queue/deploys") {
      return { ok: true, status: 200, data: { queueRoot: "/tmp/q", repos: mockState.repos } };
    }
    mockState.posts.push({ subPath, body: opts?.body });
    if (mockState.nextPostError) {
      const err = mockState.nextPostError;
      mockState.nextPostError = null;
      return { ok: false, status: 400, data: { ok: false, error: err }, error: err };
    }
    return { ok: true, status: 200, data: { ok: true } };
  },
}));

import { __resetShipQueueDeploysStoreForTest } from "./devtoolsDeployStore";
import { ThreadDeployPromptCard } from "./ThreadDeployPromptCard";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

function setupRepos(repos: ReadonlyArray<ShipQueueDeployRepoSummary>): void {
  __resetShipQueueDeploysStoreForTest();
  mockState.repos = repos;
  mockState.posts = [];
  mockState.nextPostError = null;
}

it("renders distinct color-coded buttons and disables solo Prod when Test has not deployed yet", async () => {
  setupRepos([
    {
      repo: "acme/demo",
      primary: "/tmp/demo",
      testSha: null,
      testDeployedAt: null,
      prodSha: null,
      prodDeployedAt: null,
      defaultSha: null,
      defaultDeployedAt: null,
      prompt: {
        id: "prompt-1",
        sha: SHA,
        baseRef: "origin/main",
        pr: 42,
        prs: [41, 42],
        jobIds: ["1", "2"],
        threadId: THREAD_ID,
        threadIds: [THREAD_ID],
        title: "Ship changes",
        createdAt: "2026-11-29T18:00:00.000Z",
        updatedAt: "2026-11-29T18:01:00.000Z",
        targets: { default: false, test: true, prod: true, postMergeTest: false },
        postMergeSync: null,
        prodGuard: {
          allowed: false,
          reason:
            "Nothing has been deployed to Test yet. Deploy Test (or Both) before deploying Prod.",
        },
      },
      activeRun: null,
      lastRun: null,
    },
  ]);

  await using screen = await render(
    <ThreadDeployPromptCard environmentId={ENV_ID} threadId={THREAD_ID} repoSlug="acme/demo" />,
  );

  const testBtn = screen.getByTestId("deploy-action-test");
  const bothBtn = screen.getByTestId("deploy-action-both");
  const prodBtn = screen.getByTestId("deploy-action-prod");
  const skipBtn = screen.getByTestId("deploy-action-skip");

  await expect.element(testBtn).toBeEnabled();
  await expect.element(bothBtn).toBeEnabled();
  await expect.element(prodBtn).toBeDisabled();
  await expect.element(skipBtn).toBeEnabled();

  expect(testBtn.element().className).toContain("bg-info/");
  expect(bothBtn.element().className).toContain("bg-success/");
  expect(prodBtn.element().className).toContain("bg-warning-surface");
  expect(skipBtn.element().className).not.toContain("bg-info/");
  expect(skipBtn.element().className).not.toContain("bg-success/");
  expect(skipBtn.element().className).not.toContain("bg-warning-surface");

  await expect
    .element(screen.getByTestId("deploy-prod-blocked-reason"))
    .toHaveTextContent(
      "Nothing has been deployed to Test yet. Deploy Test (or Both) before deploying Prod.",
    );

  await testBtn.click();
  await vi.waitFor(() => {
    expect(mockState.posts).toContainEqual({
      subPath: "/ship-queue/deploys/trigger",
      body: { repo: "acme/demo", env: "test", sha: SHA, threadId: THREAD_ID },
    });
  });

  await skipBtn.click();
  await vi.waitFor(() => {
    expect(mockState.posts).toContainEqual({
      subPath: "/ship-queue/deploys/dismiss",
      body: { repo: "acme/demo", promptId: "prompt-1" },
    });
  });
});

it("enables solo Prod when Test is already synced at the target commit", async () => {
  setupRepos([
    {
      repo: "acme/demo",
      primary: "/tmp/demo",
      testSha: SHA,
      testDeployedAt: "2026-11-29T18:01:00.000Z",
      prodSha: "0000000111111111111111111111111111111111",
      prodDeployedAt: "2026-11-28T18:00:00.000Z",
      defaultSha: null,
      defaultDeployedAt: null,
      prompt: {
        id: "prompt-2",
        sha: SHA,
        baseRef: "origin/main",
        pr: 43,
        prs: [43],
        jobIds: ["3"],
        threadId: THREAD_ID,
        threadIds: [THREAD_ID],
        title: "Auto-synced test",
        createdAt: "2026-11-29T18:00:00.000Z",
        updatedAt: "2026-11-29T18:01:00.000Z",
        targets: { default: false, test: false, prod: true, postMergeTest: true },
        postMergeSync: { ran: true, exitCode: 0, sha: SHA },
        prodGuard: { allowed: true },
      },
      activeRun: null,
      lastRun: null,
    },
  ]);

  await using screen = await render(
    <ThreadDeployPromptCard environmentId={ENV_ID} threadId={THREAD_ID} repoSlug="acme/demo" />,
  );

  await expect.element(screen.getByText("Test synced")).toBeVisible();
  const prodBtn = screen.getByTestId("deploy-action-prod");
  await expect.element(prodBtn).toBeEnabled();
  await prodBtn.click();
  await vi.waitFor(() => {
    expect(mockState.posts).toContainEqual({
      subPath: "/ship-queue/deploys/trigger",
      body: { repo: "acme/demo", env: "prod", sha: SHA, threadId: THREAD_ID },
    });
  });
});

it("renders the running banner while a deploy is active", async () => {
  setupRepos([
    {
      repo: "acme/demo",
      primary: "/tmp/demo",
      testSha: SHA,
      testDeployedAt: "2026-11-29T18:01:00.000Z",
      prodSha: null,
      prodDeployedAt: null,
      defaultSha: null,
      defaultDeployedAt: null,
      prompt: null,
      activeRun: {
        runId: "dep-1",
        env: "prod",
        sha: SHA,
        status: "running",
        startedAt: "2026-11-29T18:02:00.000Z",
        logPath: "/tmp/dep-1.log",
        threadId: THREAD_ID,
      },
      lastRun: null,
    },
  ]);

  await using screen = await render(
    <ThreadDeployPromptCard environmentId={ENV_ID} threadId={THREAD_ID} repoSlug="acme/demo" />,
  );

  await expect
    .element(screen.getByTestId("deploy-running-banner"))
    .toHaveTextContent("Deploying prod (a1b2c3d)…");
});

it("offers Retry Test and Deploy Both after a failed post-merge sync and surfaces trigger errors", async () => {
  setupRepos([
    {
      repo: "acme/demo",
      primary: "/tmp/demo",
      testSha: null,
      testDeployedAt: null,
      prodSha: null,
      prodDeployedAt: null,
      defaultSha: null,
      defaultDeployedAt: null,
      prompt: {
        id: "prompt-retry",
        sha: SHA,
        baseRef: "origin/main",
        pr: 44,
        prs: [44],
        jobIds: ["4"],
        threadId: THREAD_ID,
        threadIds: [THREAD_ID],
        title: "Failed sync recovery",
        createdAt: "2026-11-29T18:00:00.000Z",
        updatedAt: "2026-11-29T18:01:00.000Z",
        targets: { default: false, test: false, prod: true, postMergeTest: true },
        postMergeSync: { ran: true, exitCode: 1, sha: SHA },
        prodGuard: {
          allowed: false,
          reason:
            "Nothing has been deployed to Test yet. Deploy Test (or Both) before deploying Prod.",
        },
      },
      activeRun: null,
      lastRun: null,
    },
  ]);

  await using screen = await render(
    <ThreadDeployPromptCard environmentId={ENV_ID} threadId={THREAD_ID} repoSlug="acme/demo" />,
  );

  await expect.element(screen.getByText("Test sync failed")).toBeVisible();
  const retryBtn = screen.getByTestId("deploy-action-test");
  const bothBtn = screen.getByTestId("deploy-action-both");
  const prodBtn = screen.getByTestId("deploy-action-prod");
  await expect.element(retryBtn).toHaveTextContent("Retry Test");
  await expect.element(bothBtn).toBeEnabled();
  await expect.element(prodBtn).toBeDisabled();

  mockState.nextPostError = "deploy lock busy";
  await bothBtn.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("deploy lock busy");
  expect(mockState.posts).toContainEqual({
    subPath: "/ship-queue/deploys/trigger",
    body: { repo: "acme/demo", env: "both", sha: SHA, threadId: THREAD_ID },
  });
});
