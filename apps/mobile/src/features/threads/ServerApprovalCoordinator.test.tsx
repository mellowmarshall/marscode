import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => Atom.make(null) },
  readEnvironmentScope: () => false,
  sessionHasScope: () => false,
}));

vi.mock("react-native", () => ({
  View: () => null,
}));

vi.mock("react-native-reanimated", () => ({
  default: { ScrollView: () => null },
}));

vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("./PendingApprovalCard", () => ({ PendingApprovalCard: () => null }));

import type { ThreadFeedEntry } from "../../lib/threadActivity";
import { omitActivePendingApprovalRows } from "./approvalFeedFilter";
import { requiredScopesForApproval } from "./approvalPermissions";
import { resolveSelectedApprovalIndex } from "./PendingApprovalQueue";
import {
  buildServerApprovalThreadHref,
  createGlobalServerApprovalsAtom,
  hasUnseenServerApproval,
  parseThreadRouteFromPathname,
  selectOffscreenServerApprovals,
} from "./serverApprovalQueue";

const ENV_ID = EnvironmentId.make("env-1");
const SYSTEM_THREAD_ID = ThreadId.make("thread:system-approvals");
const WORK_THREAD_ID = ThreadId.make("thread-work-1");

function makeApproval(
  requestId: string,
  createdAt = "2026-12-11T00:00:00.000Z",
): ThreadPendingApproval {
  return {
    requestId: RuntimeRequestId.make(requestId),
    requestKind: "command",
    createdAt,
    appName: "Host guard",
    detail: "Protected diff",
    responseCapability: "live",
  };
}

function makeShell(
  id: ThreadId,
  title: string,
  hasPendingApprovals: boolean,
): EnvironmentThreadShell {
  return {
    id,
    environmentId: ENV_ID,
    title,
    hasPendingApprovals,
  } as unknown as EnvironmentThreadShell;
}

describe("approvalPermissions", () => {
  it("requires orchestration:operate, terminal:operate, and access:write for server approvals only", () => {
    expect(
      requiredScopesForApproval(RuntimeRequestId.make("server-approval:host-guard:1")),
    ).toEqual([AuthOrchestrationOperateScope, AuthTerminalOperateScope, AuthAccessWriteScope]);
    expect(requiredScopesForApproval(RuntimeRequestId.make("provider-req-1"))).toEqual([
      AuthOrchestrationOperateScope,
    ]);
  });
});

describe("approvalFeedFilter", () => {
  it("omits waiting approval_request items matched by active pending approvals while preserving resolved items", () => {
    const waitingServer = {
      id: "act-1",
      projectedItem: {
        item: {
          type: "approval_request",
          status: "waiting",
          requestId: RuntimeRequestId.make("server-approval:1"),
        },
      },
    };
    const resolvedServer = {
      id: "act-2",
      projectedItem: {
        item: {
          type: "approval_request",
          status: "completed",
          requestId: RuntimeRequestId.make("server-approval:1"),
        },
      },
    };
    const commandActivity = {
      id: "act-3",
      projectedItem: {
        item: {
          type: "command_execution",
          status: "completed",
        },
      },
    };
    const feed = [
      {
        type: "activity-group",
        id: "group-only-waiting",
        createdAt: "2026-12-11T00:00:00.000Z",
        runId: null,
        activities: [waitingServer],
      },
      {
        type: "activity-group",
        id: "group-mixed",
        createdAt: "2026-12-11T00:01:00.000Z",
        runId: null,
        activities: [commandActivity, waitingServer, resolvedServer],
      },
    ] as unknown as ReadonlyArray<ThreadFeedEntry>;

    const filtered = omitActivePendingApprovalRows(feed, [
      { requestId: RuntimeRequestId.make("server-approval:1") },
    ]);
    expect(filtered).toHaveLength(1);
    const remainingGroup = filtered[0] as Extract<ThreadFeedEntry, { type: "activity-group" }>;
    expect(remainingGroup.id).toBe("group-mixed");
    expect(remainingGroup.activities).toHaveLength(2);
    expect(remainingGroup.activities.map((a) => a.id)).toEqual(["act-3", "act-2"]);

    expect(omitActivePendingApprovalRows(feed, [])).toBe(feed);
  });
});

describe("PendingApprovalQueue selection", () => {
  it("keeps selected approval while present and falls back to index 0 when resolved", () => {
    const a = makeApproval("server-approval:1");
    const b = makeApproval("server-approval:2");
    expect(resolveSelectedApprovalIndex([a, b], null)).toBe(0);
    expect(resolveSelectedApprovalIndex([a, b], b.requestId)).toBe(1);
    expect(resolveSelectedApprovalIndex([b], a.requestId)).toBe(0);
    expect(resolveSelectedApprovalIndex([], a.requestId)).toBe(-1);
  });
});

describe("serverApprovalQueue", () => {
  it("collects only server approvals across threads including System Approvals and hides the currently visible thread", () => {
    const registry = AtomRegistry.make();
    const shellsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([
      makeShell(SYSTEM_THREAD_ID, "System Approvals", true),
      makeShell(WORK_THREAD_ID, "Feature branch", true),
    ]);
    const requestsByThread = new Map<string, PendingThreadRequests>([
      [
        `${ENV_ID}:${SYSTEM_THREAD_ID}`,
        {
          approvals: [makeApproval("server-approval:dep:1", "2026-12-11T00:01:00.000Z")],
          userInputs: [],
        },
      ],
      [
        `${ENV_ID}:${WORK_THREAD_ID}`,
        {
          approvals: [
            makeApproval("provider-req-9", "2026-12-11T00:00:00.000Z"),
            makeApproval("server-approval:diff:2", "2026-12-11T00:02:00.000Z"),
          ],
          userInputs: [],
        },
      ],
    ]);

    const atom = createGlobalServerApprovalsAtom({
      threadShellsAtom: shellsAtom,
      pendingRequestsAtom: (ref: ScopedThreadRef) =>
        Atom.make(requestsByThread.get(`${ref.environmentId}:${ref.threadId}`) ?? null),
    });

    const all = registry.get(atom);
    expect(all.map((entry) => [entry.threadTitle, entry.approval.requestId])).toEqual([
      ["System Approvals", "server-approval:dep:1"],
      ["Feature branch", "server-approval:diff:2"],
    ]);

    expect(
      selectOffscreenServerApprovals(all, { environmentId: ENV_ID, threadId: WORK_THREAD_ID }).map(
        (entry) => entry.approval.requestId,
      ),
    ).toEqual(["server-approval:dep:1"]);

    expect(selectOffscreenServerApprovals(all, null)).toHaveLength(2);
    expect(
      hasUnseenServerApproval(all, new Set([RuntimeRequestId.make("server-approval:dep:1")])),
    ).toBe(true);
    expect(
      hasUnseenServerApproval(
        all,
        new Set([
          RuntimeRequestId.make("server-approval:dep:1"),
          RuntimeRequestId.make("server-approval:diff:2"),
        ]),
      ),
    ).toBe(false);

    const href = buildServerApprovalThreadHref({
      environmentId: ENV_ID,
      threadId: SYSTEM_THREAD_ID,
    });
    expect(href).toBe("/threads/env-1/thread%3Asystem-approvals");
    expect(parseThreadRouteFromPathname(href)).toEqual({
      environmentId: ENV_ID,
      threadId: SYSTEM_THREAD_ID,
    });
    expect(parseThreadRouteFromPathname("/")).toBeNull();
    registry.dispose();
  });
});
