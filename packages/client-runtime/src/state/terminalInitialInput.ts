import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  chunkTerminalWrite,
  terminalWritePhase,
  type TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { type AtomCommand, runAtomCommand } from "./runtime.ts";

export interface TerminalInitialInputTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

/**
 * Splits launch initial input that exceeds `TERMINAL_WRITE_MAX_LENGTH` into
 * sequential `terminal.write` chunks, stopping if any chunk fails.
 */
export async function writeTerminalInitialInput(
  registry: AtomRegistry.AtomRegistry,
  write: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: TerminalWriteInput },
    unknown,
    unknown
  >,
  target: TerminalInitialInputTarget,
  data: string,
): Promise<void> {
  const { environmentId, threadId, terminalId } = target;
  const chunks = chunkTerminalWrite(data);
  for (const [index, chunk] of chunks.entries()) {
    const phase = terminalWritePhase(index, chunks.length);
    const result = await runAtomCommand(registry, write, {
      environmentId,
      input: { threadId, terminalId, data: chunk, ...(phase ? { plainWrite: phase } : {}) },
    });
    if (result._tag === "Success") continue;
    // A split write the server may have started must be closed, or later input waits behind it.
    if (phase) {
      void runAtomCommand(registry, write, {
        environmentId,
        input: { threadId, terminalId, data: "", plainWrite: "abort" },
      });
    }
    return;
  }
}
