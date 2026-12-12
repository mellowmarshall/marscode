// oxlint-disable effecttsgo/node-builtin-import -- Symlink-safe, atomic sync of owner ~/.local/lib/exceptions.json to remote CI hosts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { canonicalConfigHomeDir } from "@t3tools/guard-protocol/config-home";

import {
  buildRemoteRemoveExceptionsCommand,
  buildRemoteWriteExceptionsCommand,
  EXCEPTIONS_REMOTE_REFUSED_EXITS,
  MAX_EXCEPTIONS_BYTES,
  parseRemoteExceptionsSyncStatus,
} from "./ciExceptionsRemoteScript.ts";
import { isValidSshAlias, readCiHostEntries, type CiHostEntry } from "./ciHosts.ts";
import { sshRemoteCommandRunner, type RemoteCommandRunner } from "./sshExec.ts";

const DEFAULT_SYNC_TIMEOUT_MS = 15_000;
const DEFAULT_BG_SYNC_TIMEOUT_MS = 8_000;

type LocalExceptionsSnapshot =
  | {
      readonly kind: "present";
      readonly path: string;
      readonly text: string;
      readonly sha256: string;
      readonly modeOctal: string;
    }
  | { readonly kind: "absent" }
  | { readonly kind: "refused"; readonly error: string };

export type RemoteExceptionsSyncResult =
  | { readonly ok: true; readonly status: "synced"; readonly sha256: string }
  | {
      readonly ok: true;
      readonly status: "unchanged";
      readonly sha256?: string | undefined;
    }
  | { readonly ok: true; readonly status: "removed" }
  | {
      readonly ok: false;
      readonly status: "local_refused" | "remote_refused" | "failed";
      readonly error: string;
    };

export interface RemoteExceptionsSyncOptions {
  readonly runRemote?: RemoteCommandRunner | undefined;
  readonly homeDir?: string | undefined;
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface RemoteExceptionsSyncScheduler {
  readonly schedule: () => void;
  readonly flush: () => Promise<void>;
  readonly close: () => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkDirNoSymlink(
  dirPath: string,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  try {
    const st = NodeFS.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, error: `Refusing symlink or non-directory at ${dirPath}` };
    }
    return { ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: true };
    return {
      ok: false,
      error: `Unable to inspect ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function readCandidateNoFollow(filePath: string): LocalExceptionsSnapshot | null {
  let fd: number;
  try {
    const flags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
    fd = NodeFS.openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      return { kind: "refused", error: `Refusing symlinked exceptions file at ${filePath}` };
    }
    return {
      kind: "refused",
      error: `Unable to open ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    const st = NodeFS.fstatSync(fd);
    if (!st.isFile()) {
      return { kind: "refused", error: `Refusing non-regular exceptions file at ${filePath}` };
    }
    if ((st.mode & 0o002) !== 0) {
      return { kind: "refused", error: `Refusing world-writable exceptions file at ${filePath}` };
    }
    if (st.size === 0) {
      return null;
    }
    if (st.size > MAX_EXCEPTIONS_BYTES) {
      return {
        kind: "refused",
        error: `Refusing oversized exceptions file at ${filePath} (> ${MAX_EXCEPTIONS_BYTES} bytes)`,
      };
    }
    const buf = Buffer.allocUnsafe(MAX_EXCEPTIONS_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = NodeFS.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total === 0) {
      return null;
    }
    if (total > MAX_EXCEPTIONS_BYTES) {
      return {
        kind: "refused",
        error: `Refusing oversized exceptions file at ${filePath}`,
      };
    }
    const slice = buf.subarray(0, total);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(slice);
    } catch {
      return { kind: "refused", error: `Refusing non-UTF-8 exceptions file at ${filePath}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { kind: "refused", error: `Refusing malformed JSON in ${filePath}` };
    }
    if (!isPlainRecord(parsed)) {
      return { kind: "refused", error: `Refusing non-object JSON in ${filePath}` };
    }
    const sha256 = NodeCrypto.createHash("sha256").update(slice).digest("hex");
    const safeMode = ((st.mode & 0o644) | 0o600) & 0o644;
    return {
      kind: "present",
      path: filePath,
      text,
      sha256,
      modeOctal: safeMode.toString(8).padStart(4, "0"),
    };
  } finally {
    NodeFS.closeSync(fd);
  }
}

function readLocalExceptionsSnapshot(options?: {
  readonly homeDir?: string | undefined;
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
}): LocalExceptionsSnapshot {
  if (options?.exceptionsPaths && options.exceptionsPaths.length > 0) {
    for (const candidate of options.exceptionsPaths) {
      const parentCheck = checkDirNoSymlink(NodePath.dirname(candidate));
      if (!parentCheck.ok) return { kind: "refused", error: parentCheck.error };
      const res = readCandidateNoFollow(candidate);
      if (res !== null) return res;
    }
    return { kind: "absent" };
  }

  const home = options?.homeDir?.trim() || canonicalConfigHomeDir();
  const localDir = NodePath.join(home, ".local");
  const libDir = NodePath.join(localDir, "lib");
  for (const dir of [localDir, libDir]) {
    const check = checkDirNoSymlink(dir);
    if (!check.ok) return { kind: "refused", error: check.error };
  }
  const primary = readCandidateNoFollow(NodePath.join(libDir, "exceptions.json"));
  if (primary !== null) return primary;

  const legacyDir = NodePath.join(libDir, "host-guards");
  const legacyDirCheck = checkDirNoSymlink(legacyDir);
  if (!legacyDirCheck.ok) return { kind: "refused", error: legacyDirCheck.error };
  const fallback = readCandidateNoFollow(NodePath.join(legacyDir, "exceptions.json"));
  return fallback ?? { kind: "absent" };
}

export function readLocalExceptionsDigest(options?: {
  readonly homeDir?: string | undefined;
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
}):
  | { readonly ok: true; readonly sha256: string }
  | { readonly ok: false; readonly error: string } {
  const snap = readLocalExceptionsSnapshot(options);
  if (snap.kind === "present") return { ok: true, sha256: snap.sha256 };
  if (snap.kind === "absent") return { ok: true, sha256: "" };
  return { ok: false, error: snap.error };
}

async function syncSnapshotToRemoteHost(
  host: Pick<CiHostEntry, "name" | "ssh">,
  snapshot: LocalExceptionsSnapshot,
  options: RemoteExceptionsSyncOptions = {},
): Promise<RemoteExceptionsSyncResult> {
  if (!host.ssh) {
    return { ok: true, status: "unchanged" };
  }
  if (!isValidSshAlias(host.ssh)) {
    return { ok: false, status: "failed", error: `Invalid SSH host alias: ${host.ssh}` };
  }
  if (snapshot.kind === "refused") {
    return { ok: false, status: "local_refused", error: snapshot.error };
  }

  const runRemote = options.runRemote ?? sshRemoteCommandRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const command =
    snapshot.kind === "present"
      ? buildRemoteWriteExceptionsCommand(snapshot.sha256, snapshot.modeOctal)
      : buildRemoteRemoveExceptionsCommand();

  try {
    const res = await runRemote(host.ssh, command, {
      ...(snapshot.kind === "present" ? { stdin: snapshot.text } : {}),
      timeoutMs,
    });
    if (EXCEPTIONS_REMOTE_REFUSED_EXITS.has(res.exitCode)) {
      return {
        ok: false,
        status: "remote_refused",
        error: res.stderr.trim() || `remote refused exceptions sync (exit ${res.exitCode})`,
      };
    }
    if (res.exitCode !== 0) {
      return {
        ok: false,
        status: "failed",
        error: res.stderr.trim() || `remote exceptions sync exited ${res.exitCode}`,
      };
    }
    const status = parseRemoteExceptionsSyncStatus(res.stdout);
    if (status === "synced" && snapshot.kind === "present") {
      return { ok: true, status: "synced", sha256: snapshot.sha256 };
    }
    if (status === "unchanged") {
      return {
        ok: true,
        status: "unchanged",
        ...(snapshot.kind === "present" ? { sha256: snapshot.sha256 } : {}),
      };
    }
    if (status === "removed" && snapshot.kind === "absent") {
      return { ok: true, status: "removed" };
    }
    return {
      ok: false,
      status: "failed",
      error: "remote exceptions sync returned unexpected status",
    };
  } catch (err) {
    return {
      ok: false,
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Reads owner `~/.local/lib/exceptions.json` with symlink/permission/JSON checks and atomically
 * syncs it to one remote CI host (or removes a stale remote copy when absent locally).
 */
export async function syncExceptionsToRemoteHost(input: {
  readonly host: Pick<CiHostEntry, "name" | "ssh">;
  readonly runRemote?: RemoteCommandRunner | undefined;
  readonly homeDir?: string | undefined;
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
  readonly timeoutMs?: number | undefined;
}): Promise<RemoteExceptionsSyncResult> {
  const snapshot = readLocalExceptionsSnapshot({
    homeDir: input.homeDir,
    exceptionsPaths: input.exceptionsPaths,
  });
  return syncSnapshotToRemoteHost(input.host, snapshot, {
    runRemote: input.runRemote,
    timeoutMs: input.timeoutMs,
  });
}

/** Syncs owner `exceptions.json` during full remote host provisioning and emits one `PROVISION` line. */
export async function syncProvisionHostExceptions(
  host: Pick<CiHostEntry, "name" | "ssh">,
  onProgress?: ((line: string) => void) | undefined,
  deps?:
    | {
        readonly runRemote?: RemoteCommandRunner | undefined;
        readonly homeDir?: string | undefined;
      }
    | undefined,
): Promise<string | null> {
  if (!host.ssh) return null;
  const res = await syncExceptionsToRemoteHost({
    host,
    runRemote: deps?.runRemote,
    homeDir: deps?.homeDir,
  });
  const line = res.ok
    ? `PROVISION host=${host.name} exceptions result=${res.status}`
    : `PROVISION host=${host.name} exceptions result=failed: ${res.error}`;
  onProgress?.(line);
  return res.ok ? null : line;
}

/** Wires `syncExceptionsToRemoteHost` for `ShipQueueDeps`, logging synced/removed/refused outcomes. */
export function makeRemoteExceptionsSyncer(options?: {
  readonly homeDir?: string | undefined;
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
  readonly runRemote?: RemoteCommandRunner | undefined;
  readonly timeoutMs?: number | undefined;
}): (input: {
  readonly host: CiHostEntry & { readonly ssh: string };
  readonly log: (text: string) => void;
  readonly runRemote?: RemoteCommandRunner | undefined;
}) => Promise<RemoteExceptionsSyncResult> {
  return async ({ host, log, runRemote }) => {
    const res = await syncExceptionsToRemoteHost({
      host,
      runRemote: runRemote ?? options?.runRemote,
      homeDir: options?.homeDir,
      exceptionsPaths: options?.exceptionsPaths,
      timeoutMs: options?.timeoutMs,
    });
    if (res.ok) {
      if (res.status === "synced") {
        log(`ci host ${host.name}: policy exceptions synced (${res.sha256.slice(0, 10)})`);
      } else if (res.status === "removed") {
        log(`ci host ${host.name}: policy exceptions removed (absent locally)`);
      }
    } else {
      log(`ci host ${host.name}: policy exceptions sync ${res.status}: ${res.error}`);
    }
    return res;
  };
}

/**
 * Coalesced background sync scheduler for UI toggles: serializes sync passes so rapid toggles
 * never race out-of-order and always converge all configured remote CI hosts to the latest file.
 */
export function createRemoteExceptionsSyncScheduler(
  options: {
    readonly ciHostsPath?: string | undefined;
    readonly homeDir?: string | undefined;
    readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
    readonly runRemote?: RemoteCommandRunner | undefined;
    readonly timeoutMs?: number | undefined;
    readonly onSyncComplete?:
      | ((
          results: ReadonlyArray<{
            readonly host: string;
            readonly result: RemoteExceptionsSyncResult;
          }>,
        ) => void)
      | undefined;
  } = {},
): RemoteExceptionsSyncScheduler {
  let pending = false;
  let closed = false;
  let activeRun: Promise<void> | null = null;

  const runPass = async (): Promise<void> => {
    const snapshot = readLocalExceptionsSnapshot({
      homeDir: options.homeDir,
      exceptionsPaths: options.exceptionsPaths,
    });
    const remoteHosts = readCiHostEntries({
      overridePath: options.ciHostsPath,
      homeDir: options.homeDir,
    }).filter((h) => h.ssh !== null);
    if (remoteHosts.length === 0) return;

    if (snapshot.kind === "refused") {
      const refused: RemoteExceptionsSyncResult = {
        ok: false,
        status: "local_refused",
        error: snapshot.error,
      };
      options.onSyncComplete?.(remoteHosts.map((h) => ({ host: h.name, result: refused })));
      return;
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_BG_SYNC_TIMEOUT_MS;
    const settled = await Promise.all(
      remoteHosts.map(async (host) => ({
        host: host.name,
        result: await syncSnapshotToRemoteHost(host, snapshot, {
          runRemote: options.runRemote,
          timeoutMs,
        }),
      })),
    );
    options.onSyncComplete?.(settled);
  };

  const drain = async (): Promise<void> => {
    try {
      for (;;) {
        if (!pending || closed) break;
        pending = false;
        await runPass();
      }
    } catch {
      // Background sync never throws unhandled rejections; ship-queue re-syncs before remote CI.
    } finally {
      activeRun = null;
      if (pending && !closed) {
        activeRun = drain();
      }
    }
  };

  return {
    schedule() {
      if (closed) return;
      pending = true;
      if (!activeRun) {
        activeRun = drain();
      }
    },
    async flush() {
      for (;;) {
        const run = activeRun;
        if (!run) break;
        await run;
      }
    },
    close() {
      closed = true;
      pending = false;
    },
  };
}
