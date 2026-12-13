import type { OrchestrationV2AppThread, ShipQueueThreadHold } from "@t3tools/contracts";

export function withShipQueueHold(
  thread: OrchestrationV2AppThread,
  jobs: ReadonlyArray<ShipQueueThreadHold>,
): OrchestrationV2AppThread {
  const { shipQueueJobs: _previous, ...rest } = thread;
  return jobs.length === 0 ? rest : { ...rest, shipQueueJobs: [...jobs] };
}
