// oxlint-disable effecttsgo/node-builtin-import -- Atomic per-host route assignment sequence ledger used by CI router LRU tie-breaking.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function readLastAssigned(queueRoot: string): {
  readonly seq: number;
  readonly hosts: Readonly<Record<string, number>>;
} {
  const ledgerPath = NodePath.join(queueRoot, "last_assigned.json");
  if (!NodeFS.existsSync(ledgerPath)) return { seq: 0, hosts: {} };
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(ledgerPath, "utf8")) as Record<string, unknown>;
    const seq = typeof parsed.seq === "number" && Number.isInteger(parsed.seq) ? parsed.seq : 0;
    const rawHosts =
      parsed.hosts && typeof parsed.hosts === "object" && !Array.isArray(parsed.hosts)
        ? (parsed.hosts as Record<string, unknown>)
        : {};
    const hosts: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawHosts)) {
      if (typeof v === "number" && Number.isInteger(v)) hosts[k] = v;
    }
    return { seq, hosts };
  } catch {
    return { seq: 0, hosts: {} };
  }
}

export function recordLastAssigned(queueRoot: string, hostName: string): void {
  NodeFS.mkdirSync(queueRoot, { recursive: true });
  const prev = readLastAssigned(queueRoot);
  const nextSeq = prev.seq + 1;
  const nextHosts = { ...prev.hosts, [hostName]: nextSeq };
  const ledgerPath = NodePath.join(queueRoot, "last_assigned.json");
  const tmp = `${ledgerPath}.tmp.${process.pid}`;
  NodeFS.writeFileSync(tmp, JSON.stringify({ seq: nextSeq, hosts: nextHosts }), "utf8");
  NodeFS.renameSync(tmp, ledgerPath);
}
