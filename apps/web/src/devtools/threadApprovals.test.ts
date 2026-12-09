import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import type { ShipQueueDepRepoSummary, ShipQueueJob } from "./devtoolsShipQueueTypes";
import * as devtoolsClient from "./devtoolsClient";
import {
  _resetDepsStoreForTests,
  depScanKey,
  markRepoDepsDeciding,
  markRepoDepsScanning,
} from "./devtoolsDepsStore";
import * as devtoolsStore from "./devtoolsStore";
import { applyGuardBrokerEvent, clearPendingGuardsForEnv } from "./devtoolsStore";
import { shipJobMatchesDepRepo } from "@t3tools/client-runtime/state/devtools-dep-holds";
import {
  deriveThreadDevtoolsApprovals,
  formatSafeCommandArgv,
  isDevtoolsApprovalRequestId,
  respondToDevtoolsApproval,
  sanitizeApprovalDisplayText,
} from "./threadApprovals";
import {
  formatGrantBriefSummary,
  formatGrantRemaining,
  isGrantActiveAt,
} from "./ThreadGrantKeyBadge";
import {
  collectDescendantSubagentIds,
  collectPendingDevtoolsApprovalThreadKeys,
} from "./useThreadDevtoolsApprovals";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";

const envId = EnvironmentId.make("env-local");
const nowMs = Date.parse("2026-11-22T18:00:00Z");
const freshScannedAt = Math.floor(nowMs / 1000) - 300;
const staleScannedAt = Math.floor(nowMs / 1000) - 90_000;

function makeGuard(overrides: Partial<PendingGuardRequest> = {}): PendingGuardRequest {
  return {
    requestId: "req-1",
    guard: "ship-queue",
    command: ["git", "push", "--force"],
    argvSha256: "a".repeat(64),
    cwd: "/data/Dev/example-repo/wt-1",
    session: "sess-1",
    pid: 1234,
    threadId: "thread-A",
    proposedReason: "Rebase approved by owner",
    refusal: "force push blocked",
    createdAt: "2026-11-22T17:59:00Z",
    expiresAt: "2026-11-22T18:10:00Z",
    ...overrides,
  };
}

function makeHold(overrides: Partial<ShipQueueDepRepoSummary> = {}): ShipQueueDepRepoSummary {
  return {
    repo: "example-repo",
    reportId: "example-repo:abc123",
    status: "pending",
    scannedAt: freshScannedAt,
    active: true,
    holding: true,
    pendingCount: 2,
    waitingCount: 0,
    heldCount: 0,
    failedCount: 0,
    attemptId: null,
    attemptStatus: null,
    decisionKind: null,
    decisionUntil: null,
    error: null,
    updates: [
      {
        depName: "vitest",
        packageFile: "package.json",
        currentValue: "4.0.0",
        newValue: "5.0.5",
        releaseTimestamp: null,
      },
    ],
    ...overrides,
  };
}

describe("threadApprovals unified approval subroutine", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearPendingGuardsForEnv(envId);
    _resetDepsStoreForTests();
  });

  it("matches owner/repo ship-queue jobs against owner_repo dep keys", () => {
    expect(shipJobMatchesDepRepo({ repo: "acme-org/app-one" }, "acme-org_app-one")).toBe(true);
    expect(shipJobMatchesDepRepo({ repo: "beta-org/service-two" }, "beta-org_service-two")).toBe(
      true,
    );
    expect(shipJobMatchesDepRepo({ repo: "acme-org/app-one" }, "app-one")).toBe(true);
    expect(shipJobMatchesDepRepo({ repo: "acme-org/my_app" }, "app")).toBe(false);
    expect(shipJobMatchesDepRepo({ repo: "acme-org/other-app" }, "acme-org_app-one")).toBe(false);
  });

  it("attributes host-guard requests strictly to their originating thread and ignores orphan CLI runs", () => {
    const orphanGuard = makeGuard({ requestId: "req-orphan", threadId: "" });
    const otherThreadGuard = makeGuard({ requestId: "req-other", threadId: "thread-B" });
    const expiredGuard = makeGuard({
      requestId: "req-expired",
      threadId: "thread-A",
      expiresAt: "2026-11-22T17:55:00Z",
    });
    const ownedGuard = makeGuard({ requestId: "req-owned", threadId: "thread-A" });

    const derived = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [orphanGuard, otherThreadGuard, expiredGuard, ownedGuard],
      shipJobs: [],
      depsRepos: [],
      nowMs,
    });

    expect(derived).toHaveLength(1);
    const entry = derived[0]!;
    expect(entry.kind).toBe("guard");
    expect(isDevtoolsApprovalRequestId(entry.requestId)).toBe(true);
    expect(entry.approval.requestKind).toBe("command");
    expect(entry.approval.options?.map((o) => o.decision)).toEqual(["decline", "accept"]);
    expect(entry.approval.options?.map((o) => o.label)).toEqual(["Deny", "Approve once"]);
    expect(entry.approval.detail).toBe("git push --force");
    expect(entry.approval.expiresAt).toBe("2026-11-22T18:10:00Z");
  });

  it("shows every command of a batch plan and one approve action for the whole list", () => {
    const plan = [
      {
        guard: "gh",
        command: ["gh", "repo", "rename", "next", "-R", "example-org/example-repo"],
        argvSha256: "a".repeat(64),
      },
      {
        guard: "gh",
        command: ["gh", "repo", "edit", "example-org/next", "--description", "new words"],
        argvSha256: "b".repeat(64),
      },
    ];
    const [entry] = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [
        makeGuard({
          requestId: "req-plan",
          threadId: "thread-A",
          guard: "plan",
          command: plan[0]!.command,
          plan,
        }),
      ],
      shipJobs: [],
      depsRepos: [],
      nowMs,
    });
    expect(entry?.approval.options?.map((o) => o.label)).toEqual(["Deny", "Approve all listed"]);
    expect(entry?.approval.detail).toContain("gh repo rename next -R example-org/example-repo");
    expect(entry?.approval.detail).toContain(
      "gh repo edit example-org/next --description 'new words'",
    );
    expect(entry?.approval.detail).toContain("each usable once for 30 minutes");
  });

  it("enforces strict thread_id attribution (no branch/worktree heuristic leak for outside CLI runs, M5) and exact server active attempt states (H2)", () => {
    const liveShipOnA: ShipQueueJob = {
      id: "10984",
      repo: "example-org/example-repo",
      branch: "feat/x",
      worktree: "/data/Dev/example-repo/wt-1",
      thread_id: "thread-A",
      state: "parked",
    };
    // Outside-T3 CLI ship job sharing branch/worktree with thread-A MUST NOT leak into thread-A (M5)!
    const outsideCliShip: ShipQueueJob = {
      id: "10999",
      repo: "example-org/example-repo",
      branch: "feat/x",
      worktree: "/data/Dev/example-repo/wt-1",
      state: "parked",
    };
    const doneShipOnA: ShipQueueJob = { ...liveShipOnA, id: "10980", state: "done" };

    // Outside CLI ship job alone -> zero approvals
    expect(
      deriveThreadDevtoolsApprovals({
        threadId: "thread-A",
        pendingGuards: [],
        shipJobs: [outsideCliShip],
        depsRepos: [makeHold()],
        nowMs,
      }),
    ).toHaveLength(0);

    // Done ship job -> zero approvals
    expect(
      deriveThreadDevtoolsApprovals({
        threadId: "thread-A",
        pendingGuards: [],
        shipJobs: [doneShipOnA],
        depsRepos: [makeHold()],
        nowMs,
      }),
    ).toHaveLength(0);

    // ALL 5 server active attempt states (`preparing`, `ready`, `failed`, `merging`, `cancelling`) are non-actionable (H2)
    for (const attemptStatus of [
      "preparing",
      "ready",
      "failed",
      "merging",
      "cancelling",
    ] as const) {
      expect(
        deriveThreadDevtoolsApprovals({
          threadId: "thread-A",
          pendingGuards: [],
          shipJobs: [liveShipOnA],
          depsRepos: [makeHold({ attemptStatus })],
          nowMs,
        }),
      ).toHaveLength(0);
    }

    // Fresh pending hold -> Defer (24h) + Approve + Rescan
    const pending = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [],
      shipJobs: [liveShipOnA],
      depsRepos: [makeHold()],
      nowMs,
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]!.kind).toBe("dep");
    if (pending[0]!.kind === "dep") {
      expect(pending[0]!.canApprove).toBe(true);
      expect(pending[0]!.canReject).toBe(true);
      expect(pending[0]!.approval.options?.map((o) => o.label)).toEqual([
        "Defer (24h)",
        "Approve",
        "Rescan",
      ]);
    }

    // Fresh unknown / scan-error hold -> Defer (24h) + Rescan (NEVER Approve!)
    const scanErr = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [],
      shipJobs: [liveShipOnA],
      depsRepos: [
        makeHold({
          status: "unknown",
          updates: [],
          error: "git ls-remote origin HEAD exited 128",
        }),
      ],
      nowMs,
    });
    expect(scanErr).toHaveLength(1);
    if (scanErr[0]!.kind === "dep") {
      expect(scanErr[0]!.canApprove).toBe(false);
      expect(scanErr[0]!.canReject).toBe(true);
      expect(scanErr[0]!.approval.options?.map((o) => o.label)).toEqual(["Defer (24h)", "Rescan"]);
    }

    // Stale (>24h) hold -> Rescan only
    const stale = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [],
      shipJobs: [liveShipOnA],
      depsRepos: [makeHold({ scannedAt: staleScannedAt })],
      nowMs,
    });
    expect(stale).toHaveLength(1);
    if (stale[0]!.kind === "dep") {
      expect(stale[0]!.canApprove).toBe(false);
      expect(stale[0]!.canReject).toBe(false);
      expect(stale[0]!.approval.options?.map((o) => o.label)).toEqual(["Rescan"]);
    }

    // Deciding hold stays locked (`busy: true`, L1) until payload key changes
    const hold = makeHold();
    const deciding = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [],
      shipJobs: [liveShipOnA],
      depsRepos: [hold],
      decidingRepos: { [hold.repo]: depScanKey(hold) },
      nowMs,
    });
    expect(deciding[0]!.busy).toBe(true);
  });

  it("strips bidi/control/tag spoofing characters, preserves full argv without truncation (M4), and rolls up descendant subagents (M6)", () => {
    const poisoned = makeHold({
      repo: "dev\u202etools",
      reportId: "example-repo:abc\u200b123",
      updates: [
        {
          depName: "pkg\u202efake",
          packageFile: "package.json",
          currentValue: "1.0\u200f",
          newValue: "2.0\u061c",
          releaseTimestamp: null,
        },
      ],
    });
    const longPaddedCmd = ["bash", "-lc", `${"echo ok; ".repeat(80)}rm -rf /important`];
    const derived = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [makeGuard({ guard: "guard\u202ename", command: longPaddedCmd })],
      shipJobs: [{ id: "1", repo: poisoned.repo, thread_id: "thread-A", state: "running" }],
      depsRepos: [poisoned],
      nowMs,
    });
    expect(derived).toHaveLength(2);
    expect(derived[0]!.approval.appName).not.toMatch(/[\u202e\u200f\u061c\u200b]/);
    expect(derived[0]!.approval.detail).toContain("rm -rf /important");
    expect(derived[0]!.approval.detail!.length).toBeGreaterThan(600);
    expect(derived[1]!.approval.reason).not.toMatch(/[\u202e\u200f\u061c\u200b]/);
    expect(formatSafeCommandArgv(["a", `${"b".repeat(600)}TAIL`])).toContain("TAIL");
    expect(
      sanitizeApprovalDisplayText("bad\u00ad\u180e\u2060\u202e\u0085\ufeff\u{e0041}text"),
    ).toBe("bad text");

    // M6: recursive descendant subagent collection
    const rootId = ThreadId.make("t-root");
    const childId = ThreadId.make("t-child");
    const grandChildId = ThreadId.make("t-grandchild");
    const siblingForkId = ThreadId.make("t-fork");
    const ids = collectDescendantSubagentIds(
      [
        {
          id: childId,
          environmentId: envId,
          deletedAt: null,
          archivedAt: null,
          lineage: { parentThreadId: rootId, relationshipToParent: "subagent" },
        },
        {
          id: grandChildId,
          environmentId: envId,
          deletedAt: null,
          archivedAt: null,
          lineage: { parentThreadId: childId, relationshipToParent: "subagent" },
        },
        {
          id: siblingForkId,
          environmentId: envId,
          deletedAt: null,
          archivedAt: null,
          lineage: { parentThreadId: rootId, relationshipToParent: "fork" },
        },
      ],
      envId,
      rootId,
    );
    expect([...ids]).toEqual([childId, grandChildId]);
  });

  it("routes guard approvals, guard 404 expiry (L5), dep decide/rescan, and deciding lock (L1)", async () => {
    const fetchSpy = vi.spyOn(devtoolsClient, "fetchDevtoolsJson").mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: true },
    });
    const removeSpy = vi.spyOn(devtoolsStore, "removePendingGuard");

    const guard = makeGuard({ requestId: "req-42", threadId: "thread-A" });
    applyGuardBrokerEvent(envId, "Local", { type: "snapshot", pending: [guard] });
    const [guardEntry] = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [guard],
      shipJobs: [],
      depsRepos: [],
      nowMs,
    });
    const guardRes = await respondToDevtoolsApproval(envId, guardEntry!, "accept");
    expect(guardRes.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      envId,
      "/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: expect.objectContaining({ kind: "guard", requestId: "req-42" }),
      }),
    );
    expect(removeSpy).toHaveBeenCalledWith(envId, "req-42");

    // L5: 404 removes guard AND informs the user it expired
    removeSpy.mockClear();
    applyGuardBrokerEvent(envId, "Local", { type: "snapshot", pending: [guard] });
    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 404,
      data: { ok: false, error: "not found" },
      error: "not found",
    });
    const expiredRes = await respondToDevtoolsApproval(envId, guardEntry!, "accept");
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) {
      expect(expiredRes.error.toLowerCase()).toContain("expired");
    }
    expect(removeSpy).toHaveBeenCalledWith(envId, "req-42");

    // Dep reject on unknown hold posts kind="dep", action="reject" and sets deciding lock
    const hold = makeHold({ status: "unknown", updates: [] });
    const [scanErrEntry] = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [],
      shipJobs: [{ id: "10984", repo: "example-repo", thread_id: "thread-A", state: "running" }],
      depsRepos: [hold],
      nowMs,
    });
    const rejectRes = await respondToDevtoolsApproval(envId, scanErrEntry!, "decline");
    expect(rejectRes.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      envId,
      "/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: {
          kind: "dep",
          action: "reject",
          repo: "example-repo",
          reportId: "example-repo:abc123",
        },
      }),
    );

    // Dep rescan on non-approvable hold routes "accept" -> /approvals/respond kind="dep" action="scan"
    const scanRes = await respondToDevtoolsApproval(envId, scanErrEntry!, "accept");
    expect(scanRes.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      envId,
      "/approvals/respond",
      expect.objectContaining({
        method: "POST",
        body: { kind: "dep", action: "scan", repo: "example-repo" },
      }),
    );

    // Scan key distinguishes error & scannedAt changes (L4)
    expect(depScanKey(makeHold({ scannedAt: null, error: "err A" }))).not.toBe(
      depScanKey(makeHold({ scannedAt: null, error: "err B" })),
    );
    markRepoDepsScanning(envId, "example-repo", depScanKey(hold));
    markRepoDepsDeciding(envId, "example-repo", depScanKey(hold));
  });

  it("renders bundled protected-diff approvals with Approve for this PR and sends scope=bundle, while whole-commit gates stay Approve once", async () => {
    const fetchSpy = vi
      .spyOn(devtoolsClient, "fetchDevtoolsJson")
      .mockResolvedValue({ ok: true, status: 200, data: { ok: true } });

    const bundled = makeGuard({
      requestId: "req-bundle-1",
      bundleEligible: true,
      wholeCommitGates: [],
      bundle: {
        repo: "example-org/example-repo",
        branch: "issue-1352",
        prOrIssue: "#1352",
        gates: [{ gateId: "allowlist", reason: "exceptions.json modified" }],
        protectedPaths: ["host-guards/exceptions.json"],
        protectedDiffSha256: "b".repeat(64),
        bodySha256: "",
        commitSha: "c".repeat(40),
        diffPreview: '+  "marscode": {}',
        summary: "allowlist (host-guards/exceptions.json)",
      },
    });
    const wholeCommit = makeGuard({
      requestId: "req-wc-1",
      bundleEligible: false,
      wholeCommitGates: ["no-review"],
      bundle: {
        repo: "example-org/example-repo",
        branch: "issue-1352",
        prOrIssue: "#1352",
        gates: [{ gateId: "no-review", reason: "missing review" }],
        protectedPaths: [],
        protectedDiffSha256: "",
        bodySha256: "",
        commitSha: "c".repeat(40),
        summary: "no-review",
      },
    });

    const entries = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [bundled, wholeCommit],
      shipJobs: [],
      depsRepos: [],
      nowMs,
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]?.approval.detail).toContain("Gates: allowlist");
    expect(entries[0]?.approval.detail).toContain("Protected files: host-guards/exceptions.json");
    expect(entries[0]?.approval.options?.find((o) => o.decision === "accept")?.label).toBe(
      "Approve for this PR",
    );
    expect(entries[1]?.approval.detail).toContain("Whole-commit gate (no-review)");
    expect(entries[1]?.approval.options?.find((o) => o.decision === "accept")?.label).toBe(
      "Approve once",
    );

    await respondToDevtoolsApproval(envId, entries[0]!, "accept");
    expect(fetchSpy).toHaveBeenCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-bundle-1",
        decision: "approve",
        scope: "bundle",
        reason: "Rebase approved by owner",
      },
    });

    await respondToDevtoolsApproval(envId, entries[1]!, "accept");
    expect(fetchSpy).toHaveBeenCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-wc-1",
        decision: "approve",
        scope: "once",
        reason: "Rebase approved by owner",
      },
    });

    expect(
      formatGrantRemaining(
        {
          kind: "secret_access",
          grantId: "secret-ref:aaa",
          threadId: "thread-A",
          projectId: "proj-1",
          delivery: "file",
          summary: "Sudo password",
          createdAt: "2026-11-22T17:00:00Z",
          expiresAt: "2026-11-23T17:00:00Z",
        },
        nowMs,
      ),
    ).toBe("23h 0m left");
    const baseBundleGrant = {
      kind: "guard_bundle" as const,
      grantId: "bundle-1",
      threadId: "thread-A",
      repo: "owner/repo",
      branch: "feat/x",
      prOrIssue: "#253",
      guard: "protected-paths",
      gateIds: ["ci-config"],
      protectedPaths: [".github/workflows/ci.yml"],
      protectedDiffSha256: "a".repeat(64),
      bodySha256: "b".repeat(64),
      summary: "Workflow edit",
      reason: "Approved",
      approvedVia: "modal",
      createdAt: "2026-11-22T17:00:00Z",
      expiresAt: "2026-11-23T17:00:00Z",
      useCount: 1,
      lastUsedAt: "2026-11-22T17:30:00Z",
    };
    expect(formatGrantRemaining(baseBundleGrant, nowMs)).toBe("23h 0m left");
    expect(
      formatGrantRemaining({ ...baseBundleGrant, expiresAt: "2026-11-22T18:45:00Z" }, nowMs),
    ).toBe("45m left");
    expect(
      formatGrantRemaining({ ...baseBundleGrant, expiresAt: "2026-11-22T18:00:00Z" }, nowMs),
    ).toBe("Expiring");
    expect(formatGrantRemaining({ ...baseBundleGrant, expiresAt: null }, nowMs)).toBe(
      "Until PR merge or protected diff changes",
    );
    expect(isGrantActiveAt(baseBundleGrant, nowMs)).toBe(true);
    expect(isGrantActiveAt({ ...baseBundleGrant, expiresAt: "2026-11-22T18:00:00Z" }, nowMs)).toBe(
      false,
    );
    expect(isGrantActiveAt({ ...baseBundleGrant, expiresAt: null }, nowMs)).toBe(true);
    expect(
      formatGrantBriefSummary({
        kind: "secret_access",
        grantId: "secret-ref:aaa",
        threadId: "thread-A",
        projectId: "proj-1",
        delivery: "file",
        summary: "Sudo password",
        createdAt: "2026-11-22T17:00:00Z",
        expiresAt: "2026-11-23T17:00:00Z",
      }),
    ).toBe("Sudo password");
  });

  it("maps interactive deploy approval requests to color-coded primary buttons and posts deployEnv", async () => {
    const fetchSpy = vi
      .spyOn(devtoolsClient, "fetchDevtoolsJson")
      .mockResolvedValue({ ok: true, status: 200, data: { ok: true } });

    const testProdBlocked = makeGuard({
      requestId: "req-deploy-1",
      guard: "ship-queue-deploy",
      command: ["ship-queue", "deploy", "acme/demo", "--sha", "a".repeat(40)],
      deploy: {
        repo: "acme/demo",
        sha: "a".repeat(40),
        baseRef: "origin/main",
        pr: 42,
        title: "Ship feature",
        targets: { default: false, test: true, prod: true, postMergeTest: false },
        commands: {
          test: "scripts/ship/ship-steps.sh deploy-test",
          prod: "scripts/ship/ship-steps.sh deploy-prod",
        },
        prodGuard: {
          allowed: false,
          reason: "Nothing has been deployed to Test yet.",
        },
      },
    });
    const autoTestSucceeded = makeGuard({
      requestId: "req-deploy-2",
      guard: "ship-queue-deploy",
      command: ["ship-queue", "deploy", "acme/auto", "--sha", "b".repeat(40)],
      deploy: {
        repo: "acme/auto",
        sha: "b".repeat(40),
        baseRef: "origin/main",
        targets: { default: false, test: false, prod: true, postMergeTest: true },
        testSha: "b".repeat(40),
        postMergeSync: { ran: true, exitCode: 0 },
        prodGuard: { allowed: true },
      },
    });
    const autoTestFailed = makeGuard({
      requestId: "req-deploy-3",
      guard: "ship-queue-deploy",
      command: ["ship-queue", "deploy", "acme/auto", "--sha", "c".repeat(40)],
      deploy: {
        repo: "acme/auto",
        sha: "c".repeat(40),
        baseRef: "origin/main",
        targets: { default: false, test: false, prod: true, postMergeTest: true },
        postMergeSync: { ran: true, exitCode: 1 },
        prodGuard: { allowed: false, reason: "Test failed for ccccccc." },
      },
    });
    const singleEnv = makeGuard({
      requestId: "req-deploy-4",
      guard: "ship-queue-deploy",
      command: ["ship-queue", "deploy", "acme/simple", "--sha", "d".repeat(40)],
      deploy: {
        repo: "acme/simple",
        sha: "d".repeat(40),
        baseRef: "origin/main",
        targets: { default: true, test: false, prod: false, postMergeTest: false },
        prodGuard: { allowed: true },
      },
    });
    const singleTestOnly = makeGuard({
      requestId: "req-deploy-5",
      guard: "ship-queue-deploy",
      command: ["ship-queue", "deploy", "acme/sandbox", "--sha", "e".repeat(40)],
      deploy: {
        repo: "acme/sandbox",
        sha: "e".repeat(40),
        baseRef: "origin/main",
        targets: { default: false, test: true, prod: false, postMergeTest: false },
        commands: { test: "scripts/drills/ship-steps.sh deploy" },
        prodGuard: { allowed: true },
      },
    });
    const testAutoDonePromptProd = makeGuard({
      requestId: "req-deploy-6",
      guard: "ship-queue-deploy",
      command: ["ship-queue", "deploy", "acme/demo", "--sha", "f".repeat(40)],
      deploy: {
        repo: "acme/demo",
        sha: "f".repeat(40),
        baseRef: "origin/main",
        targets: { default: false, test: true, prod: true, postMergeTest: false },
        testSha: "f".repeat(40),
        prodGuard: { allowed: true },
      },
    });

    const entries = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [
        testProdBlocked,
        autoTestSucceeded,
        autoTestFailed,
        singleEnv,
        singleTestOnly,
        testAutoDonePromptProd,
      ],
      shipJobs: [],
      depsRepos: [],
      nowMs,
    });
    expect(entries).toHaveLength(6);

    // 1. Test+Prod blocked: Skip (muted), Deploy Test (info), Deploy Both (success), Deploy Prod (warning, disabled)
    expect(
      entries[0]!.approval.options?.map((o) => ({
        decision: o.decision,
        label: o.label,
        tone: o.tone,
        disabled: o.disabled ?? false,
        inlinePrimary: o.inlinePrimary ?? false,
      })),
    ).toEqual([
      { decision: "decline", label: "Skip", tone: "muted", disabled: false, inlinePrimary: true },
      {
        decision: "acceptForSession",
        label: "Deploy Test",
        tone: "info",
        disabled: false,
        inlinePrimary: true,
      },
      {
        decision: "accept",
        label: "Deploy Both (Test -> Prod)",
        tone: "success",
        disabled: false,
        inlinePrimary: true,
      },
      {
        decision: "acceptAlways",
        label: "Deploy Prod",
        tone: "warning",
        disabled: true,
        inlinePrimary: true,
      },
    ]);
    expect(entries[0]!.approval.options?.[1]?.tooltip).toBe(
      "Run: scripts/ship/ship-steps.sh deploy-test",
    );
    expect(entries[0]!.approval.options?.[2]?.tooltip).toContain(
      "scripts/ship/ship-steps.sh deploy-test",
    );
    expect(entries[0]!.approval.options?.[2]?.tooltip).toContain(
      "scripts/ship/ship-steps.sh deploy-prod",
    );
    expect(entries[0]!.approval.options?.[3]?.warning).toBe(
      "Nothing has been deployed to Test yet.",
    );

    // 2. Auto-Test succeeded: Skip + enabled Deploy Prod
    expect(entries[1]!.approval.options?.map((o) => `${o.label}:${o.disabled ?? false}`)).toEqual([
      "Skip:false",
      "Deploy Prod:false",
    ]);

    // 3. Auto-Test failed: Skip + Retry Test + Deploy Both + disabled Deploy Prod
    expect(entries[2]!.approval.options?.map((o) => `${o.label}:${o.disabled ?? false}`)).toEqual([
      "Skip:false",
      "Retry Test:false",
      "Deploy Both (Test -> Prod):false",
      "Deploy Prod:true",
    ]);

    // 4. Single-env default: Skip + Deploy + Auto
    expect(entries[3]!.approval.options?.map((o) => o.label)).toEqual(["Skip", "Deploy", "Auto"]);

    // 5. Single-env test only: Skip + Deploy Test + Auto
    expect(entries[4]!.approval.options?.map((o) => o.label)).toEqual([
      "Skip",
      "Deploy Test",
      "Auto",
    ]);

    // 6. Test+Prod after auto-test matched sha: Skip + Deploy Prod only (no Auto on prod)
    expect(entries[5]!.approval.options?.map((o) => o.label)).toEqual(["Skip", "Deploy Prod"]);

    // Verify wire payloads sent to /approvals/respond
    await respondToDevtoolsApproval(envId, entries[0]!, "accept");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-1",
        decision: "approve",
        deployEnv: "both",
        reason: "Approved deploy (both) via T3 thread approval",
      },
    });
    await respondToDevtoolsApproval(envId, entries[0]!, "acceptForSession");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-1",
        decision: "approve",
        deployEnv: "test",
        reason: "Approved deploy (test) via T3 thread approval",
      },
    });
    await respondToDevtoolsApproval(envId, entries[1]!, "acceptAlways");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-2",
        decision: "approve",
        deployEnv: "prod",
        reason: "Approved deploy (prod) via T3 thread approval",
      },
    });
    await respondToDevtoolsApproval(envId, entries[3]!, "accept");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-4",
        decision: "approve",
        deployEnv: "default",
        reason: "Approved deploy (default) via T3 thread approval",
      },
    });
    await respondToDevtoolsApproval(envId, entries[3]!, "acceptAlways");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-4",
        decision: "approve",
        deployEnv: "default",
        setAuto: true,
        reason: "Approved deploy (default) and enabled Auto via T3 thread approval",
      },
    });
    await respondToDevtoolsApproval(envId, entries[4]!, "accept");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-5",
        decision: "approve",
        deployEnv: "test",
        reason: "Approved deploy (test) via T3 thread approval",
      },
    });
    await respondToDevtoolsApproval(envId, entries[4]!, "acceptAlways");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-5",
        decision: "approve",
        deployEnv: "test",
        setAuto: true,
        reason: "Approved deploy (test) and enabled Auto via T3 thread approval",
      },
    });
    await respondToDevtoolsApproval(envId, entries[5]!, "acceptAlways");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-6",
        decision: "approve",
        deployEnv: "prod",
        reason: "Approved deploy (prod) via T3 thread approval",
      },
    });
    await respondToDevtoolsApproval(envId, entries[3]!, "decline");
    expect(fetchSpy).toHaveBeenLastCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-deploy-4",
        decision: "deny",
        reason: "Skipped by owner in T3 Code",
      },
    });
  });

  it("scopes checkout dependency holds to the matching worktree, hides Approve, and forwards checkout on Rescan", async () => {
    const fetchSpy = vi.spyOn(devtoolsClient, "fetchDevtoolsJson").mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: true, data: { started: true } },
    });
    const checkoutHold = makeHold({
      repo: "example-repo",
      reportId: "example-repo:branch123",
      reportScope: "checkout",
      checkoutPath: "/worktrees/example-repo/branch-a",
      status: "pending",
      holding: true,
    });
    const jobA: ShipQueueJob = {
      id: "201",
      repo: "example-repo",
      worktree: "/worktrees/example-repo/branch-a",
      thread_id: "thread-A",
      state: "waiting",
      waiting_for: "dependencies",
      deps_expires_at: "2026-12-08T10:15:00.000Z",
    };
    const jobB: ShipQueueJob = {
      id: "202",
      repo: "example-repo",
      worktree: "/worktrees/example-repo/branch-b",
      thread_id: "thread-B",
      state: "running",
    };

    const entriesB = deriveThreadDevtoolsApprovals({
      threadId: "thread-B",
      pendingGuards: [],
      shipJobs: [jobA, jobB],
      depsRepos: [checkoutHold],
      nowMs,
    });
    expect(entriesB).toHaveLength(0);

    const entriesA = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [],
      shipJobs: [jobA, jobB],
      depsRepos: [checkoutHold],
      nowMs,
    });
    expect(entriesA).toHaveLength(1);
    const depEntry = entriesA[0]!;
    expect(depEntry.kind).toBe("dep");
    if (depEntry.kind === "dep") {
      expect(depEntry.canApprove).toBe(false);
      expect(depEntry.canReject).toBe(true);
    }
    expect(depEntry.approval.expiresAt).toBe("2026-12-08T10:15:00.000Z");
    expect(depEntry.approval.options?.map((o) => o.label)).toEqual([
      "Defer (24h) & ship",
      "Rescan",
    ]);
    expect(depEntry.approval.reason).toContain("vite");

    const scanRes = await respondToDevtoolsApproval(envId, depEntry, "cancel");
    expect(scanRes.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "dep",
        action: "scan",
        repo: "example-repo",
        checkout: "/worktrees/example-repo/branch-a",
      },
    });

    // Simultaneous checkout holds on two worktrees match each thread independently; fatal scan errors hide Reject.
    const checkoutHoldB = makeHold({
      repo: "example-repo",
      reportId: "example-repo:branch456",
      reportScope: "checkout",
      checkoutPath: "/worktrees/example-repo/branch-b",
      status: "unknown",
      error: "renovate offline",
      updates: [],
      holding: true,
    });
    const combinedSummary: ShipQueueDepRepoSummary = {
      ...checkoutHold,
      checkoutHolds: [checkoutHold, checkoutHoldB],
    };
    const bothA = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [],
      shipJobs: [jobA, jobB],
      depsRepos: [combinedSummary],
      nowMs,
    });
    const bothB = deriveThreadDevtoolsApprovals({
      threadId: "thread-B",
      pendingGuards: [],
      shipJobs: [jobA, jobB],
      depsRepos: [combinedSummary],
      nowMs,
    });
    expect(bothA).toHaveLength(1);
    expect(bothA[0]!.kind === "dep" ? bothA[0]!.hold.reportId : null).toBe(
      "example-repo:branch123",
    );
    expect(bothB).toHaveLength(1);
    expect(bothB[0]!.kind === "dep" ? bothB[0]!.hold.reportId : null).toBe(
      "example-repo:branch456",
    );
    expect(bothB[0]!.approval.options?.map((o) => o.label)).toEqual(["Rescan"]);
  });

  it("collects pending guard, subagent-parent, and dep-hold thread keys while skipping expired guards", () => {
    const parentId = ThreadId.make("t-parent");
    const childId = ThreadId.make("t-subagent");
    const depThreadId = ThreadId.make("t-dep");
    const expiredId = ThreadId.make("t-expired");

    const keys = collectPendingDevtoolsApprovalThreadKeys({
      threads: [
        {
          id: parentId,
          environmentId: envId,
          lineage: { parentThreadId: null, relationshipToParent: null },
        },
        {
          id: childId,
          environmentId: envId,
          lineage: { parentThreadId: parentId, relationshipToParent: "subagent" },
        },
      ],
      pendingByEnv: new Map([
        [
          envId,
          [
            {
              environmentId: envId,
              environmentLabel: "Local",
              request: makeGuard({ requestId: "r-child", threadId: childId }),
            },
            {
              environmentId: envId,
              environmentLabel: "Local",
              request: makeGuard({
                requestId: "r-expired",
                threadId: expiredId,
                expiresAt: new Date(nowMs - 10_000).toISOString(),
              }),
            },
          ],
        ],
      ]),
      depHoldThreadIdsByEnv: new Map([[envId, [depThreadId]]]),
      nowMs,
    });

    expect(keys.has(scopedThreadKey(scopeThreadRef(envId, childId)))).toBe(true);
    expect(keys.has(scopedThreadKey(scopeThreadRef(envId, parentId)))).toBe(true);
    expect(keys.has(scopedThreadKey(scopeThreadRef(envId, depThreadId)))).toBe(true);
    expect(keys.has(scopedThreadKey(scopeThreadRef(envId, expiredId)))).toBe(false);
  });

  it("renders scoped 30m task grants and OSV advisory waivers and resolves them with the right scope", async () => {
    const fetchSpy = vi
      .spyOn(devtoolsClient, "fetchDevtoolsJson")
      .mockResolvedValue({ ok: true, status: 200, data: { ok: true } });

    const taskReq = makeGuard({
      requestId: "req-task-1",
      guard: "task",
      command: ["marscode-guard", "task-grant"],
      task: {
        repo: "acme/demo",
        capabilities: ["fly-deploy", "cloud-cli"],
        targets: ["demo-api"],
        summary: "Deploy demo services",
        ttlMs: 30 * 60 * 1000,
      },
    });
    const osvReq = makeGuard({
      requestId: "req-osv-1",
      guard: "ship-queue",
      jobId: "job-77",
      osvAdvisories: ["GHSA-1111-2222-3333"],
      proposedReason: "Waive advisory for lockfile sync",
    });

    const entries = deriveThreadDevtoolsApprovals({
      threadId: "thread-A",
      pendingGuards: [taskReq, osvReq],
      shipJobs: [],
      depsRepos: [],
      nowMs,
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]!.approval.options?.map((o) => o.label)).toEqual([
      "Deny",
      "Approve task (30m)",
    ]);
    expect(entries[1]!.approval.options?.map((o) => o.label)).toEqual(["Deny", "Waive advisories"]);

    await respondToDevtoolsApproval(envId, entries[0]!, "accept");
    expect(fetchSpy).toHaveBeenCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-task-1",
        decision: "approve",
        scope: "task",
        reason: "Rebase approved by owner",
      },
    });

    await respondToDevtoolsApproval(envId, entries[1]!, "accept");
    expect(fetchSpy).toHaveBeenCalledWith(envId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "guard",
        requestId: "req-osv-1",
        decision: "approve",
        scope: "once",
        reason: "Waive advisory for lockfile sync",
      },
    });

    expect(
      formatGrantBriefSummary({
        kind: "task_grant",
        grantId: "t3t_abc",
        threadId: "thread-A",
        repo: "acme/demo",
        capabilities: ["fly-deploy", "cloud-cli"],
        targets: ["demo-api"],
        summary: "",
        reason: "Deploy",
        approvedVia: "modal",
        createdAt: "2026-11-22T17:50:00Z",
        expiresAt: "2026-11-22T18:20:00Z",
        useCount: 2,
        lastUsedAt: "2026-11-22T17:55:00Z",
      }),
    ).toBe("acme/demo: fly-deploy, cloud-cli");
  });
});
