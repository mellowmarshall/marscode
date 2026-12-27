// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Exclusive PID-aware install lock file helper shared across bundled and source-built plugin CLI reconcilers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const LOCK_POLL_MS = 250;
const LOCK_MAX_ATTEMPTS = 240;
const EMPTY_LOCK_STALE_ATTEMPTS = 20;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function acquirePluginInstallLock(lockPath: string): Promise<() => void> {
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true });
  let emptySeen = 0;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      const fd = NodeFS.openSync(lockPath, "wx", 0o600);
      NodeFS.writeFileSync(fd, `${JSON.stringify({ pid: process.pid })}\n`);
      NodeFS.closeSync(fd);
      return () => {
        try {
          NodeFS.unlinkSync(lockPath);
        } catch {
          // Lock already removed.
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      try {
        const raw = NodeFS.readFileSync(lockPath, "utf8").trim();
        if (!raw) {
          emptySeen += 1;
          if (emptySeen >= EMPTY_LOCK_STALE_ATTEMPTS) {
            NodeFS.unlinkSync(lockPath);
            emptySeen = 0;
            continue;
          }
        } else {
          emptySeen = 0;
          const parsed = JSON.parse(raw) as { readonly pid?: unknown };
          if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
            NodeFS.unlinkSync(lockPath);
            continue;
          }
        }
      } catch {
        // Lock file may be mid-write or already removed.
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }
  throw new Error(`plugin-cli-sync: timed out waiting for lock ${lockPath}`);
}
