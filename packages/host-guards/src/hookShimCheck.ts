// oxlint-disable effecttsgo/node-builtin-import -- Verifies whether a PATH-resolved binary is an installed MarsCode host-guard shim before deferring hook grant consumption.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const SHIM_MARKER_RE = /\b(?:marscode-host-guard|HOST_GUARD=|SHIM_DEPTH=)/;
const MAX_SHIM_PROBE_BYTES = 4096;

const SHIMMED_HOOK_PROGRAMS: ReadonlySet<string> = new Set([
  "git",
  "gh",
  "fly",
  "flyctl",
  "doppler",
  "pnpm",
  "npm",
  "yarn",
  "bun",
  "pip",
  "pip3",
  "vp",
  "docker",
  "python3",
  "uv",
]);

function isExecutableRegularFile(filePath: string): boolean {
  try {
    const st = NodeFS.statSync(filePath);
    if (!st.isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readHeaderText(filePath: string): string {
  let fd: number | null = null;
  try {
    fd = NodeFS.openSync(filePath, "r");
    const buf = Buffer.alloc(MAX_SHIM_PROBE_BYTES);
    const read = NodeFS.readSync(fd, buf, 0, buf.length, 0);
    if (read <= 0) return "";
    const slice = buf.subarray(0, read);
    if (slice.includes(0)) return "";
    return slice.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Returns `true` ONLY when `program` is a shimmed CLI, was invoked bare (no `/`), and the first
 * executable matching `program` on `env.PATH` is verified on disk to be a MarsCode guard shim.
 * Never returns `true` for unshimmed CLIs (`eas`, `glab`, `tea`) or direct-path invocations.
 */
export function isPathShimInstalled(
  word0: string,
  program: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!word0 || word0.includes("/")) return false;
  if (!SHIMMED_HOOK_PROGRAMS.has(program)) return false;
  const rawPath = env.PATH ?? "";
  if (!rawPath) return false;
  for (const dir of rawPath.split(NodePath.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed || !NodePath.isAbsolute(trimmed)) continue;
    const candidate = NodePath.join(trimmed, program);
    if (!isExecutableRegularFile(candidate)) continue;
    return SHIM_MARKER_RE.test(readHeaderText(candidate));
  }
  return false;
}
