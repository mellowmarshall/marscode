import type { FleetAlertItem, FleetNodeState } from "./FleetTypes.ts";

const DISK_SOURCE = "Disk";
const DISK_LOW_FREE_RATIO = 0.1;
const DISK_MAX_AGE_MS = 120_000;

export function buildDiskAlerts(
  nodes: Readonly<Record<string, FleetNodeState>> | undefined,
  nowMs?: number,
): ReadonlyArray<FleetAlertItem> {
  if (!nodes) return [];
  const items: FleetAlertItem[] = [];
  let checked = 0;
  for (const name of Object.keys(nodes).toSorted()) {
    const node = nodes[name];
    if (!node || node.status === "offline") continue;
    if (nowMs !== undefined && node.host.ts) {
      const sampleMs = Date.parse(node.host.ts);
      if (Number.isFinite(sampleMs) && nowMs - sampleMs > DISK_MAX_AGE_MS) continue;
    }
    for (const disk of node.host.disks) {
      if (!Number.isFinite(disk.total) || disk.total <= 0) continue;
      if (!Number.isFinite(disk.used) || disk.used < 0) continue;
      checked += 1;
      const freeRatio = Math.max(0, disk.total - disk.used) / disk.total;
      if (freeRatio < DISK_LOW_FREE_RATIO) {
        const freePct = (Math.floor(freeRatio * 1000) / 10).toFixed(1);
        const target = disk.mount || disk.label || "disk";
        items.push({
          source: DISK_SOURCE,
          name: `low disk: ${name} (${target})`,
          state: "firing",
          since: node.host.ts,
          detail: `${freePct}% free (alert threshold <10%; routing continues)`,
        });
      }
    }
  }
  if (items.length === 0 && checked > 0) {
    return [
      {
        source: DISK_SOURCE,
        name: "Host disks",
        state: "ok",
        detail: `${checked} disks have >=10% free`,
      },
    ];
  }
  return items;
}
