// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Native CI hosts check, toggle, and provision runner backed directly by `@t3tools/ship-queue`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  isSafeHostName,
  loadCiHostsManifest,
  readCiHostEntries,
  resolveCiHostsPath,
} from "@t3tools/ship-queue/ciHosts";
import { toolCatalogFingerprint } from "@t3tools/ship-queue/ciHostsCatalog";
import { resolveMarscodePrimary } from "@t3tools/ship-queue/ciHostSync";
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import {
  checkCiHosts,
  hostOffFilePath,
  setCiHostAvailability,
  type HostExecDeps,
} from "@t3tools/ship-queue/hostProbe";
import { provisionCiHost } from "@t3tools/ship-queue/hostProvision";
import { collectRepoToolRequirements } from "@t3tools/ship-queue/repoRequirements";
import {
  evaluateToolDrift,
  readCachedProbesByHost,
  type ToolDriftReport,
} from "@t3tools/ship-queue/toolDrift";
import {
  reconcileToolDrift,
  releaseInFlightHost,
  tryClaimInFlightHost,
  type ReconcileToolDriftResult,
} from "@t3tools/ship-queue/toolDriftReconcile";
import type { RootDriftApprovalFn } from "@t3tools/ship-queue/toolDriftRootApproval";

import { probesFromHostsReport } from "./FleetToolDriftAlerts.ts";
import type { CiHostManifestEntry, FleetHostsPanel, FleetHostsReport } from "./FleetTypes.ts";
import {
  atomicWriteJson,
  fileSignature,
  hostsDirProbeSignature,
  mergeHostReports,
  overlayReportOffStates,
  parseHostsReport,
  probeFileMtimeMs,
  reconcileHostsReport,
  rowTimestampMs,
} from "./NativeCiHostsReport.ts";

export function defaultT3StateDir(): string {
  const xdg = process.env.XDG_STATE_HOME?.trim();
  const base = xdg || NodePath.join(NodeOS.homedir(), ".local", "state");
  return NodePath.join(base, "t3code");
}

/** Reads CI host entries through the single canonical `@t3tools/ship-queue/ciHosts` loader. */
export function readCiHostsManifest(overridePath?: string): ReadonlyArray<CiHostManifestEntry> {
  return readCiHostEntries({ overridePath }).map((entry) => ({
    name: entry.name,
    ssh: entry.ssh,
    ...(entry.note !== undefined ? { note: entry.note } : {}),
    ...(entry.data_root ? { data_root: entry.data_root } : {}),
    ...(entry.on ? { on: entry.on } : {}),
    ...(entry.role ? { role: entry.role } : {}),
  }));
}

export class NativeCiHosts {
  private readonly stateFile: string;
  private readonly queueRoot: string;
  private readonly manifestPath: string | undefined;
  private readonly marscodeRoot: string | null | undefined;
  private readonly hostExecDeps: HostExecDeps | undefined;
  private readonly repoDirs:
    | ReadonlyArray<{ readonly repo?: string | undefined; readonly primary: string }>
    | undefined;

  private report: FleetHostsReport | null = null;
  private lastStateFileSig = "";
  private running = "";
  private lastError = "";
  private panelCache: {
    readonly key: string;
    readonly source: FleetHostsReport | null;
    readonly report: FleetHostsReport | null;
  } | null = null;
  private toolDriftCache: {
    readonly atMs: number;
    readonly key: string;
    readonly source: FleetHostsReport | null;
    readonly report: ToolDriftReport | null;
  } | null = null;

  constructor(options?: {
    readonly stateFile?: string | undefined;
    readonly queueRoot?: string | undefined;
    readonly manifestPath?: string | undefined;
    readonly marscodeRoot?: string | null | undefined;
    readonly hostExecDeps?: HostExecDeps | undefined;
    readonly repoDirs?:
      | ReadonlyArray<{ readonly repo?: string | undefined; readonly primary: string }>
      | undefined;
  }) {
    this.stateFile = options?.stateFile ?? NodePath.join(defaultT3StateDir(), "hosts-check.json");
    this.queueRoot = options?.queueRoot ?? resolveQueueRoot(process.env);
    this.manifestPath = options?.manifestPath;
    this.marscodeRoot = options?.marscodeRoot;
    this.hostExecDeps = options?.hostExecDeps;
    this.repoDirs = options?.repoDirs;
    this.loadInitialReport();
  }

  private resolvedMarscodeRoot(): string | null | undefined {
    if (this.marscodeRoot !== undefined) return this.marscodeRoot;
    return process.env.MARSCODE_ROOT?.trim() || undefined;
  }

  private currentCatalogFingerprint(): string {
    return toolCatalogFingerprint({
      marscodeRoot: this.resolvedMarscodeRoot(),
      homeDir: this.hostExecDeps?.homeDir,
    });
  }

  private loadInitialReport(): void {
    this.lastStateFileSig = fileSignature(this.stateFile);
    try {
      const parsed = parseHostsReport(NodeFS.readFileSync(this.stateFile, "utf8"));
      this.report = parsed;
    } catch {
      this.report = null;
    }
  }

  private syncStateFileIfChanged(): string {
    const sig = fileSignature(this.stateFile);
    if (sig !== this.lastStateFileSig) {
      this.loadInitialReport();
    }
    return sig;
  }

  getPanel(): FleetHostsPanel {
    return {
      report: this.reportWithManifestHosts(),
      ...(this.running ? { running: this.running } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  /**
   * Reconciles persisted `hosts-check.json` with live `ci-hosts.json`, live `.off` markers, and
   * fresher `.probe` files on disk. Cached until any of those file signatures change.
   */
  private reportWithManifestHosts(): FleetHostsReport | null {
    const stateSig = this.syncStateFileIfChanged();
    const manifestFile = this.manifestPath?.trim() || resolveCiHostsPath();
    const hostsDir = NodePath.dirname(hostOffFilePath(this.queueRoot, "_"));
    const catalogFp = this.currentCatalogFingerprint();
    const key = `${stateSig}|${manifestFile ?? ""}|${fileSignature(manifestFile)}|${fileSignature(hostsDir)}|${hostsDirProbeSignature(hostsDir)}|${catalogFp}`;
    const cached = this.panelCache;
    if (cached && cached.key === key && cached.source === this.report) return cached.report;
    const report = reconcileHostsReport({
      queueRoot: this.queueRoot,
      manifestFile: manifestFile ?? undefined,
      marscodeRoot: this.resolvedMarscodeRoot(),
      homeDir: this.hostExecDeps?.homeDir,
      report: this.report,
    });
    this.panelCache = { key, source: this.report, report };
    return report;
  }

  private knownHostNames(): ReadonlySet<string> {
    const names = new Set<string>();
    for (const h of readCiHostsManifest(this.manifestPath)) names.add(h.name);
    for (const h of this.report?.hosts ?? []) {
      if (typeof h.name === "string" && h.name) names.add(h.name);
    }
    return names;
  }

  async check(
    host?: string,
    onChanged?: () => void,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    const targetHost = host?.trim() ?? "";
    if (targetHost && !isSafeHostName(targetHost)) {
      return { ok: false, message: `Invalid host name: ${targetHost}` };
    }
    if (this.running) {
      return { ok: false, message: "A hosts check or provision is already running" };
    }
    this.running = targetHost ? `check ${targetHost}` : "check";
    onChanged?.();
    try {
      return await this.runCheckInternal(targetHost);
    } finally {
      this.running = "";
      onChanged?.();
    }
  }

  private async runCheckInternal(
    targetHost: string,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    const res = await checkCiHosts({
      queueRoot: this.queueRoot,
      manifestPath: this.manifestPath,
      marscodeRoot: this.resolvedMarscodeRoot(),
      targetHost: targetHost || undefined,
      deps: this.hostExecDeps,
    });
    if (!res.ok || !res.report) {
      this.lastError = `hosts check: ${res.error ?? "failed"}`;
      return { ok: false, message: this.lastError };
    }
    const reportFp = res.report.catalog_fingerprint;
    const stampedHosts = (
      res.report.hosts as unknown as ReadonlyArray<Record<string, unknown>>
    ).map((row) =>
      reportFp && !row.catalog_fingerprint ? { ...row, catalog_fingerprint: reportFp } : row,
    );
    const wireReport: FleetHostsReport = {
      schema: 1,
      at: res.report.at,
      ...(res.report.manifest ? { manifest: res.report.manifest } : {}),
      ...(reportFp ? { catalog_fingerprint: reportFp } : {}),
      hosts: stampedHosts,
      settings: res.report.settings,
    };
    const merged =
      targetHost && this.report ? mergeHostReports(this.report, wireReport) : wireReport;
    const finalRep = overlayReportOffStates(this.queueRoot, merged);
    this.report = finalRep;
    this.panelCache = null;
    this.toolDriftCache = null;
    this.lastError = "";
    atomicWriteJson(this.stateFile, finalRep);
    this.lastStateFileSig = fileSignature(this.stateFile);
    return {
      ok: true,
      message: targetHost ? `Checked ${targetHost}` : "Checked all hosts",
    };
  }

  async setCi(
    host: string,
    enabled: boolean,
    onChanged?: () => void,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    const targetHost = host.trim();
    if (!isSafeHostName(targetHost)) {
      return { ok: false, message: `Invalid host name: ${targetHost}` };
    }
    const known = this.knownHostNames();
    if (known.size > 0 && !known.has(targetHost)) {
      return { ok: false, message: `${targetHost} is not a known CI host` };
    }
    const reason = "turned off in T3 Code";
    const nowIso = new Date().toISOString();
    const res = setCiHostAvailability({
      queueRoot: this.queueRoot,
      hostName: targetHost,
      enabled,
      reason,
      actor: "t3code",
      manifestPath: this.manifestPath,
      nowIso: () => nowIso,
    });
    if (!res.ok) return { ok: false, message: res.message };

    this.syncStateFileIfChanged();
    this.panelCache = null;
    this.toolDriftCache = null;
    if (this.report) {
      this.report = overlayReportOffStates(this.queueRoot, this.report);
      atomicWriteJson(this.stateFile, this.report);
      this.lastStateFileSig = fileSignature(this.stateFile);
    }
    onChanged?.();
    return { ok: true, message: res.message };
  }

  async provision(
    host: string,
    onProgress?: (line: string) => void,
    onChanged?: () => void,
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    const targetHost = host.trim();
    if (!isSafeHostName(targetHost)) {
      return { ok: false, message: `Invalid host name: ${targetHost}` };
    }
    if (this.running) {
      return { ok: false, message: "A hosts check or provision is already running" };
    }
    if (!tryClaimInFlightHost(this.queueRoot, targetHost)) {
      return {
        ok: false,
        message: `A provision or drift reconciliation is already running for ${targetHost}`,
      };
    }
    this.running = `provision ${targetHost}`;
    onChanged?.();
    try {
      const explicitMarscodeRoot =
        this.marscodeRoot !== undefined
          ? (this.marscodeRoot ?? undefined)
          : process.env.MARSCODE_ROOT?.trim() || undefined;
      const marscodeRoot =
        explicitMarscodeRoot ??
        (this.marscodeRoot === null
          ? undefined
          : (resolveMarscodePrimary(process.env, this.hostExecDeps?.homeDir) ?? undefined));
      const provRes = await provisionCiHost({
        queueRoot: this.queueRoot,
        hostName: targetHost,
        manifestPath: this.manifestPath,
        marscodeRoot,
        ...(explicitMarscodeRoot ? {} : { syncPayloadIfStale: true }),
        onProgress,
        deps: this.hostExecDeps,
      });
      await this.runCheckInternal(targetHost);
      return provRes;
    } finally {
      releaseInFlightHost(this.queueRoot, targetHost);
      this.running = "";
      onChanged?.();
    }
  }

  /**
   * Computes a fresh eligible-host tool-drift report using hot-reloaded `ci-hosts.json`,
   * cached `<queueRoot>/hosts/*.probe` inventories (falling back to `hosts-check.json`),
   * and freshly read repository tool declarations. Cached briefly while manifest and hosts
   * directory signatures stay unchanged to avoid repeated sync disk reads on 5s ticks.
   */
  getToolDriftReport(nowIso?: string): ToolDriftReport | null {
    const stateSig = this.syncStateFileIfChanged();
    const manifestFile = this.manifestPath?.trim() || resolveCiHostsPath();
    const hostsDir = NodePath.dirname(hostOffFilePath(this.queueRoot, "_"));
    const catalogFp = this.currentCatalogFingerprint();
    const key = `${stateSig}|${manifestFile ?? ""}|${fileSignature(manifestFile)}|${fileSignature(hostsDir)}|${hostsDirProbeSignature(hostsDir)}|${catalogFp}`;
    const nowMs = Date.now();
    const cached = this.toolDriftCache;
    if (
      cached &&
      cached.key === key &&
      cached.source === this.report &&
      nowMs - cached.atMs < 15_000
    ) {
      return cached.report;
    }
    const loaded = loadCiHostsManifest({
      overridePath: this.manifestPath,
      marscodeRoot: this.resolvedMarscodeRoot(),
      homeDir: this.hostExecDeps?.homeDir,
    });
    if (!loaded.ok || !loaded.manifest) {
      this.toolDriftCache = { atMs: nowMs, key, source: this.report, report: null };
      return null;
    }
    const cachedProbes = readCachedProbesByHost(this.queueRoot, loaded.manifest);
    const reportProbes = probesFromHostsReport(this.report);
    const reportedByName = new Map<string, Record<string, unknown>>();
    for (const row of this.report?.hosts ?? []) {
      if (typeof row.name === "string" && row.name) reportedByName.set(row.name, row);
    }
    const mergedProbes: Record<string, Readonly<Record<string, string>> | null> = {};
    let anyProbe = false;
    let anyCatalogStale = false;
    for (const host of loaded.manifest.hosts) {
      const reportRow = reportedByName.get(host.name);
      const reportAtMs = reportRow ? rowTimestampMs(reportRow, this.report?.at) : Number.NaN;
      const probeMtime = probeFileMtimeMs(this.queueRoot, host.name);
      const reportOverridesOlderProbe =
        reportRow?.reached === false &&
        Number.isFinite(reportAtMs) &&
        (probeMtime === null || probeMtime <= reportAtMs);
      const probe = reportOverridesOlderProbe
        ? null
        : (cachedProbes[host.name] ?? reportProbes[host.name] ?? null);
      mergedProbes[host.name] = probe;
      if (probe) {
        anyProbe = true;
        if (loaded.catalogFingerprint && probe.__catalog_fp !== loaded.catalogFingerprint) {
          anyCatalogStale = true;
        }
      }
    }
    if (!anyProbe) {
      this.toolDriftCache = { atMs: nowMs, key, source: this.report, report: null };
      return null;
    }
    const repos = collectRepoToolRequirements({
      queueRoot: this.queueRoot,
      extraRepoDirs: this.repoDirs,
    });
    const evaluated = evaluateToolDrift({
      queueRoot: this.queueRoot,
      manifest: loaded.manifest,
      probesByHost: mergedProbes,
      repos,
      at: nowIso ?? this.hostExecDeps?.nowIso?.() ?? this.report?.at ?? new Date().toISOString(),
    });
    const report = anyCatalogStale ? { ...evaluated, catalogStale: true } : evaluated;
    this.toolDriftCache = { atMs: nowMs, key, source: this.report, report };
    return report;
  }

  /** Bounded non-root convergence pass reusing `hostProvision.ts` with per-host backoff and dedup. */
  async reconcileToolDrift(options?: {
    readonly force?: boolean | undefined;
    readonly requestRootApproval?: RootDriftApprovalFn | undefined;
    readonly onProgress?: ((line: string) => void) | undefined;
    readonly onChanged?: (() => void) | undefined;
  }): Promise<ReconcileToolDriftResult> {
    this.toolDriftCache = null;
    const res = await reconcileToolDrift({
      queueRoot: this.queueRoot,
      manifestPath: this.manifestPath,
      marscodeRoot: this.resolvedMarscodeRoot(),
      extraRepoDirs: this.repoDirs,
      force: options?.force,
      ...(options?.requestRootApproval ? { requestRootApproval: options.requestRootApproval } : {}),
      onProgress: options?.onProgress,
      deps: this.hostExecDeps,
    });
    if (res.provisioned.length > 0 && !this.running) {
      this.running = "check";
      try {
        await this.runCheckInternal("");
      } finally {
        this.running = "";
      }
      options?.onChanged?.();
    }
    return res;
  }
}
