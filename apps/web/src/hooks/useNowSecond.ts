import { secondTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

const NOOP_SUBSCRIBE = () => () => {};

/** Shared 1s live clock backed by `@t3tools/client-runtime/clock`; pass `false` to pause re-renders. */
export function useNowSecond(enabled = true): number {
  return useSyncExternalStore(
    enabled ? secondTick.subscribe : NOOP_SUBSCRIBE,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
}
