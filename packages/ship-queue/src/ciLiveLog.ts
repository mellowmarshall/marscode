// oxlint-disable effecttsgo/node-builtin-import -- Symlink/hardlink-safe live step log creation and head+tail bounded output retention.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { jobDir } from "./jobStore.ts";

export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

const OPEN_READ_SAFE =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

const OPEN_CREATE_SAFE =
  NodeFS.constants.O_WRONLY |
  NodeFS.constants.O_CREAT |
  NodeFS.constants.O_EXCL |
  (NodeFS.constants.O_NOFOLLOW ?? 0);

/** Live streaming output log inside `jobs/<id>/` so T3's CernoProcessBridge pairs it to `ship:<id>`. */
export function ciLiveLogPath(queueRoot: string, jobId: string): string {
  return NodePath.join(jobDir(queueRoot, jobId), "ci-live.log");
}

/** Removes a job's transient live step log once a CI or post-merge pass finishes. */
export function clearCiLiveLog(queueRoot: string, jobId: string): void {
  try {
    NodeFS.rmSync(ciLiveLogPath(queueRoot, jobId), { force: true });
  } catch {
    // ignore cleanup errors
  }
}

/**
 * Unlinks any prior file or symlink at `liveLogPath` without following it, then atomically creates
 * a fresh mode-0600 regular file (`O_CREAT | O_EXCL | O_NOFOLLOW`) and returns its open fd.
 */
export function createVerifiedLiveLogFd(liveLogPath: string): number {
  NodeFS.mkdirSync(NodePath.dirname(liveLogPath), { recursive: true, mode: 0o700 });
  NodeFS.rmSync(liveLogPath, { force: true });
  return NodeFS.openSync(liveLogPath, OPEN_CREATE_SAFE, 0o600);
}

function readRangeLoop(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = NodeFS.readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return buf.subarray(0, total);
}

/**
 * Reads a verified regular single-link live log (`O_NOFOLLOW`, `isFile()`, `nlink === 1`, matching
 * path dev/ino). Rejects symlinks or hardlinks by returning `""`. When larger than `maxBytes`,
 * retains both the head (25%) and the tail (75%) separated by a truncation marker so failure tails,
 * SSH errors, and closing `STAMP_PY` judge lines at EOF are never lost.
 */
export function readVerifiedBoundedLog(liveLogPath: string, maxBytes = MAX_OUTPUT_BYTES): string {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(liveLogPath, OPEN_READ_SAFE);
    const opened = NodeFS.fstatSync(fd);
    const atPath = NodeFS.lstatSync(liveLogPath);
    const verified =
      opened.isFile() &&
      opened.nlink === 1 &&
      atPath.isFile() &&
      atPath.nlink === 1 &&
      atPath.dev === opened.dev &&
      atPath.ino === opened.ino;
    if (!verified || opened.size <= 0) return "";
    const limit = Math.max(64, maxBytes);
    if (opened.size <= limit) {
      return readRangeLoop(fd, 0, opened.size).toString("utf8");
    }
    const headBytes = Math.max(16, Math.floor(limit / 4));
    const tailBytes = Math.max(16, limit - headBytes);
    const omitted = opened.size - headBytes - tailBytes;
    const head = readRangeLoop(fd, 0, headBytes).toString("utf8");
    const tail = readRangeLoop(fd, opened.size - tailBytes, tailBytes).toString("utf8");
    return `${head}\n... [truncated ${omitted} bytes] ...\n${tail}`;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Streaming collector that caps memory at `maxBytes` while preserving both the initial head (25%)
 * and the latest tail (75%) when a stream exceeds `maxBytes`.
 */
export class BoundedOutputCollector {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly headChunks: Buffer[] = [];
  private headBytes = 0;
  private readonly tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;

  constructor(maxBytes = MAX_OUTPUT_BYTES) {
    const limit = Math.max(64, maxBytes);
    this.headLimit = Math.max(16, Math.floor(limit / 4));
    this.tailLimit = Math.max(16, limit - this.headLimit);
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;
    let remaining = chunk;
    if (this.headBytes < this.headLimit) {
      const take = Math.min(this.headLimit - this.headBytes, remaining.length);
      this.headChunks.push(remaining.subarray(0, take));
      this.headBytes += take;
      remaining = remaining.subarray(take);
    }
    if (remaining.length === 0) return;
    if (remaining.length >= this.tailLimit) {
      this.tailChunks.length = 0;
      this.tailChunks.push(remaining.subarray(remaining.length - this.tailLimit));
      this.tailBytes = this.tailLimit;
      return;
    }
    this.tailChunks.push(remaining);
    this.tailBytes += remaining.length;
    while (this.tailBytes > this.tailLimit && this.tailChunks.length > 0) {
      const overflow = this.tailBytes - this.tailLimit;
      const first = this.tailChunks[0]!;
      if (first.length <= overflow) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(overflow);
        this.tailBytes -= overflow;
      }
    }
  }

  toString(): string {
    const head = Buffer.concat(this.headChunks, this.headBytes).toString("utf8");
    const tail = Buffer.concat(this.tailChunks, this.tailBytes).toString("utf8");
    const omitted = this.totalBytes - this.headBytes - this.tailBytes;
    if (omitted <= 0) return `${head}${tail}`;
    return `${head}\n... [truncated ${omitted} bytes] ...\n${tail}`;
  }
}

export function verifiedLiveLogSize(liveLogPath: string): number {
  try {
    const st = NodeFS.lstatSync(liveLogPath);
    return st.isFile() && st.nlink === 1 ? st.size : 0;
  } catch {
    return 0;
  }
}
