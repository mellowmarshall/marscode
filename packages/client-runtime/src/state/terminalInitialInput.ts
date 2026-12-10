import {
  chunkTerminalWrite,
  type EnvironmentId,
  type TerminalWriteInput,
  type ThreadId,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";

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
  for (const chunk of chunkTerminalWrite(data)) {
    const result = await runAtomCommand(registry, write, {
      environmentId: target.environmentId,
      input: { threadId: target.threadId, terminalId: target.terminalId, data: chunk },
    });
    if (result._tag !== "Success") return;
  }
}
