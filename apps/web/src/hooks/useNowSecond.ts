import { secondTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";
import { visibleClock } from "../lib/visibleClock";

const NOOP_SUBSCRIBE = () => () => {};

/** Shared 1s live clock backed by `@t3tools/client-runtime/clock`; pass `false` to pause re-renders. */
export function useNowSecond(enabled = true): number {
  const clock = visibleClock(secondTick, useOwnerWindow());
  return useSyncExternalStore(
    enabled ? clock.subscribe : NOOP_SUBSCRIBE,
    clock.getSnapshot,
    clock.getSnapshot,
  );
}
