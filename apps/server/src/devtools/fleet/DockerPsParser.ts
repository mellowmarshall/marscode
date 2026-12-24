import type { FleetServerItem, FleetServerPort } from "./FleetTypes.ts";

export function parseSizeBytes(raw: string): number {
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([KMGTPE]?i?B)\s*$/i.exec(raw);
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return 0;
  const unit = (m[2] ?? "B").toLowerCase();
  const table: Record<string, number> = {
    b: 1,
    kb: 1e3,
    kib: 1024,
    mb: 1e6,
    mib: 1024 ** 2,
    gb: 1e9,
    gib: 1024 ** 3,
    tb: 1e12,
    tib: 1024 ** 4,
  };
  return Math.round(val * (table[unit] ?? 1));
}

function normalizeDockerPortHostUrl(host: string, hostPort: number): string | null {
  if (
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "[::]" ||
    host === "::" ||
    host === "localhost"
  ) {
    return `http://127.0.0.1:${hostPort}`;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return host.split(".").every((octet) => Number(octet) <= 255)
      ? `http://${host}:${hostPort}`
      : null;
  }
  if (/^\[[0-9a-fA-F:]+\]$/.test(host)) {
    return `http://${host}:${hostPort}`;
  }
  return null;
}

export function parseDockerPorts(raw: string): ReadonlyArray<FleetServerPort> {
  const seen = new Set<number>();
  const out: FleetServerPort[] = [];
  for (const part of raw.split(",")) {
    const m =
      /(?:^|[\s,])(127\.0\.0\.1|0\.0\.0\.0|\[::\]|::|localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]):(\d+)->(\d+)\/(tcp|udp)/.exec(
        part.trim(),
      );
    if (!m || m[4] !== "tcp") continue;
    const hostPort = Number(m[2]);
    const targetPort = Number(m[3]);
    const url = normalizeDockerPortHostUrl(m[1] ?? "", hostPort);
    if (!url || !Number.isInteger(hostPort) || hostPort <= 0 || seen.has(hostPort)) continue;
    seen.add(hostPort);
    out.push({
      port: hostPort,
      ...(Number.isInteger(targetPort) && targetPort > 0 ? { to: targetPort } : {}),
      proto: "http",
      url,
    });
  }
  return out;
}

function parseDockerStatusUptime(status: string): number | undefined {
  const m = /^Up\s+(?:About\s+)?(?:an?|\d+)\s+(second|minute|hour|day|week|month)/i.exec(
    status.trim(),
  );
  if (!m) return undefined;
  const numMatch = /\d+/.exec(m[0]);
  const n = numMatch ? Number(numMatch[0]) : 1;
  const unit = (m[1] ?? "").toLowerCase();
  const mult: Record<string, number> = {
    second: 1,
    minute: 60,
    hour: 3_600,
    day: 86_400,
    week: 604_800,
    month: 2_592_000,
  };
  return n * (mult[unit] ?? 1);
}

export function hasRunningDockerContainer(psStdout: string): boolean {
  return (
    psStdout.length > 0 && psStdout.split("\n").some((line) => line.split("\t")[2] === "running")
  );
}

export function parseDockerPsLines(
  psOutput: string,
  statsById: ReadonlyMap<string, { readonly cpuPct: number; readonly memBytes: number }>,
): ReadonlyArray<FleetServerItem> {
  const out: FleetServerItem[] = [];
  for (const line of psOutput.split("\n")) {
    if (!line.trim()) continue;
    const cols = line.split("\t");
    if (cols.length < 5) continue;
    const [
      id = "",
      name = "",
      rawState = "",
      status = "",
      image = "",
      composeProject = "",
      composeService = "",
      composeOneoff = "",
      workingDir = "",
      portsRaw = "",
    ] = cols;
    if (composeOneoff.toLowerCase() === "true") continue;
    const cleanName = name.replace(/^\//, "").trim();
    if (!cleanName) continue;
    const stateLower = rawState.trim().toLowerCase();
    const state = stateLower === "running" ? "up" : "stopped";
    const ports = parseDockerPorts(portsRaw);
    const primary = ports[0];
    const stat = statsById.get(id.trim()) ?? statsById.get(id.trim().slice(0, 12));
    const uptimeS = state === "up" ? parseDockerStatusUptime(status) : undefined;
    out.push({
      id: composeProject && composeService ? `${composeProject}/${composeService}` : cleanName,
      ...(composeProject ? { project: composeProject } : {}),
      service: composeService || cleanName,
      kind: composeProject ? "compose" : "container",
      ...(primary?.url ? { url: primary.url } : {}),
      ...(primary ? { port: primary.port } : {}),
      ...(ports.length > 0 ? { ports } : {}),
      state,
      managed: true,
      container: cleanName,
      ...(image ? { image } : {}),
      ...(workingDir ? { cwd: workingDir } : {}),
      ...(state === "up" && stat ? { cpu_pct: stat.cpuPct, mem_bytes: stat.memBytes } : {}),
      ...(uptimeS !== undefined ? { uptime_s: uptimeS } : {}),
      can_start: state !== "up",
      can_stop: state === "up",
    });
  }
  return out;
}

export interface DockerContainerStat {
  readonly cpuPct: number;
  readonly memBytes: number;
}

export function parseDockerStatsLines(output: string): ReadonlyMap<string, DockerContainerStat> {
  const map = new Map<string, DockerContainerStat>();
  for (const line of output.split("\n")) {
    const cols = line.split("\t");
    if (cols.length < 3) continue;
    const [id, cpuRaw, memRaw] = cols;
    const cleanId = id?.trim() ?? "";
    if (!cleanId) continue;
    const cpuPct = Number((cpuRaw ?? "").replace("%", "").trim());
    const memUsedRaw = (memRaw ?? "").split("/")[0]?.trim() ?? "";
    map.set(cleanId, {
      cpuPct: Number.isFinite(cpuPct) ? Math.round(cpuPct * 10) / 10 : 0,
      memBytes: parseSizeBytes(memUsedRaw),
    });
  }
  return map;
}

export function parseSsListeners(output: string): ReadonlyArray<{
  readonly port: number;
  readonly pid: number;
  readonly procName: string;
}> {
  const out: Array<{ readonly port: number; readonly pid: number; readonly procName: string }> = [];
  const seen = new Set<string>();
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    const localAddr = cols[3] ?? "";
    const portMatch = /:(\d+)$/.exec(localAddr);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
    const procMatch = /users:\(\("([^"]+)",pid=(\d+)/.exec(trimmed);
    if (!procMatch) continue;
    const procName = procMatch[1] ?? "";
    const pid = Number(procMatch[2]);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    const key = `${pid}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ port, pid, procName });
  }
  return out;
}

/** Parses `lsof -nP -a -u <uid> -iTCP -sTCP:LISTEN -F pcn` output on macOS. */
export function parseLsofListeners(output: string): ReadonlyArray<{
  readonly port: number;
  readonly pid: number;
  readonly procName: string;
}> {
  const out: Array<{ readonly port: number; readonly pid: number; readonly procName: string }> = [];
  const seen = new Set<string>();
  let pid = 0;
  let procName = "";
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      const parsed = Number(value);
      pid = Number.isInteger(parsed) && parsed > 1 ? parsed : 0;
      procName = "";
      continue;
    }
    if (tag === "c") {
      procName = value.trim();
      continue;
    }
    if (tag !== "n" || pid <= 1 || !procName) continue;
    const portMatch = /:(\d+)$/.exec(value.trim());
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
    const key = `${pid}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ port, pid, procName });
  }
  return out;
}
