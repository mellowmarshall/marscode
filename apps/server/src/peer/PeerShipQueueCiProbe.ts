// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Local CI host telemetry, arch, dataRoot, and trusted toolchain probe for PeerLink CI workers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ShipQueueCiPeerInfo } from "@t3tools/guard-protocol/ship-queue-ci-types";
import {
  expandDataRoot,
  isLocalCiHost,
  loadCiHostsManifest,
  normalizeArch,
  validateCiHostsManifest,
  type CiHostEntry,
  type CiHostsManifest,
} from "@t3tools/ship-queue/ciHosts";
import { applyToolCatalog, resolveLiveToolCatalog } from "@t3tools/ship-queue/ciHostsCatalog";
import { HOST_LOAD_SH } from "@t3tools/ship-queue/ciPlacement";
import { isHostUnderMaintenance } from "@t3tools/ship-queue/hostMaintenanceLock";
import { probeCiHost } from "@t3tools/ship-queue/hostProbe";
import type { ProcessRunner } from "@t3tools/ship-queue/types";
import * as HostProcess from "@t3tools/shared/HostProcess";

function resolveLocalCiDataRoot(
  homeDir: string,
  manifest: CiHostsManifest | null,
): { readonly declared: string; readonly expanded: string } {
  const localEntry = manifest?.hosts.find(isLocalCiHost);
  if (localEntry?.data_root) {
    return {
      declared: localEntry.data_root,
      expanded: expandDataRoot(localEntry.data_root, homeDir),
    };
  }
  const envRoot = process.env.SHIP_QUEUE_DATA_ROOT?.trim();
  if (envRoot && homeDir === NodeOS.homedir()) {
    return { declared: envRoot, expanded: expandDataRoot(envRoot, homeDir) };
  }
  if (homeDir === NodeOS.homedir() && NodeFS.existsSync("/data/Dev")) {
    try {
      NodeFS.accessSync("/data/Dev", NodeFS.constants.W_OK);
      return { declared: "/data/Dev", expanded: "/data/Dev" };
    } catch {
      // Not writable; fall through to user-local data root.
    }
  }
  const fallback = NodePath.join(homeDir, ".local", "share", "ship-queue", "ci-data");
  return { declared: fallback, expanded: fallback };
}

function safeLocalHostName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "local";
}

export interface LoadedOrSynthesizedCiManifest {
  readonly manifest: CiHostsManifest;
  readonly manifestPath: string | undefined;
  readonly catalogFingerprint: string | undefined;
  readonly catalogMtimeMs: number | undefined;
  readonly localEntry: CiHostEntry;
  readonly dataRoot: { readonly declared: string; readonly expanded: string };
}

/**
 * Loads `ci-hosts.json` or synthesizes a single-host manifest backed by the live tool catalog so
 * zero-config PeerLink CI workers still get toolchain catalogs, cache fingerprints, and pass proofs.
 */
export function loadOrSynthesizeCiManifest(input: {
  readonly homeDir: string;
  readonly manifestPath?: string | undefined;
  readonly hostname?: string | undefined;
}): LoadedOrSynthesizedCiManifest {
  const hostname = input.hostname ?? NodeOS.hostname();
  const loaded = loadCiHostsManifest({
    overridePath: input.manifestPath,
    homeDir: input.homeDir,
  });
  if (!loaded.ok && loaded.path !== null && NodeFS.existsSync(loaded.path)) {
    throw new Error(
      `invalid ci-hosts.json at ${loaded.path}: ${loaded.errors.join("; ") || "validation failed"}`,
    );
  }
  let manifest: CiHostsManifest | null = loaded.ok && loaded.manifest ? loaded.manifest : null;
  const dataRoot = resolveLocalCiDataRoot(input.homeDir, manifest);
  const localHostName = manifest?.hosts.find(isLocalCiHost)?.name ?? safeLocalHostName(hostname);
  let catalogFingerprint = loaded.catalogFingerprint;
  let catalogMtimeMs = loaded.catalogMtimeMs;

  if (!manifest) {
    const catalogRes = resolveLiveToolCatalog({ homeDir: input.homeDir });
    catalogFingerprint = catalogRes.fingerprint;
    catalogMtimeMs = catalogRes.mtimeMs;
    const rawSynthetic = {
      schema: 1,
      hosts: [
        {
          name: localHostName,
          ssh: null,
          role: "ci",
          data_root: dataRoot.declared,
        },
      ],
    };
    const merged = applyToolCatalog(rawSynthetic, catalogRes.catalog);
    const validated = validateCiHostsManifest(merged.raw, "peer-ci-synthetic");
    manifest =
      validated.ok && validated.manifest
        ? validated.manifest
        : {
            schema: 1,
            hosts: [
              {
                name: localHostName,
                ssh: null,
                role: "ci",
                data_root: dataRoot.declared,
              },
            ],
            toolchain: {},
          };
  }
  const localEntry: CiHostEntry = manifest.hosts.find(isLocalCiHost) ?? {
    name: localHostName,
    ssh: null,
    role: "ci",
    data_root: dataRoot.declared,
  };
  return {
    manifest,
    manifestPath: loaded.ok ? (loaded.path ?? undefined) : undefined,
    catalogFingerprint,
    catalogMtimeMs,
    localEntry,
    dataRoot,
  };
}

/**
 * Probes this machine's live load, power state, normalized OS/arch, maintenance status, and
 * toolchain versions using ONLY this host's locally trusted `ci-hosts.json` / catalog definitions.
 */
export async function probeLocalCiWorker(input: {
  readonly environmentId: string;
  readonly label: string;
  readonly queueRoot: string;
  readonly homeDir?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly run: ProcessRunner;
}): Promise<ShipQueueCiPeerInfo> {
  const homeDir = input.homeDir ?? NodeOS.homedir();
  const hostname = NodeOS.hostname();
  const platform = HostProcess.Platform.defaultValue();
  const osName = platform === "darwin" ? "darwin" : platform;
  const archName = normalizeArch(HostProcess.Architecture.defaultValue());
  const { manifest, manifestPath, catalogFingerprint, catalogMtimeMs, localEntry, dataRoot } =
    loadOrSynthesizeCiManifest({
      homeDir,
      manifestPath: input.manifestPath,
      hostname,
    });

  const [loadRes, probedTools] = await Promise.all([
    input
      .run({
        command: "bash",
        args: ["-c", HOST_LOAD_SH],
        cwd: homeDir,
        timeoutMs: 10_000,
      })
      .catch(() => null),
    probeCiHost({
      queueRoot: input.queueRoot,
      manifest,
      manifestPath,
      catalogFingerprint,
      catalogMtimeMs,
      host: localEntry,
      deps: { runLocal: input.run, homeDir },
    }).catch(() => null),
  ]);

  const fallbackCpus = Math.max(1, NodeOS.cpus().length);
  const fallbackLoad1 = NodeOS.loadavg()[0] ?? 0;
  let cpus = fallbackCpus;
  let load1 = fallbackLoad1;
  let power: "ac" | "battery" = "ac";
  if (loadRes && loadRes.exitCode === 0) {
    const [rawLoad, rawCores, rawBattery] = loadRes.stdout.trim().split(/\s+/);
    const parsedCores = Number.parseInt(rawCores ?? "", 10);
    const parsedLoad = Number.parseFloat(rawLoad ?? "");
    if (Number.isInteger(parsedCores) && parsedCores >= 1) cpus = parsedCores;
    if (Number.isFinite(parsedLoad) && parsedLoad >= 0) load1 = parsedLoad;
    if (rawBattery === "1") power = "battery";
  }

  const cpuPct = Math.min(100, Math.max(0, (load1 / cpus) * 100));
  const tools: Record<string, string> = {
    ...probedTools,
    __os: osName,
    __arch: archName,
  };
  const maintenance = isHostUnderMaintenance(input.queueRoot, localEntry.name);

  return {
    environmentId: input.environmentId,
    label: input.label,
    hostname,
    os: osName,
    arch: archName,
    cpus,
    cpuPct,
    power,
    dataRoot: dataRoot.declared,
    tools,
    maintenance,
    sampledAtIso: new Date().toISOString(),
  };
}
