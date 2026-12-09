import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  deriveThreadDevtoolsApprovals,
  type PendingGuardRequestWire,
} from "@t3tools/client-runtime/state/devtools-approvals";

const preparedConnectionAtom = Atom.make(
  Option.some({
    environmentId: EnvironmentId.make("env-mobile"),
    httpBaseUrl: "http://127.0.0.1:43123",
    httpAuthorization: { _tag: "Bearer" as const, token: "test-bearer-token" },
    target: { _tag: "DirectConnectionTarget" as const },
  }),
);

vi.mock("./session", () => ({
  environmentSession: {
    preparedConnectionValueAtom: () => preparedConnectionAtom,
  },
}));

vi.mock("../connection/runtime", () => ({
  connectionAtomRuntime: {},
}));

import {
  _resetMobileDevtoolsApprovalsForTests,
  refreshMobileDevtoolsApprovals,
  respondToMobileDevtoolsApproval,
} from "./devtools-approvals";

const envId = EnvironmentId.make("env-mobile");
const nowMs = Date.parse("2026-12-08T10:05:00.000Z");

function makeGuard(overrides: Partial<PendingGuardRequestWire> = {}): PendingGuardRequestWire {
  return {
    requestId: "req-m-1",
    guard: "task",
    command: ["marscode-guard", "task-grant"],
    argvSha256: "a".repeat(64),
    cwd: "/workspace/demo",
    refusal: "Task grant approval required.",
    proposedReason: "Deploy staging apps",
    threadId: "thread-mobile-1",
    session: "sess-1",
    pid: 100,
    createdAt: "2026-12-08T10:00:00.000Z",
    expiresAt: "2026-12-08T10:30:00.000Z",
    ...overrides,
  };
}

describe("mobile devtools approvals parity", () => {
  beforeEach(() => {
    _resetMobileDevtoolsApprovalsForTests();
    vi.restoreAllMocks();
  });

  it("derives and resolves task grants, OSV waivers, system auto_deps, and dep holds over authenticated fetch", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const taskReq = makeGuard({
      requestId: "req-task",
      task: {
        repo: "acme/demo",
        capabilities: ["fly-deploy", "cloud-cli"],
        targets: ["demo-api"],
        summary: "Deploy demo services",
        ttlMs: 30 * 60 * 1000,
      },
    });
    const sysOsvReq = makeGuard({
      requestId: "req-osv",
      guard: "ship-queue",
      threadId: "ship-queue-system",
      session: "ship-queue-system",
      osvAdvisories: ["GHSA-1111-2222-3333"],
      proposedReason: "Waive advisory for auto_deps job",
    });

    const entries = deriveThreadDevtoolsApprovals({
      threadId: "thread-mobile-1",
      pendingGuards: [taskReq, sysOsvReq],
      shipJobs: [],
      depsRepos: [],
      includeSystemGuards: true,
      nowMs,
    });
    expect(entries).toHaveLength(2);

    const taskRes = await respondToMobileDevtoolsApproval(envId, entries[0]!, "accept");
    expect(taskRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:43123/api/devtools/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          kind: "guard",
          requestId: "req-task",
          decision: "approve",
          scope: "task",
          reason: "Deploy staging apps",
        }),
      }),
    );

    const osvRes = await respondToMobileDevtoolsApproval(envId, entries[1]!, "accept");
    expect(osvRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:43123/api/devtools/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          kind: "guard",
          requestId: "req-osv",
          decision: "approve",
          scope: "once",
          reason: "Waive advisory for auto_deps job",
        }),
      }),
    );
  });

  it("refreshes pending guards, dep holds, and open ship jobs in a single GET /approvals/pending request", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          listening: true,
          pending: [],
          deps: { queueRoot: "/tmp/q", repos: [] },
          shipJobs: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await refreshMobileDevtoolsApprovals(envId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:43123/api/devtools/approvals/pending",
      expect.objectContaining({ method: "GET" }),
    );
  });
});
