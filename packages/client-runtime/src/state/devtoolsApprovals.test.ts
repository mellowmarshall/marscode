import { describe, expect, it } from "vite-plus/test";
import {
  buildApprovalRespondBody,
  buildGuardApprovalPayload,
  deriveThreadDevtoolsApprovals,
  isDevtoolsApprovalRequestId,
  isSystemApprovalGuardRequest,
  mapGuardApprovalResolveBody,
  selectPendingSystemGuardRequests,
  SYSTEM_OVERRIDE_SESSION,
  type PendingGuardRequestWire,
} from "./devtoolsApprovals.ts";
import type { ShipQueueDepRepoSummaryWire } from "./devtoolsDepHolds.ts";

function makeGuard(overrides: Partial<PendingGuardRequestWire> = {}): PendingGuardRequestWire {
  return {
    requestId: "req-1",
    guard: "fly-deploy",
    command: ["fly", "deploy", "-a", "demo-app"],
    argvSha256: "a".repeat(64),
    cwd: "/workspace/demo",
    refusal: "Deploy requires owner approval.",
    proposedReason: "Deploy demo release",
    threadId: "thread-1",
    session: "sess-1",
    pid: 1234,
    createdAt: "2026-12-08T10:00:00.000Z",
    expiresAt: "2026-12-08T10:30:00.000Z",
    ...overrides,
  };
}

describe("devtoolsApprovals shared client-runtime builders", () => {
  it("builds a scoped 30m task grant card and resolves with scope 'task'", () => {
    const req = makeGuard({
      guard: "task",
      command: ["marscode-guard", "task-grant"],
      task: {
        repo: "acme/demo",
        capabilities: ["fly-deploy", "cloud-cli", "release-guard"],
        targets: ["demo-api", "demo-web"],
        env: "staging",
        summary: "Multi-app staging deploy",
        ttlMs: 30 * 60 * 1000,
      },
    });
    const payload = buildGuardApprovalPayload(req);
    expect(payload.appName).toBe("Task grant (acme/demo)");
    expect(payload.detail).toContain("Capabilities: fly-deploy, cloud-cli, release-guard");
    expect(payload.detail).toContain("Targets: demo-api, demo-web");
    expect(payload.detail).toContain("30m");
    expect(payload.options?.map((o) => o.label)).toEqual(["Deny", "Approve task (30m)"]);

    expect(mapGuardApprovalResolveBody(req, "accept")).toEqual({
      decision: "approve",
      scope: "task",
      reason: "Deploy demo release",
    });
    expect(mapGuardApprovalResolveBody(req, "decline")).toEqual({
      decision: "deny",
      reason: "Denied by owner in T3 Code",
    });
  });

  it("builds an OSV advisory waiver card and resolves with scope 'once'", () => {
    const req = makeGuard({
      guard: "ship-queue",
      jobId: "job-42",
      osvAdvisories: ["GHSA-1111-2222-3333", "CVE-2026-0001"],
      refusal: "Unwaived OSV advisories found",
      proposedReason: "Waive advisory for lockfile update",
    });
    const payload = buildGuardApprovalPayload(req);
    expect(payload.appName).toContain("OSV waiver");
    expect(payload.detail).toContain("GHSA-1111-2222-3333, CVE-2026-0001");
    expect(payload.detail).toContain("Ship job: job-42");
    expect(payload.options?.map((o) => o.label)).toEqual(["Deny", "Waive advisories"]);
    expect(mapGuardApprovalResolveBody(req, "accept")).toEqual({
      decision: "approve",
      scope: "once",
      reason: "Waive advisory for lockfile update",
    });
  });

  it("detects both system_root and threadless auto_deps ship-queue-system requests", () => {
    const systemRoot = makeGuard({
      requestId: "sys-root",
      threadId: "",
      session: "ship-queue-system",
      guard: "owner-check",
    });
    const autoDepsOsv = makeGuard({
      requestId: "auto-deps-osv",
      threadId: "ship-queue-system",
      session: "ship-queue-system",
      guard: "ship-queue",
      osvAdvisories: ["GHSA-aaaa-bbbb-cccc"],
    });
    const orphan = makeGuard({
      requestId: "orphan",
      threadId: "",
      session: "external-cli",
    });
    const detachedOverride = makeGuard({
      requestId: "detached-1",
      threadId: "",
      session: SYSTEM_OVERRIDE_SESSION,
    });
    expect(isSystemApprovalGuardRequest(systemRoot)).toBe(true);
    expect(isSystemApprovalGuardRequest(autoDepsOsv)).toBe(true);
    expect(isSystemApprovalGuardRequest(detachedOverride)).toBe(true);
    expect(isSystemApprovalGuardRequest(orphan)).toBe(false);

    const selected = selectPendingSystemGuardRequests(
      [systemRoot, autoDepsOsv, detachedOverride, orphan],
      Date.parse("2026-12-08T10:05:00.000Z"),
    );
    expect(selected.map((r) => r.requestId)).toEqual(["sys-root", "auto-deps-osv", "detached-1"]);
  });

  it("offers one-click 30m worktree task upgrade on eligible guard requests and builds unified /approvals/respond bodies", () => {
    const req = makeGuard({
      requestId: "req-up-1",
      guard: "fly-deploy",
      taskUpgradeEligible: true,
    });
    const payload = buildGuardApprovalPayload(req);
    expect(payload.options?.map((o) => [o.decision, o.label])).toEqual([
      ["decline", "Deny"],
      ["accept", "Approve once"],
      ["acceptForSession", "Approve for worktree (30m)"],
    ]);
    expect(mapGuardApprovalResolveBody(req, "acceptForSession")).toEqual({
      decision: "approve",
      scope: "task",
      reason: "Deploy demo release",
    });
    const entries = deriveThreadDevtoolsApprovals({
      threadId: "thread-1",
      pendingGuards: [req],
      shipJobs: [],
      depsRepos: [],
      nowMs: Date.parse("2026-12-08T10:05:00.000Z"),
    });
    expect(buildApprovalRespondBody(entries[0]!, "acceptForSession")).toEqual({
      ok: true,
      body: {
        kind: "guard",
        requestId: "req-up-1",
        decision: "approve",
        scope: "task",
        reason: "Deploy demo release",
      },
    });
  });

  it("derives thread guards, optional system guards, and dep holds with identical request prefixes", () => {
    const nowMs = Date.parse("2026-12-08T10:05:00.000Z");
    const hold: ShipQueueDepRepoSummaryWire = {
      repo: "acme/demo",
      reportId: "rep-1",
      status: "pending",
      scannedAt: Math.floor(nowMs / 1000) - 60,
      active: true,
      holding: true,
      attemptStatus: null,
      error: null,
      updates: [
        {
          packageFile: "package.json",
          depName: "vitest",
          currentValue: "3.0.0",
          newValue: "3.1.0",
          releaseTimestamp: null,
        },
      ],
    };
    const entries = deriveThreadDevtoolsApprovals({
      threadId: "thread-1",
      pendingGuards: [
        makeGuard({ requestId: "g1", threadId: "thread-1" }),
        makeGuard({
          requestId: "sys1",
          threadId: "ship-queue-system",
          session: "ship-queue-system",
        }),
      ],
      shipJobs: [{ id: "j1", repo: "acme/demo", thread_id: "thread-1", state: "waiting" }],
      depsRepos: [hold],
      includeSystemGuards: true,
      nowMs,
    });
    expect(entries.map((e) => e.requestId)).toEqual([
      "devtools:guard:g1",
      "devtools:guard:sys1",
      "devtools:dep:acme/demo:rep-1",
    ]);
    for (const entry of entries) {
      expect(isDevtoolsApprovalRequestId(entry.requestId)).toBe(true);
    }
  });

  it("propagates dep-hold expiresAt, shows checkout Defer (24h) & ship + advisories, and skips jobs parked on other gates", () => {
    const nowMs = Date.parse("2026-12-08T10:05:00.000Z");
    const expiresAt = "2026-12-08T10:15:00.000Z";
    const checkoutHold: ShipQueueDepRepoSummaryWire = {
      repo: "acme_demo",
      reportId: "acme_demo:chk123",
      reportScope: "checkout",
      checkoutPath: "/worktrees/demo/wt-1",
      status: "pending",
      scannedAt: Math.floor(nowMs / 1000) - 60,
      active: true,
      holding: true,
      attemptStatus: null,
      error: null,
      vulnerabilityCount: 1,
      vulnerabilities: [
        {
          id: "RUSTSEC-2026-0543",
          packageName: "chrono",
          packageVersion: "0.4.45",
          summary: "chrono is unmaintained",
        },
      ],
      updates: [
        {
          packageFile: "Cargo.toml",
          depName: "serde",
          currentValue: "1.0.229",
          newValue: "1.0.230",
          releaseTimestamp: null,
        },
      ],
    };
    const entries = deriveThreadDevtoolsApprovals({
      threadId: "thread-1",
      pendingGuards: [],
      shipJobs: [
        {
          id: "j-dep",
          repo: "acme/demo",
          worktree: "/worktrees/demo/wt-1",
          thread_id: "thread-1",
          state: "waiting",
          waiting_for: "dependencies",
          deps_expires_at: expiresAt,
        },
      ],
      depsRepos: [checkoutHold],
      nowMs,
    });
    expect(entries).toHaveLength(1);
    const dep = entries[0]!;
    expect(dep.approval.expiresAt).toBe(expiresAt);
    expect(dep.approval.reason).toContain("serde 1.0.229→1.0.230");
    expect(dep.approval.reason).toContain("chrono (RUSTSEC-2026-0543)");
    expect(dep.approval.options?.map((o) => [o.decision, o.label])).toEqual([
      ["decline", "Defer (24h) & ship"],
      ["cancel", "Rescan"],
    ]);

    // A job waiting on a non-dependency gate (e.g. action or deploy) does not receive a stale dep-hold card.
    const otherWait = deriveThreadDevtoolsApprovals({
      threadId: "thread-1",
      pendingGuards: [],
      shipJobs: [
        {
          id: "j-act",
          repo: "acme/demo",
          worktree: "/worktrees/demo/wt-1",
          thread_id: "thread-1",
          state: "waiting",
          waiting_for: "action",
        },
      ],
      depsRepos: [checkoutHold],
      nowMs,
    });
    expect(otherWait).toHaveLength(0);

    // Once deps_expires_at has passed, the expired dep-hold card is filtered out (matching guards).
    const expiredDep = deriveThreadDevtoolsApprovals({
      threadId: "thread-1",
      pendingGuards: [],
      shipJobs: [
        {
          id: "j-exp",
          repo: "acme/demo",
          worktree: "/worktrees/demo/wt-1",
          thread_id: "thread-1",
          state: "waiting",
          waiting_for: "dependencies",
          deps_expires_at: "2026-12-08T10:04:59.000Z",
        },
      ],
      depsRepos: [checkoutHold],
      nowMs,
    });
    expect(expiredDep).toHaveLength(0);
  });
});
