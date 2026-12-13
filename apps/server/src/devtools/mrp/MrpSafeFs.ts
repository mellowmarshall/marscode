// oxlint-disable effecttsgo/node-builtin-import -- Symlink-safe, size-bounded reads of MRP run sidecars and card JSON files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const MRP_SAFE_OPEN_FLAGS =
  NodeFS.constants.O_RDONLY |
  (NodeFS.constants.O_NOFOLLOW ?? 0) |
  (NodeFS.constants.O_NONBLOCK ?? 0);

const MRP_MAX_SIDECAR_BYTES = 256 * 1024;

export function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${NodePath.sep}`);
}

export async function realDirectory(path: string): Promise<string | null> {
  try {
    const real = await NodeFS.promises.realpath(path);
    const stat = await NodeFS.promises.stat(real);
    return stat.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export interface SafeJsonRead {
  readonly value: unknown;
  readonly mtimeMs: number;
  readonly size: number;
}

/**
 * Reads and parses one regular JSON file opened with `O_NOFOLLOW`. When `withinReal` is given,
 * the file's real path must stay inside it. Returns null on symlinks, oversize files, or bad JSON.
 */
export async function readSafeJson(
  path: string,
  options: { readonly maxBytes?: number; readonly withinReal?: string } = {},
): Promise<SafeJsonRead | null> {
  const maxBytes = options.maxBytes ?? MRP_MAX_SIDECAR_BYTES;
  let handle: NodeFS.promises.FileHandle | null = null;
  try {
    if (options.withinReal !== undefined) {
      const real = await NodeFS.promises.realpath(path);
      if (real !== path || !isInside(real, options.withinReal)) return null;
    }
    handle = await NodeFS.promises.open(path, MRP_SAFE_OPEN_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(stat.size);
    const { bytesRead } = await handle.read(buf, 0, stat.size, 0);
    return {
      value: JSON.parse(buf.toString("utf8", 0, bytesRead)) as unknown,
      mtimeMs: stat.mtimeMs,
      size: bytesRead,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
