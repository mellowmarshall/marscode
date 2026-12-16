// oxlint-disable effecttsgo/node-builtin-import -- Tests server-initiated GuardGrantBroker system owner approvals for root drift reconciliation.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { checkGuardGrant, requestGuardGrant } from "@t3tools/guard-protocol/client";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { makeBrokerRootDriftApproval } from "./GuardSystemApproval.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GuardGrantBroker system owner approval", () => {
  it("opens a pending owner modal without an agent thread_id, coalesces duplicates, and resolves on approve/deny", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sys-approval-"));
    tmpDirs.push(dir);
    const broker = new GuardGrantBroker({
      socketPath: NodePath.join(dir, "guard.sock"),
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
    });
    const addedIds: string[] = [];
    broker.subscribe((event) => {
      if (event.type === "pending_added") addedIds.push(event.request.requestId);
    });

    const approveFn = makeBrokerRootDriftApproval(broker);
    const input = {
      host: "wsl-worker",
      queueRoot: dir,
      request: {
        request: "abc123def456",
        hosts: [
          {
            host: "wsl-worker",
            ssh: "wsl-worker",
            tools: ["pdftoppm"],
            grant: [
              "ssh wsl-worker /mnt/c/Windows/System32/wsl.exe -d Ubuntu -u root -e /usr/bin/apt-get install -y poppler-utils",
            ],
            local: [
              "/mnt/c/Windows/System32/wsl.exe -d Ubuntu -u root -e /usr/bin/apt-get install -y poppler-utils",
            ],
          },
        ],
      },
      grantLines: [
        "ssh wsl-worker /mnt/c/Windows/System32/wsl.exe -d Ubuntu -u root -e /usr/bin/apt-get install -y poppler-utils",
      ],
      tools: ["pdftoppm"],
      automatedRoot: true,
      reason: "Install cataloged CI apt tools (pdftoppm) on wsl-worker",
    };

    // Fails fast without queuing when the broker is not listening (e.g. hostGuards off or non-Linux).
    expect(await approveFn(input)).toEqual({
      approved: false,
      transient: true,
      error: "guard grant broker is not listening",
    });
    expect(addedIds).toHaveLength(0);
    expect(broker.listPending()).toHaveLength(0);

    await broker.start("linux");
    const p1 = approveFn(input);
    const p2 = approveFn(input);
    expect(addedIds).toHaveLength(1);
    expect(broker.listPending()).toHaveLength(1);
    expect(broker.listPending()[0]?.threadId).toBe("");

    const resolved = broker.resolveRequest(addedIds[0]!, {
      decision: "approve",
      reason: "approved by owner",
    });
    expect(resolved.found).toBe(true);
    expect(await p1).toEqual({ approved: true, approvedBy: "human" });
    expect(await p2).toEqual({ approved: true, approvedBy: "human" });

    // Deny path returns non-transient denial.
    const p3 = approveFn({ ...input, tools: ["tesseract"] });
    const denyId = addedIds[1]!;
    broker.resolveRequest(denyId, { decision: "deny", reason: "not now" });
    expect(await p3).toEqual({ approved: false, transient: false, error: "not now" });

    // Stopping the listener returns fast-fail again without leaving pending requests.
    await broker.stop();
    expect(await approveFn(input)).toEqual({
      approved: false,
      transient: true,
      error: "guard grant broker is not listening",
    });
    expect(broker.listPending()).toHaveLength(0);
    await broker.close();
  });

  it("returns expires_at on non-blocking request and thread-scoped pending/denied request_status on check", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-req-status-"));
    tmpDirs.push(dir);
    const socketPath = NodePath.join(dir, "guard.sock");
    let peerThread = "thread-owner";
    const broker = new GuardGrantBroker({
      socketPath,
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      resolvePeerThreadId: async () => ({
        verified: true,
        peerPid: process.pid,
        threadId: peerThread,
      }),
    });
    await broker.start("linux");
    try {
      const requested = await requestGuardGrant({
        guard: "ship-queue",
        command: ["ship-queue", "submit", dir, "feat/test"],
        cwd: dir,
        refusal: "protected diff: .github/workflows/ci.yml",
        wait: false,
        socketPath,
      });
      expect(requested.ok).toBe(true);
      expect(requested.queued).toBe(true);
      expect(requested.requestId).toMatch(/^t3r_/);
      expect(Number.isFinite(Date.parse(requested.expiresAt ?? ""))).toBe(true);

      const pendingCheck = await checkGuardGrant({
        guard: "ship-queue",
        command: ["ship-queue", "submit", dir, "feat/test"],
        cwd: dir,
        requestId: requested.requestId,
        socketPath,
      });
      expect(pendingCheck.ok).toBe(false);
      expect(pendingCheck.requestStatus).toBe("pending");

      broker.resolveRequest(requested.requestId!, {
        decision: "deny",
        reason: "rejected in modal",
      });

      const deniedCheck = await checkGuardGrant({
        guard: "ship-queue",
        command: ["ship-queue", "submit", dir, "feat/test"],
        cwd: dir,
        requestId: requested.requestId,
        socketPath,
      });
      expect(deniedCheck.ok).toBe(false);
      expect(deniedCheck.requestStatus).toBe("denied");
      expect(deniedCheck.reason).toBe("rejected in modal");

      // Another thread must NOT be able to probe this thread's request_id status.
      peerThread = "thread-other";
      const isolated = await checkGuardGrant({
        guard: "ship-queue",
        command: ["ship-queue", "submit", dir, "feat/test"],
        cwd: dir,
        requestId: requested.requestId,
        socketPath,
      });
      expect(isolated.ok).toBe(false);
      expect(isolated.requestStatus).toBeUndefined();

      // An unthreaded caller (threadId: "") must NOT be able to probe server-internal system approvals.
      const sysAdded: string[] = [];
      const unsub = broker.subscribe((ev) => {
        if (ev.type === "pending_added" && ev.request.threadId === "") {
          sysAdded.push(ev.request.requestId);
        }
      });
      const sysPromise = broker.requestSystemOwnerApproval({
        guard: "ship-queue-system",
        command: ["apt-get", "install", "-y", "poppler-utils"],
        cwd: dir,
        refusal: "system drift",
        proposedReason: "system drift",
      });
      const sysReqId = sysAdded[0]!;
      peerThread = "";
      const probePending = await checkGuardGrant({
        guard: "ship-queue-system",
        command: ["apt-get", "install", "-y", "poppler-utils"],
        cwd: dir,
        requestId: sysReqId,
        socketPath,
      });
      expect(probePending.ok).toBe(false);
      expect(probePending.requestStatus).toBeUndefined();

      broker.resolveRequest(sysReqId, { decision: "deny", reason: "internal deny" });
      await sysPromise;
      const probeDenied = await checkGuardGrant({
        guard: "ship-queue-system",
        command: ["apt-get", "install", "-y", "poppler-utils"],
        cwd: dir,
        requestId: sysReqId,
        socketPath,
      });
      expect(probeDenied.ok).toBe(false);
      expect(probeDenied.requestStatus).toBeUndefined();
      unsub();
    } finally {
      await broker.close();
    }
  });

  it("treats expired system owner approvals as non-transient and keeps broker close transient", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sys-expire-"));
    tmpDirs.push(dir);
    const broker = new GuardGrantBroker({
      socketPath: NodePath.join(dir, "guard.sock"),
      auditLogPath: NodePath.join(dir, "audit.jsonl"),
      signingStateDir: NodePath.join(dir, "signing"),
      defaultRequestTimeoutMs: 40,
    });
    await broker.start("linux");
    try {
      const expired = await broker.requestSystemOwnerApproval({
        guard: "owner-check",
        command: [
          "ship-queue",
          "hosts",
          "root-provision",
          "ci-arm",
          "40975cfcfccf",
          "webkit2gtk-4.1",
        ],
        cwd: dir,
        refusal: "Root apt package install needed",
        proposedReason: "Install webkit2gtk-4.1 on ci-arm for example-app (0 satisfying CI hosts)",
        rootProvision: {
          source: "tool-drift-scheduler",
          host: "ci-arm",
          os: "linux",
          arch: "arm64",
          tools: ["webkit2gtk-4.1"],
          optionalTools: ["webkit2gtk-4.1"],
          affectedRepos: ["example-app"],
          whyNow: "example-app has 0 satisfying CI hosts (ci-x86: off).",
          commands: [
            "ssh ci-arm /usr/bin/sudo -n /usr/bin/apt-get install -y libwebkit2gtk-4.1-dev",
          ],
          automatedRoot: true,
          cooldownMinutes: 60,
        },
        timeoutMs: 30,
      });
      expect(expired).toEqual({
        approved: false,
        transient: false,
        error: "timed out",
      });

      const pendingDisconnect = broker.requestSystemOwnerApproval({
        guard: "owner-check",
        command: ["ship-queue", "hosts", "root-provision", "ci-arm", "40975cfcfccf", "xvfb"],
        cwd: dir,
        refusal: "Root apt package install needed",
        proposedReason: "Install xvfb on ci-arm",
        timeoutMs: 5_000,
      });
      await broker.close();
      expect(await pendingDisconnect).toEqual({
        approved: false,
        transient: true,
        error: "request disconnected",
      });
    } finally {
      await broker.close();
    }
  });
});
