// oxlint-disable effecttsgo/node-builtin-import -- Kernel-verified Unix socket peer PID -> T3 thread identity resolver.
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";

import { sanitizeText } from "@t3tools/guard-protocol/protocol";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import { runServerProcess } from "../process/serverChildProcess.ts";
import { DARWIN_PEER_THREAD_PY } from "./GuardPeerIdentityDarwin.ts";
import { LINUX_PEER_THREAD_PY } from "./GuardPeerIdentityLinux.ts";
import type { TrustedSharedProvider } from "./TrustedProviderRegistry.ts";

export type PeerThreadResolution =
  | { readonly verified: true; readonly threadId: string; readonly peerPid?: number | undefined }
  | { readonly verified: false; readonly error: string };

function formatTrustedProvidersArg(
  entries: ReadonlyArray<TrustedSharedProvider> | undefined,
): string {
  if (!entries || entries.length === 0) return "";
  const encoded: string[] = [];
  for (const entry of entries) {
    if (
      Number.isInteger(entry.pid) &&
      entry.pid > 1 &&
      typeof entry.startTime === "string" &&
      /^\d+$/.test(entry.startTime)
    ) {
      encoded.push(`${entry.pid}:${entry.startTime}`);
    }
  }
  return encoded.join(",");
}

export function defaultResolvePeerThreadId(
  socket: NodeNet.Socket,
  platform: NodeJS.Platform,
  trustedSharedProviders?: ReadonlyArray<TrustedSharedProvider>,
): Promise<PeerThreadResolution> {
  if (platform !== "linux" && platform !== "darwin") {
    return Promise.resolve({
      verified: false,
      error: "cannot verify caller thread ownership on this platform",
    });
  }
  const fd = (socket as unknown as { readonly _handle?: { readonly fd?: number } })._handle?.fd;
  if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) {
    return Promise.resolve({ verified: false, error: "cannot inspect client socket descriptor" });
  }
  let probeScript: string;
  let probeFirstArg: string;
  if (platform === "linux") {
    try {
      const link = NodeFS.readlinkSync(`/proc/self/fd/${fd}`);
      const match = /^socket:\[(\d+)\]$/.exec(link);
      if (!match?.[1]) {
        return Promise.resolve({ verified: false, error: "cannot inspect client socket inode" });
      }
      probeScript = LINUX_PEER_THREAD_PY;
      probeFirstArg = match[1];
    } catch {
      return Promise.resolve({ verified: false, error: "cannot inspect client socket inode" });
    }
  } else {
    probeScript = DARWIN_PEER_THREAD_PY;
    probeFirstArg = String(fd);
  }
  const pythonBin = NodeFS.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  const trustedArg = formatTrustedProvidersArg(trustedSharedProviders);
  const launchersArg = [...ProcessLauncher.activeLauncherPids()].join(",");
  return runServerProcess(
    pythonBin,
    ["-I", "-c", probeScript, probeFirstArg, String(process.pid), trustedArg, launchersArg],
    { timeoutMs: 2_000, maxStdoutBytes: 4096, maxStderrBytes: 4096, failOnStdoutOverflow: true },
  ).then((res) => {
    if (res.timedOut || res.outputExceeded || res.error !== undefined || res.exitCode !== 0) {
      return { verified: false, error: "cannot verify caller thread ownership" };
    }
    const line = res.stdout.trim();
    if (!line.startsWith("OK:")) {
      return { verified: false, error: "cannot verify caller thread ownership" };
    }
    const rest = line.slice(3);
    const sep = rest.indexOf(":");
    if (sep === -1) {
      return { verified: false, error: "cannot verify caller thread ownership" };
    }
    const peerPid = Number.parseInt(rest.slice(0, sep), 10);
    const threadId = sanitizeText(rest.slice(sep + 1), 128);
    return {
      verified: true,
      threadId,
      ...(Number.isInteger(peerPid) && peerPid > 0 ? { peerPid } : {}),
    };
  });
}
