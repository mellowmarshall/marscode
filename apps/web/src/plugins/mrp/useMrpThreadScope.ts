/** Effect-Atom hook resolving a thread's MRP run-hint layer across its parent lineage. */
import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import {
  collectLineageMrpTargetLayers,
  mrpParentThreadId,
  mrpTargetLayersEqual,
  type MrpThreadTargetLayer,
} from "./mrpThreadScope";

const EMPTY_LAYERS: ReadonlyArray<MrpThreadTargetLayer> = Object.freeze([]);
const EMPTY_LAYERS_ATOM = Atom.make(EMPTY_LAYERS).pipe(Atom.withLabel("mrp-thread-targets:empty"));

const threadTargetLayersAtomFamily = Atom.family((key: string) => {
  const startRef = parseThreadKey(key);
  let previous: ReadonlyArray<MrpThreadTargetLayer> = EMPTY_LAYERS;
  return Atom.make((get) => {
    const next = collectLineageMrpTargetLayers(startRef.threadId, (id) => {
      const ref = { environmentId: startRef.environmentId, threadId: id as ThreadId };
      // Read the cheap shell first; only read detail turnItems when the thread exists.
      const shell = get(environmentThreadShells.quietThreadShellAtom(ref))?.source ?? null;
      if (shell === null && id !== startRef.threadId) return null;
      const projection = get(environmentThreadDetails.quietThreadAtom(ref))?.projection ?? null;
      const meta = shell ?? projection?.thread ?? null;
      if (meta === null) return null;
      return {
        id,
        parentThreadId: mrpParentThreadId(meta),
        turnItems: projection?.turnItems ?? [],
      };
    });
    if (mrpTargetLayersEqual(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`mrp-thread-targets:${key}`));
});

export function useMrpThreadTargetLayers(
  environmentId: EnvironmentId,
  threadId: ThreadId | null | undefined,
): ReadonlyArray<MrpThreadTargetLayer> | null {
  const layers = useAtomValue(
    threadId
      ? threadTargetLayersAtomFamily(threadKey({ environmentId, threadId }))
      : EMPTY_LAYERS_ATOM,
  );
  return threadId ? layers : null;
}
