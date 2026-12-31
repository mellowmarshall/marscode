// oxlint-disable effecttsgo/node-builtin-import -- Real AF_UNIX socket peer-identity tests for macOS/Linux kernel verification.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { sendGuardRpc } from "@t3tools/guard-protocol/client";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { makeAntigravitySessionShell } from "../provider/acp/AntigravitySessionShell.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { defaultResolvePeerThreadId } from "./GuardPeerIdentity.ts";
import { makeTrustedProviderRegistry, readProcStartTime } from "./TrustedProviderRegistry.ts";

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
    "resolves registered shared provider (pid, startTime) hops on macOS and rejects unregistered, nested, or stale entries",
    async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-darwin-shared-"));
      cleanupDirs.push(dir);
      const sockPath = NodePath.join(dir, "guard.sock");
      const registry = makeTrustedProviderRegistry();
      const broker = new GuardGrantBroker({
        socketPath: sockPath,
        signingStateDir: NodePath.join(dir, "state"),
        exceptionsPaths: [],
        getTrustedSharedProviders: registry.snapshotSharedProviders,
      });
      await broker.start("darwin");

      const clientScriptPath = NodePath.join(dir, "identify_client.mjs");
      NodeFS.writeFileSync(
        clientScriptPath,
        `import * as net from "node:net";
const sock = process.argv[2];
const c = net.connect(sock);
let buf = "";
c.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const nl = buf.indexOf("\\n");
  if (nl !== -1) {
    c.end();
    process.stdout.write(JSON.stringify({ self_pid: process.pid, resp: JSON.parse(buf.slice(0, nl)) }));
  }
});
c.write(JSON.stringify({ v: 1, op: "identify" }) + "\\n");
`,
        "utf8",
      );

      const simScriptPath = NodePath.join(dir, "shared_provider_sim.mjs");
      NodeFS.writeFileSync(
        simScriptPath,
        `import * as cp from "node:child_process";
import * as readline from "node:readline";
const clientScript = process.argv[2];
const defaultSock = process.argv[3];
process.stdout.write("READY\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  const sock = req.sock || defaultSock;
  if (req.mode === "direct") {
    const env = { ...process.env, T3CODE_THREAD_ID: req.tid };
    const out = cp.execFileSync(process.execPath, [clientScript, sock], { env, encoding: "utf8" });
    process.stdout.write(out.trim() + "\\n");
  } else {
    const env = { ...process.env };
    delete env.T3CODE_THREAD_ID;
    const out = cp.execFileSync(
      process.execPath,
      [
        "-e",
        \`const cp = require("node:child_process"); const env = { ...process.env, T3CODE_THREAD_ID: process.argv[3] }; process.stdout.write(cp.execFileSync(process.execPath, [process.argv[1], process.argv[2]], { env, encoding: "utf8" }));\`,
        clientScript,
        sock,
        req.tid,
      ],
      { env, encoding: "utf8" },
    );
    process.stdout.write(out.trim() + "\\n");
  }
});
`,
        "utf8",
      );

      const untaggedEnv: NodeJS.ProcessEnv = { ...process.env };
      delete untaggedEnv.T3CODE_THREAD_ID;
      const sim = NodeChildProcess.spawn(
        process.execPath,
        [simScriptPath, clientScriptPath, sockPath],
        { env: untaggedEnv, stdio: ["pipe", "pipe", "pipe"] },
      );
      let simStderr = "";
      sim.stderr.on("data", (chunk: Buffer) => {
        simStderr += chunk.toString("utf8");
      });
      const readLine = (): Promise<string> =>
        new Promise((resolve, reject) => {
          let buf = "";
          const cleanup = () => {
            sim.stdout.off("data", onData);
            sim.off("error", onError);
            sim.off("exit", onExit);
          };
          const onData = (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const idx = buf.indexOf("\n");
            if (idx !== -1) {
              cleanup();
              resolve(buf.slice(0, idx).trim());
            }
          };
          const onError = (err: Error) => {
            cleanup();
            reject(err);
          };
          const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
            cleanup();
            reject(
              new Error(
                `shared provider simulator exited early (code=${code}, signal=${signal}): ${simStderr.trim()}`,
              ),
            );
          };
          sim.stdout.on("data", onData);
          sim.once("error", onError);
          sim.once("exit", onExit);
        });
      try {
        expect(await readLine()).toBe("READY");
        const simPid = sim.pid!;
        const askSim = async (mode: "direct" | "nested", tid: string, sock?: string) => {
          const linePromise = readLine();
          sim.stdin.write(`${JSON.stringify({ mode, tid, ...(sock ? { sock } : {}) })}\n`);
          return JSON.parse(await linePromise) as {
            self_pid: number;
            resp: Record<string, unknown>;
          };
        };

        const beforeReg = await askSim("direct", "thread-shared-agy");
        expect(beforeReg.resp).toEqual({ ok: true, pid: beforeReg.self_pid, thread_id: "" });

        const release = registry.registerSharedProvider(simPid);
        const afterReg = await askSim("direct", "thread-shared-agy");
        expect(afterReg.resp).toEqual({
          ok: true,
          pid: afterReg.self_pid,
          thread_id: "thread-shared-agy",
        });

        const nested = await askSim("nested", "thread-shared-nested");
        expect(nested.resp).toEqual({ ok: true, pid: nested.self_pid, thread_id: "" });

        release();
        const afterRelease = await askSim("direct", "thread-shared-agy");
        expect(afterRelease.resp).toEqual({ ok: true, pid: afterRelease.self_pid, thread_id: "" });

        const wrongStartBroker = new GuardGrantBroker({
          socketPath: NodePath.join(dir, "wrong-start.sock"),
          signingStateDir: NodePath.join(dir, "state-wrong"),
          exceptionsPaths: [],
          getTrustedSharedProviders: () => [
            { pid: simPid, startTime: `${readProcStartTime(simPid) ?? "1"}999` },
          ],
        });
        await wrongStartBroker.start("darwin");
        try {
          const wrongStart = await askSim(
            "direct",
            "thread-shared-wrong-start",
            wrongStartBroker.socketPath,
          );
          expect(wrongStart.resp).toEqual({ ok: true, pid: wrongStart.self_pid, thread_id: "" });
        } finally {
          await wrongStartBroker.close();
        }
      } finally {
        sim.kill("SIGTERM");
        await broker.close();
      }
    },
  );

  effectIt.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "resolves real AntigravitySessionShell compound /bin/zsh and /bin/bash SIP hops under a registered shared provider on macOS",
    () =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-darwin-sip-shell-"));
        cleanupDirs.push(dir);
        const sockPath = NodePath.join(dir, "guard.sock");
        const registry = makeTrustedProviderRegistry();
        const broker = new GuardGrantBroker({
          socketPath: sockPath,
          signingStateDir: NodePath.join(dir, "state"),
          exceptionsPaths: [],
          getTrustedSharedProviders: registry.snapshotSharedProviders,
        });
        yield* Effect.promise(() => broker.start("darwin"));

        const clientScriptPath = NodePath.join(dir, "identify_client.mjs");
        NodeFS.writeFileSync(
          clientScriptPath,
          `import * as net from "node:net";
const sock = process.argv[2];
const c = net.connect(sock);
let buf = "";
c.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const nl = buf.indexOf("\\n");
  if (nl !== -1) {
    c.end();
    process.stdout.write(JSON.stringify({ self_pid: process.pid, resp: JSON.parse(buf.slice(0, nl)) }));
  }
});
c.write(JSON.stringify({ v: 1, op: "identify" }) + "\\n");
`,
          "utf8",
        );

        const wrapperScriptPath = NodePath.join(dir, "untagged_wrapper.mjs");
        NodeFS.writeFileSync(
          wrapperScriptPath,
          `import * as cp from "node:child_process";
const env = { ...process.env, T3CODE_THREAD_ID: process.argv[4] };
process.stdout.write(cp.execFileSync(process.execPath, [process.argv[2], process.argv[3]], { env, encoding: "utf8" }));
`,
          "utf8",
        );

        const simScriptPath = NodePath.join(dir, "agy_shell_sim.mjs");
        NodeFS.writeFileSync(
          simScriptPath,
          `import * as cp from "node:child_process";
import * as readline from "node:readline";
process.stdout.write("READY\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  const env = { ...process.env, ANTIGRAVITY_ROOT_CONVERSATION_ID: req.sessionId };
  const out = cp.execFileSync(req.shellBin, ["-c", req.command], { env, encoding: "utf8" });
  process.stdout.write(out.trim() + "\\n");
});
`,
          "utf8",
        );

        const sessionShell = yield* makeAntigravitySessionShell({
          directory: NodePath.join(dir, "shells"),
          environment: { PATH: "/usr/bin:/bin" },
        });
        yield* sessionShell.setSessionEnvironment("conv-sip-1", {
          T3CODE_THREAD_ID: "thread-darwin-sip-verified",
        });
        const shimBin = sessionShell.environment.PATH!.split(":")[0]!;
        const untaggedEnv: NodeJS.ProcessEnv = {
          ...process.env,
          PATH: sessionShell.environment.PATH,
        };
        delete untaggedEnv.T3CODE_THREAD_ID;

        yield* Effect.promise(async () => {
          const sim = NodeChildProcess.spawn(process.execPath, [simScriptPath], {
            env: untaggedEnv,
            stdio: ["pipe", "pipe", "pipe"],
          });
          let simStderr = "";
          sim.stderr.on("data", (chunk: Buffer) => {
            simStderr += chunk.toString("utf8");
          });
          const readLine = (): Promise<string> =>
            new Promise((resolve, reject) => {
              let buf = "";
              const cleanup = () => {
                sim.stdout.off("data", onData);
                sim.off("error", onError);
                sim.off("exit", onExit);
              };
              const onData = (chunk: Buffer) => {
                buf += chunk.toString("utf8");
                const idx = buf.indexOf("\n");
                if (idx !== -1) {
                  cleanup();
                  resolve(buf.slice(0, idx).trim());
                }
              };
              const onError = (err: Error) => {
                cleanup();
                reject(err);
              };
              const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
                cleanup();
                reject(
                  new Error(
                    `agy shell simulator exited early (code=${code}, signal=${signal}): ${simStderr.trim()}`,
                  ),
                );
              };
              sim.stdout.on("data", onData);
              sim.once("error", onError);
              sim.once("exit", onExit);
            });

          try {
            expect(await readLine()).toBe("READY");
            const simPid = sim.pid!;
            const q = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
            const clientCmd = `${q(process.execPath)} ${q(clientScriptPath)} ${q(sockPath)}`;
            const ask = async (
              shellName: "zsh" | "bash",
              command: string,
              sessionId = "conv-sip-1",
            ) => {
              const linePromise = readLine();
              sim.stdin.write(
                `${JSON.stringify({ shellBin: NodePath.join(shimBin, shellName), command, sessionId })}\n`,
              );
              return JSON.parse(await linePromise) as {
                self_pid: number;
                resp: Record<string, unknown>;
              };
            };

            const unregistered = await ask("zsh", `${clientCmd}; true`);
            expect(unregistered.resp).toEqual({
              ok: true,
              pid: unregistered.self_pid,
              thread_id: "",
            });

            const release = registry.registerSharedProvider(simPid);
            try {
              const zshCompound = await ask("zsh", `${clientCmd}; true`);
              expect(zshCompound.resp).toEqual({
                ok: true,
                pid: zshCompound.self_pid,
                thread_id: "thread-darwin-sip-verified",
              });

              const bashCompound = await ask("bash", `cd . && ${clientCmd}`);
              expect(bashCompound.resp).toEqual({
                ok: true,
                pid: bashCompound.self_pid,
                thread_id: "thread-darwin-sip-verified",
              });

              const twoSipHops = await ask(
                "zsh",
                `/bin/bash -p -c ${q(`${clientCmd}; true`)}; true`,
              );
              expect(twoSipHops.resp).toEqual({
                ok: true,
                pid: twoSipHops.self_pid,
                thread_id: "thread-darwin-sip-verified",
              });

              const untaggedUnderSip = await ask(
                "zsh",
                `unset T3CODE_THREAD_ID; ${q(process.execPath)} ${q(wrapperScriptPath)} ${q(clientScriptPath)} ${q(sockPath)} thread-spoofed; true`,
                "conv-unregistered",
              );
              expect(untaggedUnderSip.resp).toEqual({
                ok: true,
                pid: untaggedUnderSip.self_pid,
                thread_id: "",
              });
            } finally {
              release();
            }
          } finally {
            sim.kill("SIGTERM");
            await broker.close();
          }
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "reads microsecond process start time in TrustedProviderRegistry on macOS",
    () => {
      const startTime = readProcStartTime(process.pid);
      expect(startTime).toMatch(/^\d{15,}$/);
    },
  );
});
