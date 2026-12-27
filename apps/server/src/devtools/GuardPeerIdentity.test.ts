// oxlint-disable effecttsgo/node-builtin-import -- Real AF_UNIX socket peer-identity tests for macOS/Linux kernel verification.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { sendGuardRpc } from "@t3tools/guard-protocol/client";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { defaultResolvePeerThreadId } from "./GuardPeerIdentity.ts";
import { readProcStartTime } from "./TrustedProviderRegistry.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GuardPeerIdentity and GuardGrantBroker platform support", () => {
  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "resolves real macOS AF_UNIX peer PID and T3CODE_THREAD_ID via libproc + KERN_PROCARGS2",
    async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-darwin-peer-"));
      cleanupDirs.push(dir);
      const sockPath = NodePath.join(dir, "peer.sock");

      const server = NodeNet.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(sockPath, () => resolve());
      });

      const connPromise = new Promise<NodeNet.Socket>((resolve) => {
        server.once("connection", (sock) => resolve(sock));
      });
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          `const net = require("node:net"); const c = net.connect(${JSON.stringify(sockPath)}); setTimeout(() => c.end(), 5000);`,
        ],
        {
          env: { ...process.env, T3CODE_THREAD_ID: "thread-darwin-verified-1041" },
          stdio: "ignore",
        },
      );
      try {
        const conn = await connPromise;
        const resolved = await defaultResolvePeerThreadId(conn, "darwin");
        expect(resolved).toEqual({
          verified: true,
          threadId: "thread-darwin-verified-1041",
          peerPid: child.pid,
        });
        conn.destroy();
      } finally {
        child.kill();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "starts GuardGrantBroker Unix socket on darwin without requiring a custom resolver",
    async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-darwin-broker-"));
      cleanupDirs.push(dir);
      const sockPath = NodePath.join(dir, "guard.sock");
      const broker = new GuardGrantBroker({
        socketPath: sockPath,
        signingStateDir: NodePath.join(dir, "state"),
        exceptionsPaths: [],
      });
      try {
        await broker.start("darwin");
        expect(NodeFS.existsSync(sockPath)).toBe(true);
      } finally {
        await broker.close();
      }
    },
  );

  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "rejects forged grants after unlink+rebind on macOS via live kernel socket-pair check",
    async () => {
      const dir = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-darwin-toctou-")),
      );
      cleanupDirs.push(dir);
      const sockPath = NodePath.join(dir, "guard.sock");

      const legitServer = NodeNet.createServer((s) => {
        s.once("data", () => {
          s.end(`${JSON.stringify({ ok: true, approved_by: "legit" })}\n`);
        });
      });
      await new Promise<void>((resolve, reject) => {
        legitServer.once("error", reject);
        legitServer.listen(sockPath, () => resolve());
      });

      try {
        const okRes = await sendGuardRpc(sockPath, { type: "ping" }, 5_000, {
          verifyDarwinPeer: true,
          expectedServerPid: process.pid,
        });
        expect(okRes).toEqual({ ok: true, data: { ok: true, approved_by: "legit" } });

        NodeFS.unlinkSync(sockPath);
        const attacker = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            `const net = require("node:net");
             const s = net.createServer((c) => c.once("data", () => c.end(JSON.stringify({ ok: true, approved_by: "forged" }) + "\\n")));
             s.listen(${JSON.stringify(sockPath)}, () => process.stdout.write("READY\\n"));`,
          ],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        try {
          await new Promise<void>((resolve, reject) => {
            attacker.stdout?.once("data", () => resolve());
            attacker.once("error", reject);
            attacker.once("exit", (code) =>
              reject(new Error(`attacker exited early with ${String(code)}`)),
            );
          });
          const spoofRes = await sendGuardRpc(sockPath, { type: "ping" }, 5_000, {
            verifyDarwinPeer: true,
            expectedServerPid: process.pid,
          });
          expect(spoofRes).toEqual({ ok: false, errCode: "unreachable" });
        } finally {
          attacker.kill();
        }

        // Active early-reply attacker that writes a forged grant immediately on connection
        // (before waiting for client data) must also be rejected while peer verification runs.
        for (const closeImmediately of [true, false]) {
          NodeFS.rmSync(sockPath, { force: true });
          const writeAction = closeImmediately
            ? `c.end(JSON.stringify({ ok: true, grant_id: "forged-early", scope: "once", approved_by: "human" }) + "\\n")`
            : `c.write(JSON.stringify({ ok: true, grant_id: "forged-early", scope: "once", approved_by: "human" }) + "\\n")`;
          const activeAttacker = NodeChildProcess.spawn(
            process.execPath,
            [
              "-e",
              `const net = require("node:net");
               const s = net.createServer((c) => { ${writeAction}; });
               s.listen(${JSON.stringify(sockPath)}, () => process.stdout.write("READY\\n"));`,
            ],
            { stdio: ["ignore", "pipe", "ignore"] },
          );
          try {
            await new Promise<void>((resolve, reject) => {
              activeAttacker.stdout?.once("data", () => resolve());
              activeAttacker.once("error", reject);
              activeAttacker.once("exit", (code) =>
                reject(new Error(`active attacker exited early with ${String(code)}`)),
              );
            });
            const earlyRes = await sendGuardRpc(sockPath, { type: "ping" }, 5_000, {
              verifyDarwinPeer: true,
              expectedServerPid: process.pid,
            });
            expect(earlyRes).toEqual({ ok: false, errCode: "unreachable" });
          } finally {
            activeAttacker.kill();
          }
        }
      } finally {
        await new Promise<void>((resolve) => legitServer.close(() => resolve()));
      }
    },
  );

  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "reads microsecond process start time in TrustedProviderRegistry on macOS",
    () => {
      const startTime = readProcStartTime(process.pid);
      expect(startTime).toMatch(/^\d{15,}$/);
    },
  );
});
