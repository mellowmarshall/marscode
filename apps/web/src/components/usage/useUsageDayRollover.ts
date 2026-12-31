import { makeWindow } from "@t3tools/shared/usageFormat";
import { useSyncExternalStore } from "react";
import type { UsageSummaryInput } from "@t3tools/contracts/usage";

function subscribe(notify: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    clearTimeout(timer);
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    timer = setTimeout(wake, Math.max(1, midnight.getTime() - now.getTime()));
  }
  function wake() {
    schedule();
    notify();
  }
  schedule();
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("focus", wake);
  return () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("focus", wake);
  };
}

const dayKey = (input: UsageSummaryInput) => input.timeZone + "/" + input.untilDay;
const today = () => dayKey(makeWindow(0));

export function useUsageDayRollover(current: UsageSummaryInput) {
  const day = useSyncExternalStore(subscribe, today);
  return current.resolution !== "hour" && dayKey(current) !== day;
}
