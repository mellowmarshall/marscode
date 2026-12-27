// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Persistence, file signatures, and live manifest/probe/.off reconciliation for NativeCiHosts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { loadCiHostsManifest, readCiHostEntries } from "@t3tools/ship-queue/ciHosts";
import {
  evaluateHostCheckEntry,
  hostProbeFilePath,
  readHostOffState,
  readProbeFile,
} from "@t3tools/ship-queue/hostProbe";

import type { FleetHostsReport } from "./FleetTypes.ts";

export function atomicWriteJson(filePath: string, value: unknown): void {
  try {
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    NodeFS.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    NodeFS.renameSync(tmp, filePath);
  } catch {
    // best-effort state cache write
  }
}

export function parseHostsReport(raw: string): FleetHostsReport | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || parsed.schema !== 1 || !Array.isArray(parsed.hosts)) return null;
    return {
      schema: 1,
      at: typeof parsed.at === "string" ? parsed.at : new Date().toISOString(),
      ...(typeof parsed.manifest === "string" ? { manifest: parsed.manifest } : {}),
      ...(typeof parsed.catalog_fingerprint === "string"
        ? { catalog_fingerprint: parsed.catalog_fingerprint }
        : {}),
      hosts: parsed.hosts.filter((h): h is Record<string, unknown> =>
        Boolean(h && typeof h === "object"),
      ),
      ...(Array.isArray(parsed.settings) ? { settings: parsed.settings } : {}),
    };
  } catch {
    return null;
  }
}

function rowCatalogFingerprint(
  row: Record<string, unknown> | undefined,
  reportFp: string | undefined,
): string | undefined {
  if (typeof row?.catalog_fingerprint === "string" && row.catalog_fingerprint.trim()) {
    return row.catalog_fingerprint.trim();
  }
  return reportFp;
}

function stampRowCatalogFingerprint(
  row: Record<string, unknown>,
  fp: string | undefined,
): Record<string, unknown> {
  if (!fp || (typeof row.catalog_fingerprint === "string" && row.catalog_fingerprint.trim())) {
    return row;
  }
  return { ...row, catalog_fingerprint: fp };
}

export function mergeHostReports(prev: FleetHostsReport, next: FleetHostsReport): FleetHostsReport {
  const mergedHosts = prev.hosts.map((row) =>
    stampRowCatalogFingerprint(row, prev.catalog_fingerprint),
  );
  for (const raw of next.hosts) {
    const name = typeof raw.name === "string" ? raw.name : "";
    if (!name) continue;
    const h = stampRowCatalogFingerprint(raw, next.catalog_fingerprint);
    const idx = mergedHosts.findIndex((old) => old.name === name);
    if (idx >= 0) mergedHosts[idx] = h;
    else mergedHosts.push(h);
  }
  const allCurrent =
    Boolean(next.catalog_fingerprint) &&
    mergedHosts.every(
      (row) => row.reached === false || row.catalog_fingerprint === next.catalog_fingerprint,
    );
  const topFp = allCurrent ? next.catalog_fingerprint : prev.catalog_fingerprint;
  return {
    ...prev,
    at: next.at,
    ...(topFp ? { catalog_fingerprint: topFp } : {}),
    hosts: mergedHosts,
  };
}

/** Changes when the file is rewritten, replaced, created or removed; one stat, no read. */
export function fileSignature(filePath: string | null): string {
  if (!filePath) return "none";
  try {
    const st = NodeFS.statSync(filePath, { throwIfNoEntry: false });
    return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : "missing";
  } catch {
    // An untraversable queue root must not break the whole Fleet snapshot.
    return "unreadable";
  }
}

export function hostsDirProbeSignature(hostsDir: string): string {
  try {
    const names = NodeFS.readdirSync(hostsDir).filter(
      (name) => name.endsWith(".probe") || name.endsWith(".off"),
    );
    names.sort();
    return names.map((name) => `${name}=${fileSignature(NodePath.join(hostsDir, name))}`).join(",");
  } catch {
    return "missing";
  }
}

export function probeFileMtimeMs(queueRoot: string, hostName: string): number | null {
  try {
    const st = NodeFS.statSync(hostProbeFilePath(queueRoot, hostName), { throwIfNoEntry: false });
    return st ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

export function rowTimestampMs(row: Record<string, unknown>, reportAt: string | undefined): number {
  const raw = typeof row.probed_at === "string" && row.probed_at ? row.probed_at : (reportAt ?? "");
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function overlayLiveOffOnRow(
  queueRoot: string,
  row: Record<string, unknown>,
  sshOverride?: string | null,
): Record<string, unknown> {
  const name = typeof row.name === "string" ? row.name : "";
  if (!name) return row;
  const off = readHostOffState(queueRoot, name);
  return {
    ...row,
    ...(sshOverride !== undefined ? { ssh: sshOverride } : {}),
    ci_off: off !== null,
    ci_off_at: off?.at || null,
    ci_off_by: off?.by || null,
    ci_off_reason: off?.reason || null,
  };
}

export function overlayReportOffStates(queueRoot: string, rep: FleetHostsReport): FleetHostsReport {
  return {
    ...rep,
    hosts: rep.hosts.map((row) => overlayLiveOffOnRow(queueRoot, row)),
  };
}

/**
 * Reconciles a persisted `hosts-check.json` report against the current `ci-hosts.json` manifest,
 * live `.off` markers, and fresher `<queueRoot>/hosts/<host>.probe` files on disk.
 */
export function reconcileHostsReport(input: {
  readonly queueRoot: string;
  readonly manifestFile: string | undefined;
  readonly marscodeRoot?: string | null | undefined;
  readonly homeDir?: string | undefined;
  readonly report: FleetHostsReport | null;
}): FleetHostsReport | null {
  const { queueRoot, manifestFile, report } = input;
  const loaded = loadCiHostsManifest({
    overridePath: manifestFile,
    marscodeRoot: input.marscodeRoot,
    homeDir: input.homeDir,
  });
  const manifestEntries =
    loaded.ok && loaded.manifest
      ? loaded.manifest.hosts
      : readCiHostEntries({ overridePath: manifestFile });
  const reportedByName = new Map<string, Record<string, unknown>>();
  for (const row of report?.hosts ?? []) {
    if (typeof row.name === "string" && row.name) reportedByName.set(row.name, row);
  }

  if (manifestEntries.length === 0) {
    if (loaded.ok && loaded.manifest) {
      return report ? { ...report, hosts: [] } : null;
    }
    return report ? overlayReportOffStates(queueRoot, report) : null;
  }

  const fullManifest = loaded.ok && loaded.manifest ? loaded.manifest : null;
  const hosts: Array<Record<string, unknown>> = [];
  let anyCatalogStale = false;
  for (const h of manifestEntries) {
    const existing = reportedByName.get(h.name);
    const off = readHostOffState(queueRoot, h.name);
    const probeMtime = probeFileMtimeMs(queueRoot, h.name);
    const existingMs = existing ? rowTimestampMs(existing, report?.at) : Number.NaN;
    const probe =
      fullManifest !== null && probeMtime !== null
        ? readProbeFile(hostProbeFilePath(queueRoot, h.name))
        : null;
    const probeCatalogChanged =
      Boolean(loaded.catalogFingerprint) &&
      probe !== null &&
      probe.__catalog_fp !== loaded.catalogFingerprint;
    const reportOverridesOlderProbe =
      existing?.reached === false &&
      Number.isFinite(existingMs) &&
      probeMtime !== null &&
      probeMtime <= existingMs;
    const existingRowFp = rowCatalogFingerprint(existing, report?.catalog_fingerprint);
    const existingRowCatalogChanged =
      Boolean(loaded.catalogFingerprint) && existingRowFp !== loaded.catalogFingerprint;
    const hasNewerProbe =
      fullManifest !== null &&
      probeMtime !== null &&
      probe !== null &&
      !reportOverridesOlderProbe &&
      (!existing ||
        !Number.isFinite(existingMs) ||
        probeMtime > existingMs ||
        loaded.catalogMtimeMs > existingMs ||
        existingRowCatalogChanged ||
        probeCatalogChanged);
    if (hasNewerProbe) {
      const { entry } = evaluateHostCheckEntry({
        host: h,
        manifest: fullManifest,
        probe,
        off,
        probedAt: new Date(probeMtime).toISOString(),
      });
      if (probeCatalogChanged) {
        anyCatalogStale = true;
        hosts.push({
          ...(entry as unknown as Record<string, unknown>),
          ...(probe.__catalog_fp ? { catalog_fingerprint: probe.__catalog_fp } : {}),
          catalog_stale: true,
        });
      } else {
        hosts.push({
          ...(entry as unknown as Record<string, unknown>),
          ...(loaded.catalogFingerprint ? { catalog_fingerprint: loaded.catalogFingerprint } : {}),
        });
      }
      continue;
    }
    if (existing) {
      const row = overlayLiveOffOnRow(queueRoot, existing, h.ssh);
      if (existingRowCatalogChanged && existing.reached !== false) {
        anyCatalogStale = true;
        hosts.push({
          ...row,
          ...(existingRowFp ? { catalog_fingerprint: existingRowFp } : {}),
          catalog_stale: true,
        });
      } else {
        hosts.push(row);
      }
      continue;
    }
    hosts.push({
      name: h.name,
      ssh: h.ssh,
      ci_off: off !== null,
      ci_off_at: off?.at || null,
      ci_off_by: off?.by || null,
      ci_off_reason: off?.reason || null,
    });
  }

  if (hosts.length === 0 && !report) return null;
  return {
    schema: 1,
    at: report?.at ?? "",
    ...(loaded.path
      ? { manifest: loaded.path }
      : report?.manifest
        ? { manifest: report.manifest }
        : {}),
    ...(loaded.catalogFingerprint && !anyCatalogStale
      ? { catalog_fingerprint: loaded.catalogFingerprint }
      : report?.catalog_fingerprint
        ? { catalog_fingerprint: report.catalog_fingerprint }
        : {}),
    ...(anyCatalogStale ? { catalog_stale: true } : {}),
    hosts,
    ...(report?.settings ? { settings: report.settings } : {}),
  };
}
