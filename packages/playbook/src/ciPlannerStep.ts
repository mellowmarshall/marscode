// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Runs a repo's declared CI planner in a scrubbed, timed-out process group.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

const DEFAULT_LIMIT_SECONDS = 60;

/** Inherited names a declared command never sees: credentials and ways to borrow one. */
const SECRET_NAMES =
  /^(?:GH_|GITHUB_|GIT_ASKPASS|SSH_AUTH_SOCK|SSH_AGENT|DOPPLER_|OP_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|CLAUDE_|AWS_|AZURE_|FLY_|HCLOUD_|CLOUDFLARE_|NEON_|VERCEL_|UPSTASH_|NPM_TOKEN|NODE_AUTH_TOKEN|HOST_GUARD_OVERRIDE|SHIP_QUEUE_OVERRIDE|PGPASSFILE|PGSERVICE)|(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIALS?)(?:_|$)/i;

const SIGNALS = NodeOS.constants.signals as Readonly<Record<string, number>>;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const UTF8_LOSSY = new TextDecoder("utf-8", { fatal: false });

export interface PlannerStepResult {
  /** null when the command did not start, timed out, or exited 126/127. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly why: string | null;
}

function decodeOutput(bytes: Buffer): string {
  return UTF8_LOSSY.decode(bytes).replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function spawnFailure(root: string, cause: NodeJS.ErrnoException): string {
  const what = NodeFS.existsSync(root) ? "bash" : root;
  if (cause.code === "ENOENT") return `No such file or directory: ${JSON.stringify(what)}`;
  if (cause.code === "EACCES") return `Permission denied: ${JSON.stringify(what)}`;
  return cause.message;
}

function lastLine(text: string, fallback: string): string {
  const lines = text
    .split(/\r\n|\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? fallback;
}

/**
 * Run a repo-declared command through `bash -c` inside `root` with credentials scrubbed,
 * its own detached process group, optional stdin text, and a hard timeout.
 */
export function runPlannerStep(
  baseEnv: NodeJS.ProcessEnv,
  root: string,
  command: string,
  options: { readonly input?: string; readonly limitSeconds?: number } = {},
): Promise<PlannerStepResult> {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(baseEnv).filter(([k]) => !SECRET_NAMES.test(k)),
  );
  const limit = Math.max(1, options.limitSeconds ?? DEFAULT_LIMIT_SECONDS);
  return new Promise((done) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.spawn("bash", ["-c", command], {
        cwd: root,
        env,
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (cause) {
      done({
        code: null,
        stdout: "",
        stderr: "",
        why: `it could not start: ${spawnFailure(root, cause as NodeJS.ErrnoException)}`,
      });
      return;
    }
    // A command that closes stdin early is not an error.
    child.stdin?.on("error", () => {});
    if (options.input !== undefined) child.stdin?.end(options.input);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    child.stdout!.on("data", (chunk: Buffer) => {
      if (outBytes >= MAX_OUTPUT_BYTES) return;
      const slice =
        outBytes + chunk.length > MAX_OUTPUT_BYTES
          ? chunk.subarray(0, MAX_OUTPUT_BYTES - outBytes)
          : chunk;
      out.push(slice);
      outBytes += slice.length;
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (errBytes >= MAX_OUTPUT_BYTES) return;
      const slice =
        errBytes + chunk.length > MAX_OUTPUT_BYTES
          ? chunk.subarray(0, MAX_OUTPUT_BYTES - errBytes)
          : chunk;
      err.push(slice);
      errBytes += slice.length;
    });
    const timer = setTimeout(
      () => {
        timedOut = true;
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          // Process group already exited.
        }
      },
      Math.min(limit * 1000, MAX_TIMER_MS),
    );
    child.on("error", (cause) => {
      clearTimeout(timer);
      done({
        code: null,
        stdout: "",
        stderr: "",
        why: `it could not start: ${spawnFailure(root, cause)}`,
      });
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        done({ code: null, stdout: "", stderr: "", why: `it did not finish in ${limit} s` });
        return;
      }
      const stdout = decodeOutput(Buffer.concat(out));
      const stderr = decodeOutput(Buffer.concat(err));
      const code = status ?? -(SIGNALS[signal ?? ""] ?? 1);
      if (code === 126 || code === 127) {
        const tail = lastLine(stderr || stdout, `exit ${code}`);
        done({
          code: null,
          stdout,
          stderr,
          why: `it could not start: ${[...tail].slice(0, 200).join("")}`,
        });
        return;
      }
      done({ code, stdout, stderr, why: null });
    });
  });
}
