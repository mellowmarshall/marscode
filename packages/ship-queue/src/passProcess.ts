// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- A step a person or an agent watches: its output reaches them as it comes, and the run reads it after.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeStringDecoder from "node:string_decoder";

import type { ProcessRunner } from "./types.ts";

const TIMEOUT_EXIT_CODE = 124;
/** What the run keeps to read for its `pass-record:` lines; the caller still sees all of it. */
const MAX_KEPT_CHARS = 256 * 1024 * 1024;

export interface PassSink {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

/**
 * A `ProcessRunner` that streams. MERGE: stderr goes with stdout (`2>&1 | tee`), and the result's
 * stdout holds both in order. Stdin is the caller's own unless the input gives one.
 */
export function streamingRunner(sink: PassSink, merge: boolean): ProcessRunner {
  return (input) =>
    new Promise((resolve, reject) => {
      const child = NodeChildProcess.spawn(input.command, [...input.args], {
        cwd: input.cwd,
        env: input.replaceEnv ? { ...input.env } : { ...process.env, ...input.env },
        stdio: [input.stdin === undefined ? "inherit" : "pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const keep = (prev: string, text: string) =>
        prev.length < MAX_KEPT_CHARS ? prev + text : prev;
      const outDecoder = new NodeStringDecoder.StringDecoder("utf8");
      const errDecoder = new NodeStringDecoder.StringDecoder("utf8");
      const onOut = (text: string) => {
        if (!text) return;
        sink.out(text);
        out = keep(out, text);
      };
      const onErr = (text: string) => {
        if (!text) return;
        if (merge) return onOut(text);
        sink.err(text);
        err = keep(err, text);
      };
      let timedOut = false;
      const timer =
        input.timeoutMs !== undefined && input.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              child.kill("SIGTERM");
            }, input.timeoutMs)
          : null;
      timer?.unref();
      child.stdout?.on("data", (chunk: Buffer) => onOut(outDecoder.write(chunk)));
      child.stderr?.on("data", (chunk: Buffer) => onErr(errDecoder.write(chunk)));
      child.on("error", (error) => {
        if (timer) clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code, signal) => {
        if (timer) clearTimeout(timer);
        onOut(outDecoder.end());
        onErr(errDecoder.end());
        resolve({
          exitCode: timedOut
            ? TIMEOUT_EXIT_CODE
            : (code ?? (signal ? 128 + (NodeOS.constants.signals[signal] ?? 0) : 1)),
          stdout: out,
          stderr: err,
        });
      });
      if (child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(input.stdin ?? "");
      }
    });
}
