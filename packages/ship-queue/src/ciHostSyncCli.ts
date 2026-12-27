import * as NodeOS from "node:os";

import { syncExceptionsToRemoteHost } from "./ciExceptionsSync.ts";
import { loadCiHostsManifest } from "./ciHosts.ts";
import { reconcileMarscodeToolsOnHost } from "./ciHostSync.ts";
import { DEFAULT_HOST_IDLE_WAIT_MS, withHostMaintenanceLock } from "./hostMaintenanceLock.ts";
import { syncCiHostPayload } from "./hostPayloadSync.ts";
import type { HostExecDeps } from "./hostProbe.ts";
import { provisionCiHost } from "./hostProvision.ts";
import {
  clearHostSyncStamp,
  payloadBundleCacheDir,
  recordHostSyncFailureStamp,
  recordHostSyncSuccessStamp,
  writeRemoteReconciledSha,
} from "./payloadBundles.ts";

/** Implements `ship-queue hosts sync <HOST|--all> [--source DIR] [--ref REF] [--wait-idle-ms MS] [--reconcile-tools|--reconcile-marscode|--exceptions-only]`. */
export async function runHostsSyncSubcommand(input: {
  readonly root: string;
  readonly rest: ReadonlyArray<string>;
  readonly manifestPath: string | undefined;
  readonly usage: string;
  readonly io: {
    readonly stdout: (text: string) => void;
    readonly stderr: (text: string) => void;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly cwd: string;
  };
  readonly hostDeps?: HostExecDeps | undefined;
}): Promise<number> {
  const { root, rest, manifestPath, usage, io, hostDeps } = input;
  const syncAll = rest.includes("--all");
  const exceptionsOnly = rest.includes("--exceptions-only");
  const reconcileTools = rest.includes("--reconcile-tools");
  const reconcileMarscode = rest.includes("--reconcile-marscode");
  const srcIdx = rest.indexOf("--source");
  const refIdx = rest.indexOf("--ref");
  const waitIdx = rest.indexOf("--wait-idle-ms");
  const flagValues = new Set<number>();
  if (srcIdx >= 0) flagValues.add(srcIdx + 1);
  if (refIdx >= 0) flagValues.add(refIdx + 1);
  if (waitIdx >= 0) flagValues.add(waitIdx + 1);
  let waitForIdleMs = DEFAULT_HOST_IDLE_WAIT_MS;
  if (waitIdx >= 0) {
    const rawWait = rest[waitIdx + 1] ?? "";
    const parsedWait = /^\d+$/.test(rawWait) ? Number.parseInt(rawWait, 10) : Number.NaN;
    if (!Number.isSafeInteger(parsedWait) || parsedWait < 0) {
      io.stderr("ship-queue hosts sync: --wait-idle-ms requires a non-negative integer\n");
      return 64;
    }
    waitForIdleMs = parsedWait;
  }
  const hostName = rest.find((a, idx) => !a.startsWith("--") && !flagValues.has(idx)) ?? "";
  if (!syncAll && !hostName) {
    io.stderr(usage);
    return 64;
  }
  const explicitSource =
    (srcIdx >= 0 ? rest[srcIdx + 1] : undefined) || io.env.MARSCODE_ROOT?.trim();
  const explicitRef = refIdx >= 0 ? rest[refIdx + 1] : undefined;
  const marscodeRoot = explicitSource || io.cwd;
  const sourceRef = explicitRef || "HEAD";
  const useExplicitCatalog = !exceptionsOnly && Boolean(explicitSource || explicitRef);
  const loaded = loadCiHostsManifest({
    overridePath: manifestPath,
    ...(useExplicitCatalog ? { marscodeRoot, sourceRef } : {}),
    homeDir: hostDeps?.homeDir,
  });
  if (!loaded.ok || !loaded.manifest) {
    io.stderr(`ship-queue hosts sync: ${loaded.errors.join("; ")}\n`);
    return 1;
  }
  const targets = syncAll
    ? reconcileTools
      ? loaded.manifest.hosts
      : loaded.manifest.hosts.filter((h) => h.ssh !== null)
    : loaded.manifest.hosts.filter((h) => h.name === hostName);
  if (!syncAll && targets.length === 0) {
    io.stderr(`ship-queue hosts sync: no CI host ${hostName}\n`);
    return 1;
  }

  if (exceptionsOnly) {
    let anyFailed = false;
    for (const host of targets) {
      if (host.ssh === null) {
        io.stdout(`skipped ${host.name}: local host already owns ~/.local/lib/exceptions.json\n`);
        continue;
      }
      const excRes = await syncExceptionsToRemoteHost({
        host,
        runRemote: hostDeps?.runRemote,
        homeDir: hostDeps?.homeDir,
      });
      if (!excRes.ok) {
        io.stderr(`ship-queue hosts sync: ${host.name}: exceptions.json: ${excRes.error}\n`);
        anyFailed = true;
      } else {
        const label = excRes.status === "synced" ? excRes.sha256.slice(0, 10) : excRes.status;
        io.stdout(`synced ${host.name}: ~/.local/lib/exceptions.json (${label})\n`);
      }
    }
    return anyFailed ? 1 : 0;
  }

  const bundleCacheDir = payloadBundleCacheDir(
    loaded.manifest.hosts,
    hostDeps?.homeDir ?? NodeOS.homedir(),
  );
  if (!bundleCacheDir) {
    io.stderr(
      "ship-queue hosts sync: the manifest has no local (ssh: null) host to build payload bundles on\n",
    );
    return 1;
  }

  let anyFailed = false;
  for (const host of targets) {
    const locked = await withHostMaintenanceLock(
      {
        queueRoot: root,
        hostName: host.name,
        isLocal: host.ssh === null,
        waitForIdleMs,
        nowMs: hostDeps?.nowMs,
        onWaiting: (ids) =>
          io.stdout(`waiting for active CI job(s) on ${host.name}: ${ids.join(",")}\n`),
      },
      async (): Promise<boolean> => {
        clearHostSyncStamp(root, host.name);
        const res = await syncCiHostPayload({
          host,
          marscodeRoot,
          sourceRef,
          bundleCacheDir,
          queueRoot: root,
          deps: hostDeps,
        });
        if (!res.ok) {
          if (res.sha) recordHostSyncFailureStamp(root, host.name, res.sha, hostDeps?.nowMs?.());
          io.stderr(`ship-queue hosts sync: ${host.name}: ${res.error ?? "failed"}\n`);
          return false;
        }
        io.stdout(`synced ${host.name}: ${res.paths.join(", ")}\n`);
        let hostOk = true;
        if (host.ssh !== null) {
          const excRes = await syncExceptionsToRemoteHost({
            host,
            runRemote: hostDeps?.runRemote,
            homeDir: hostDeps?.homeDir,
          });
          if (!excRes.ok) {
            io.stderr(`ship-queue hosts sync: ${host.name}: exceptions.json: ${excRes.error}\n`);
            hostOk = false;
          } else {
            const label = excRes.status === "synced" ? excRes.sha256.slice(0, 10) : excRes.status;
            io.stdout(`synced ${host.name}: ~/.local/lib/exceptions.json (${label})\n`);
          }
        }
        if (reconcileMarscode) {
          const syncedManifest = res.sha
            ? loadCiHostsManifest({
                overridePath: manifestPath,
                marscodeRoot,
                sourceRef: res.sha,
                homeDir: hostDeps?.homeDir,
              })
            : null;
          if (syncedManifest && (!syncedManifest.ok || !syncedManifest.manifest)) {
            if (res.sha) recordHostSyncFailureStamp(root, host.name, res.sha, hostDeps?.nowMs?.());
            io.stderr(`ship-queue hosts sync: ${syncedManifest.errors.join("; ")}\n`);
            return false;
          }
          const rec = await reconcileMarscodeToolsOnHost({
            host,
            manifest: syncedManifest?.manifest ?? loaded.manifest!,
            onProgress: (line) => io.stdout(`${line}\n`),
            deps: hostDeps,
          });
          if (!rec.ok) {
            if (res.sha) recordHostSyncFailureStamp(root, host.name, res.sha, hostDeps?.nowMs?.());
            io.stderr(`ship-queue hosts sync: ${rec.message}\n`);
            return false;
          }
          if (res.sha) {
            if (host.ssh !== null && !(await writeRemoteReconciledSha(host, res.sha, hostDeps))) {
              recordHostSyncFailureStamp(root, host.name, res.sha, hostDeps?.nowMs?.());
              io.stderr(
                `ship-queue hosts sync: ${host.name}: failed to write remote reconciled SHA stamp\n`,
              );
              return false;
            }
            recordHostSyncSuccessStamp(root, host.name, res.sha);
          }
        } else if (reconcileTools) {
          const prov = await provisionCiHost({
            queueRoot: root,
            hostName: host.name,
            manifestPath,
            marscodeRoot,
            sourceRef: res.sha ?? sourceRef,
            skipPayloadSync: true,
            allowRoot: false,
            skipMaintenanceLock: true,
            onProgress: (line) => io.stdout(`${line}\n`),
            deps: hostDeps,
          });
          if (!prov.ok) {
            if (res.sha) recordHostSyncFailureStamp(root, host.name, res.sha, hostDeps?.nowMs?.());
            io.stderr(`ship-queue hosts sync: ${prov.message}\n`);
            return false;
          }
          if (res.sha) {
            if (host.ssh !== null && !(await writeRemoteReconciledSha(host, res.sha, hostDeps))) {
              recordHostSyncFailureStamp(root, host.name, res.sha, hostDeps?.nowMs?.());
              io.stderr(
                `ship-queue hosts sync: ${host.name}: failed to write remote reconciled SHA stamp\n`,
              );
              return false;
            }
            recordHostSyncSuccessStamp(root, host.name, res.sha);
          }
        }
        return hostOk;
      },
    );
    if (!locked.acquired) {
      const jobs = locked.activeJobIds?.length
        ? ` (active jobs: ${locked.activeJobIds.join(",")})`
        : "";
      io.stderr(`ship-queue hosts sync: ${host.name}: skipped (${locked.reason}${jobs})\n`);
      anyFailed = true;
    } else if (!locked.value) {
      anyFailed = true;
    }
  }
  return anyFailed ? 1 : 0;
}
