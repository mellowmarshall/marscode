import { describe, expect, it } from "vite-plus/test";
import {
  buildGuardApprovalPayload,
  deriveThreadDevtoolsApprovals,
  isDevtoolsApprovalRequestId,
  isSystemApprovalGuardRequest,
  mapGuardApprovalResolveBody,
  selectPendingSystemGuardRequests,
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
    expect(isSystemApprovalGuardRequest(systemRoot)).toBe(true);
    expect(isSystemApprovalGuardRequest(autoDepsOsv)).toBe(true);
    expect(isSystemApprovalGuardRequest(orphan)).toBe(false);

    const selected = selectPendingSystemGuardRequests(
      [systemRoot, autoDepsOsv, orphan],
      Date.parse("2026-12-08T10:05:00.000Z"),
    );
    expect(selected.map((r) => r.requestId)).toEqual(["sys-root", "auto-deps-osv"]);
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
});
