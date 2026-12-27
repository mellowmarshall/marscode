// oxlint-disable effecttsgo/node-builtin-import -- Shared per-section newest-write timestamp store and peer host-state report cache.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostStatePeerSummary,
  HostStateSectionTimestamps,
} from "@t3tools/contracts/hostState";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";

export type HostStateSyncSection = "providers" | "mcpServers" | "plugins";

export interface HostStateSectionDigests {
  readonly providers: string;
  readonly mcpServers: string;
  readonly plugins: string;
}

interface HostStateSectionInitialized {
  readonly providers: boolean;
  readonly mcpServers: boolean;
  readonly plugins: boolean;
}

interface PersistedHostStateSyncMeta {
  readonly schema: 1;
  readonly timestamps: HostStateSectionTimestamps;
  readonly digests: HostStateSectionDigests;
  readonly initialized: HostStateSectionInitialized;
}

export interface HostStatePeerReport {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: "ok" | "pending" | "error" | "unsupported";
  readonly lastSyncedAtMs: number | null;
  readonly lastError?: string | undefined;
  readonly summary?: HostStatePeerSummary | undefined;
}

const EMPTY_TIMESTAMPS: HostStateSectionTimestamps = {
  providers: 0,
  mcpServers: 0,
  plugins: 0,
  hostConfig: 0,
};

const EMPTY_DIGESTS: HostStateSectionDigests = {
  providers: "",
  mcpServers: "",
  plugins: "",
};

const EMPTY_INITIALIZED: HostStateSectionInitialized = {
  providers: false,
  mcpServers: false,
  plugins: false,
};

export function digestSectionValue(value: unknown): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

function finiteNonNeg(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

function readPersistedMeta(metaPath: string): PersistedHostStateSyncMeta | null {
  try {
    const raw = JSON.parse(
      NodeFS.readFileSync(metaPath, "utf8"),
    ) as Partial<PersistedHostStateSyncMeta>;
    if (!raw || raw.schema !== 1 || !raw.timestamps || !raw.digests) return null;
    const rawInit = raw.initialized;
    const digests: HostStateSectionDigests = {
      providers: typeof raw.digests.providers === "string" ? raw.digests.providers : "",
      mcpServers: typeof raw.digests.mcpServers === "string" ? raw.digests.mcpServers : "",
      plugins: typeof raw.digests.plugins === "string" ? raw.digests.plugins : "",
    };
    return {
      schema: 1,
      timestamps: {
        providers: finiteNonNeg(raw.timestamps.providers),
        mcpServers: finiteNonNeg(raw.timestamps.mcpServers),
        plugins: finiteNonNeg(raw.timestamps.plugins),
        hostConfig: finiteNonNeg(raw.timestamps.hostConfig),
      },
      digests,
      initialized: {
        providers: rawInit ? rawInit.providers === true : digests.providers.length > 0,
        mcpServers: rawInit ? rawInit.mcpServers === true : digests.mcpServers.length > 0,
        plugins: rawInit ? rawInit.plugins === true : digests.plugins.length > 0,
      },
    };
  } catch {
    return null;
  }
}

function savePersistedMeta(metaPath: string, meta: PersistedHostStateSyncMeta): void {
  try {
    NodeFS.mkdirSync(NodePath.dirname(metaPath), { recursive: true });
    const tmpPath = `${metaPath}.next.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
    try {
      NodeFS.writeFileSync(tmpPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
      NodeFS.renameSync(tmpPath, metaPath);
    } catch {
      NodeFS.rmSync(tmpPath, { force: true });
    }
  } catch {
    // Non-fatal: timestamps stay accurate in memory even if disk write fails.
  }
}

export class HostStateStore {
  private readonly metaPath: string | null;
  private initialized: HostStateSectionInitialized = { ...EMPTY_INITIALIZED };
  private lastLoadedSig = "";
  private timestamps: HostStateSectionTimestamps = { ...EMPTY_TIMESTAMPS };
  private digests: HostStateSectionDigests = { ...EMPTY_DIGESTS };
  private readonly applyingSections = new Map<HostStateSyncSection, number>();
  private readonly peerReports = new Map<EnvironmentId, HostStatePeerReport>();

  constructor(stateDir?: string) {
    this.metaPath = stateDir ? NodePath.join(stateDir, "host-state-sync.json") : null;
    this.syncFromDisk();
  }

  private syncFromDisk(): void {
    if (!this.metaPath) return;
    try {
      const st = NodeFS.statSync(this.metaPath);
      const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      if (sig === this.lastLoadedSig) return;
      const persisted = readPersistedMeta(this.metaPath);
      if (persisted) {
        this.initialized = persisted.initialized;
        this.timestamps = persisted.timestamps;
        this.digests = persisted.digests;
        this.lastLoadedSig = sig;
      }
    } catch {
      // Missing file is normal on cold boot.
    }
  }

  getTimestamps(): HostStateSectionTimestamps {
    this.syncFromDisk();
    return this.timestamps;
  }

  beginPeerApply(section: HostStateSyncSection): void {
    this.applyingSections.set(section, (this.applyingSections.get(section) ?? 0) + 1);
  }

  endPeerApply(section: HostStateSyncSection): void {
    const next = (this.applyingSections.get(section) ?? 0) - 1;
    if (next <= 0) this.applyingSections.delete(section);
    else this.applyingSections.set(section, next);
  }

  /**
   * Reconciles observed local section digests against per-section stored timestamps.
   * Each section initializes independently so applying one section from a peer never
   * stamps untouched default sections with `nowMs`. Sections currently being updated by
   * a peer apply are skipped so async `settingsChanges` events never fabricate `nowMs`.
   */
  observeLocalSections(input: {
    readonly digests: HostStateSectionDigests;
    readonly nonDefault: {
      readonly providers: boolean;
      readonly mcpServers: boolean;
      readonly plugins: boolean;
    };
    readonly nowMs: number;
    readonly seedTimestampMs?: number | undefined;
  }): HostStateSectionTimestamps {
    this.syncFromDisk();
    const seed = Math.max(1, input.seedTimestampMs ?? input.nowMs);
    let dirty = false;
    const nextInit = { ...this.initialized };
    const nextTimestamps = { ...this.timestamps };
    const nextDigests = { ...this.digests };

    for (const section of ["providers", "mcpServers", "plugins"] as const) {
      if ((this.applyingSections.get(section) ?? 0) > 0) continue;
      if (!nextInit[section]) {
        nextInit[section] = true;
        nextDigests[section] = input.digests[section];
        nextTimestamps[section] = input.nonDefault[section] ? seed : 0;
        dirty = true;
      } else if (nextDigests[section] !== input.digests[section]) {
        nextDigests[section] = input.digests[section];
        nextTimestamps[section] = Math.max(input.nowMs, nextTimestamps[section] + 1);
        dirty = true;
      }
    }

    if (dirty) {
      this.initialized = nextInit;
      this.digests = nextDigests;
      this.timestamps = nextTimestamps;
      this.persist();
    }
    return this.timestamps;
  }

  /**
   * Updates only the stored digest after a partial peer-apply failure without advancing the
   * section timestamp, preventing subsequent `settingsChanges` events from stamping `nowMs`.
   */
  recordAppliedDigestOnly(section: HostStateSyncSection, digest: string): void {
    this.syncFromDisk();
    this.initialized = { ...this.initialized, [section]: true };
    this.digests = { ...this.digests, [section]: digest };
    this.persist();
  }

  /**
   * Records a peer-applied section digest and exact incoming timestamp so the next
   * capture tick treats that section as converged without touching other sections.
   */
  recordAppliedSection(
    section: HostStateSyncSection,
    digest: string,
    incomingTimestampMs: number,
  ): void {
    this.syncFromDisk();
    this.initialized = { ...this.initialized, [section]: true };
    this.digests = { ...this.digests, [section]: digest };
    this.timestamps = {
      ...this.timestamps,
      [section]: Math.max(this.timestamps[section], incomingTimestampMs),
    };
    this.persist();
  }

  recordHostConfigTimestamp(mtimeMs: number): void {
    this.syncFromDisk();
    if (mtimeMs === this.timestamps.hostConfig) return;
    this.timestamps = { ...this.timestamps, hostConfig: mtimeMs };
    this.persist();
  }

  getPeerReport(environmentId: EnvironmentId): HostStatePeerReport | undefined {
    return this.peerReports.get(environmentId);
  }

  recordPeerReport(report: HostStatePeerReport): void {
    this.peerReports.set(report.environmentId, report);
  }

  removePeerReport(environmentId: EnvironmentId): void {
    this.peerReports.delete(environmentId);
  }

  prunePeers(activeIds: ReadonlySet<EnvironmentId>): void {
    for (const id of this.peerReports.keys()) {
      if (!activeIds.has(id)) {
        this.peerReports.delete(id);
      }
    }
  }

  listPeerReports(): ReadonlyArray<HostStatePeerReport> {
    return [...this.peerReports.values()].toSorted((a, b) => a.label.localeCompare(b.label));
  }

  private persist(): void {
    if (!this.metaPath) return;
    savePersistedMeta(this.metaPath, {
      schema: 1,
      timestamps: this.timestamps,
      digests: this.digests,
      initialized: this.initialized,
    });
    try {
      const st = NodeFS.statSync(this.metaPath);
      this.lastLoadedSig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      // ignore
    }
  }
}

export class HostStateStoreService extends Context.Service<HostStateStoreService, HostStateStore>()(
  "t3/peer/HostStateStore/HostStateStoreService",
) {}

export const layerHostStateStore = Layer.effect(
  HostStateStoreService,
  Effect.gen(function* () {
    const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    return new HostStateStore(Option.isSome(configOpt) ? configOpt.value.stateDir : undefined);
  }),
);
