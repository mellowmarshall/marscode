// oxlint-disable effecttsgo/node-builtin-import -- Plugin CLI reconciliation reads bundled app manifests, lock files, and local install receipts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { MANAGED_CLI_PLUGIN_IDS, type ManagedCliPluginId } from "@t3tools/contracts/plugins";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type * as ServerConfig from "../config.ts";
import { clearToolPathCache } from "../devtools/CliProcessExec.ts";
import * as ServerSettingsSvc from "../serverSettings.ts";
import {
  readPluginCliManifest,
  resolvePluginCliPaths,
  type PluginCliPaths,
} from "./PluginCliCatalog.ts";
import { reconcileCernoPlugin, type ReconcileCernoPluginResult } from "./PluginCernoOps.ts";
import { acquirePluginInstallLock } from "./PluginCliLock.ts";
import {
  hasAnyHostGuardsCliOnDisk,
  installHostGuardsPluginClis,
  isHostGuardsPluginPresentOnDisk,
  uninstallHostGuardsPluginClis,
} from "./PluginCliGuardOps.ts";
import {
  hasAnyNodePluginCliOnDisk,
  installNodePluginClis,
  isNodePluginPresentOnDisk,
  uninstallNodePluginClis,
  type PluginCliOpContext,
} from "./PluginCliNodeOps.ts";
import { resolvePluginNodeRuntime } from "./PluginCliRuntime.ts";

interface InstalledPluginCliReceipt {
  readonly schema: 1;
  readonly plugins: Partial<Record<ManagedCliPluginId, { readonly digest: string }>>;
}

function emptyReceipt(): InstalledPluginCliReceipt {
  return { schema: 1, plugins: {} };
}

function readReceipt(receiptPath: string): InstalledPluginCliReceipt {
  try {
    const raw = JSON.parse(
      NodeFS.readFileSync(receiptPath, "utf8"),
    ) as Partial<InstalledPluginCliReceipt>;
    if (!raw || raw.schema !== 1 || !raw.plugins || typeof raw.plugins !== "object") {
      return emptyReceipt();
    }
    const plugins: Partial<Record<ManagedCliPluginId, { readonly digest: string }>> = {};
    for (const id of MANAGED_CLI_PLUGIN_IDS) {
      const entry = raw.plugins[id];
      if (entry && typeof entry.digest === "string" && entry.digest.trim().length > 0) {
        plugins[id] = { digest: entry.digest.trim() };
      }
    }
    return { schema: 1, plugins };
  } catch {
    return emptyReceipt();
  }
}

function saveReceipt(receiptPath: string, receipt: InstalledPluginCliReceipt): void {
  NodeFS.mkdirSync(NodePath.dirname(receiptPath), { recursive: true });
  const tmpPath = `${receiptPath}.next.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
  try {
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o644 });
    NodeFS.renameSync(tmpPath, receiptPath);
  } catch (err) {
    NodeFS.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function resolvePluginClisDir(
  config: Option.Option<Pick<ServerConfig.ServerConfig["Service"], "pluginClisDir">>,
): string | null {
  const candidates = [
    Option.isSome(config) ? config.value.pluginClisDir : undefined,
    NodePath.join(NodePath.dirname(process.execPath), "plugin-clis"),
    NodePath.resolve(import.meta.dirname, "plugin-clis"),
    NodePath.resolve(import.meta.dirname, "../plugin-clis"),
  ].filter((candidate): candidate is string => Boolean(candidate && candidate.trim().length > 0));

  for (const candidate of candidates) {
    if (readPluginCliManifest(candidate) !== null) {
      return candidate;
    }
  }
  return null;
}

export interface ReconcilePluginClisInput {
  readonly pluginClisDir: string;
  readonly plugins: ServerSettings["plugins"];
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly prefix?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly log?: (message: string) => void;
  readonly warn?: (message: string) => void;
  readonly execPath?: string;
  readonly isElectron?: boolean;
}

export interface ReconcilePluginClisResult {
  readonly installed: ReadonlyArray<ManagedCliPluginId>;
  readonly removed: ReadonlyArray<ManagedCliPluginId>;
  readonly skipped: ReadonlyArray<ManagedCliPluginId>;
  readonly failed: ReadonlyArray<ManagedCliPluginId>;
}

export async function reconcilePluginClis(
  input: ReconcilePluginClisInput,
): Promise<ReconcilePluginClisResult> {
  if (input.platform === "win32") {
    return { installed: [], removed: [], skipped: [...MANAGED_CLI_PLUGIN_IDS], failed: [] };
  }
  const manifest = readPluginCliManifest(input.pluginClisDir);
  if (manifest === null) {
    return { installed: [], removed: [], skipped: [...MANAGED_CLI_PLUGIN_IDS], failed: [] };
  }

  const homeDir = input.homeDir ?? NodeOS.homedir();
  const prefix = input.prefix ?? NodePath.join(homeDir, ".local");
  const paths: PluginCliPaths = resolvePluginCliPaths(prefix);
  const releaseLock = await acquirePluginInstallLock(paths.lockPath);
  try {
    return await reconcilePluginClisUnlocked(input, manifest, homeDir, paths);
  } finally {
    releaseLock();
  }
}

async function reconcilePluginClisUnlocked(
  input: ReconcilePluginClisInput,
  manifest: NonNullable<ReturnType<typeof readPluginCliManifest>>,
  homeDir: string,
  paths: PluginCliPaths,
): Promise<ReconcilePluginClisResult> {
  const receipt = readReceipt(paths.receiptPath);
  const nextPlugins: Partial<Record<ManagedCliPluginId, { readonly digest: string }>> = {
    ...receipt.plugins,
  };
  const ctx: PluginCliOpContext = {
    pluginClisDir: input.pluginClisDir,
    paths,
    homeDir,
    env: input.env ?? process.env,
    log: input.log ?? (() => undefined),
    warn: input.warn ?? (() => undefined),
    ...(input.execPath !== undefined ? { execPath: input.execPath } : {}),
    ...(input.isElectron !== undefined ? { isElectron: input.isElectron } : {}),
  };

  const installed: ManagedCliPluginId[] = [];
  const removed: ManagedCliPluginId[] = [];
  const skipped: ManagedCliPluginId[] = [];
  const failed: ManagedCliPluginId[] = [];
  let receiptDirty = false;

  for (const pluginId of MANAGED_CLI_PLUGIN_IDS) {
    const enabled = input.plugins[pluginId]?.enabled !== false;
    const desiredDigest = manifest.plugins[pluginId].digest;
    const currentDigest = nextPlugins[pluginId]?.digest;

    if (enabled) {
      const present =
        pluginId === "hostGuards"
          ? isHostGuardsPluginPresentOnDisk(paths)
          : isNodePluginPresentOnDisk(pluginId, paths);
      if (currentDigest === desiredDigest && present) {
        skipped.push(pluginId);
        continue;
      }
      try {
        const runtime = resolvePluginNodeRuntime({
          paths: ctx.paths,
          homeDir: ctx.homeDir,
          env: ctx.env,
          ...(ctx.execPath !== undefined ? { execPath: ctx.execPath } : {}),
          ...(ctx.isElectron !== undefined ? { isElectron: ctx.isElectron } : {}),
        });
        if (runtime === null) {
          ctx.warn(`plugin-cli-sync: no usable Node runtime found to install ${pluginId} CLIs`);
          failed.push(pluginId);
          continue;
        }
        const ok =
          pluginId === "hostGuards"
            ? await installHostGuardsPluginClis(ctx, runtime)
            : await installNodePluginClis(pluginId, ctx, runtime);
        if (ok) {
          nextPlugins[pluginId] = { digest: desiredDigest };
          receiptDirty = true;
          installed.push(pluginId);
        } else {
          failed.push(pluginId);
        }
      } catch (err) {
        ctx.warn(
          `plugin-cli-sync: ${pluginId} install error: ${err instanceof Error ? err.message : String(err)}`,
        );
        failed.push(pluginId);
      }
    } else {
      const hasAny =
        pluginId === "hostGuards"
          ? hasAnyHostGuardsCliOnDisk(paths)
          : hasAnyNodePluginCliOnDisk(pluginId, paths);
      if (currentDigest === undefined && !hasAny) {
        skipped.push(pluginId);
        continue;
      }
      try {
        if (pluginId === "hostGuards") {
          uninstallHostGuardsPluginClis(ctx);
        } else {
          uninstallNodePluginClis(pluginId, ctx);
        }
        if (nextPlugins[pluginId] !== undefined) {
          delete nextPlugins[pluginId];
          receiptDirty = true;
        }
        removed.push(pluginId);
      } catch (err) {
        ctx.warn(
          `plugin-cli-sync: ${pluginId} uninstall error: ${err instanceof Error ? err.message : String(err)}`,
        );
        failed.push(pluginId);
      }
    }
  }

  if (receiptDirty) {
    try {
      saveReceipt(paths.receiptPath, { schema: 1, plugins: nextPlugins });
    } catch (err) {
      ctx.warn(
        `plugin-cli-sync: failed to save receipt: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (installed.length > 0 || removed.length > 0) {
    clearToolPathCache();
  }

  return { installed, removed, skipped, failed };
}

export function readInstalledPluginCliReceipt(receiptPath: string): InstalledPluginCliReceipt {
  return readReceipt(receiptPath);
}

function bundledPluginEnableKey(settings: ServerSettings): string {
  return MANAGED_CLI_PLUGIN_IDS.map(
    (id) => `${id}:${settings.plugins[id]?.enabled !== false ? "1" : "0"}`,
  ).join(",");
}

const CERNO_FAILURE_BACKOFF_MS = [60_000, 300_000, 900_000] as const;

export async function reconcileCernoForHost(input: {
  readonly enabled: boolean;
  readonly platform: NodeJS.Platform;
  readonly arch?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly prefix?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly repoUrl?: string | undefined;
  readonly branch?: string | undefined;
  readonly repoDir?: string | undefined;
  readonly skipNetworkFetch?: boolean | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
}): Promise<ReconcileCernoPluginResult> {
  if (input.platform === "win32") {
    return { action: "unsupported", detail: "cerno native CLI is not supported on Windows" };
  }
  const homeDir = input.homeDir ?? NodeOS.homedir();
  const prefix = input.prefix ?? NodePath.join(homeDir, ".local");
  const paths = resolvePluginCliPaths(prefix);
  const releaseLock = await acquirePluginInstallLock(paths.cernoLockPath);
  try {
    const res = await reconcileCernoPlugin({
      enabled: input.enabled,
      paths,
      homeDir,
      platform: input.platform,
      arch: input.arch,
      env: input.env,
      repoUrl: input.repoUrl,
      branch: input.branch,
      repoDir: input.repoDir,
      skipNetworkFetch: input.skipNetworkFetch,
      log: input.log,
      warn: input.warn,
    });
    if (res.action === "installed" || res.action === "removed") {
      clearToolPathCache();
    }
    return res;
  } finally {
    releaseLock();
  }
}

export const startPluginCliSync = Effect.fn("PluginCliSync.start")(function* (
  config: Option.Option<Pick<ServerConfig.ServerConfig["Service"], "pluginClisDir">>,
  options?: Pick<ReconcilePluginClisInput, "homeDir" | "prefix" | "env"> & {
    readonly reconcileSourcePlugins?: boolean | undefined;
  },
) {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return;

  const pluginClisDir = resolvePluginClisDir(config);
  const shouldReconcileSource = options?.reconcileSourcePlugins ?? options?.homeDir === undefined;
  if (pluginClisDir === null && !shouldReconcileSource) return;

  const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
  if (Option.isNone(settingsOpt)) return;
  const settingsSvc = settingsOpt.value;
  const scope = yield* Effect.scope;
  const cernoLock = yield* Semaphore.make(1);
  let lastBundledKey: string | null = null;
  let lastCernoEnabled: boolean | null = null;
  let desiredCernoEnabled: boolean | null = null;
  let cernoFailures = 0;
  let cernoNextRetryAtMs = 0;

  const scheduleCernoReconcile = Effect.fn("PluginCliSync.scheduleCernoReconcile")(function* (
    enabled: boolean,
    force: boolean,
  ) {
    if (!shouldReconcileSource) return;
    const toggled =
      (desiredCernoEnabled !== null && desiredCernoEnabled !== enabled) ||
      (lastCernoEnabled !== null && lastCernoEnabled !== enabled);
    desiredCernoEnabled = enabled;
    if (toggled) {
      cernoFailures = 0;
      cernoNextRetryAtMs = 0;
    }
    if (!force && !toggled && lastCernoEnabled === enabled && cernoFailures === 0) {
      return;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (!force && !toggled && nowMs < cernoNextRetryAtMs) {
      return;
    }
    yield* cernoLock
      .withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          // Bounded coalesced loop so enable/disable toggles arriving mid-build are never dropped.
          let forcePass = force;
          for (let pass = 0; pass < 4; pass += 1) {
            const runEnabled = desiredCernoEnabled;
            if (runEnabled === null) break;
            if (!forcePass && lastCernoEnabled === runEnabled && cernoFailures === 0) break;
            forcePass = false;
            const infos: string[] = [];
            const warnings: string[] = [];
            const cernoRes = yield* Effect.promise(() =>
              reconcileCernoForHost({
                enabled: runEnabled,
                platform,
                ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
                ...(options?.prefix !== undefined ? { prefix: options.prefix } : {}),
                ...(options?.env !== undefined ? { env: options.env } : {}),
                log: (msg) => infos.push(msg),
                warn: (msg) => warnings.push(msg),
              }).catch((err) => {
                warnings.push(
                  `plugin-cli-sync: cerno reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
                );
                return { action: "failed" as const };
              }),
            );
            for (const msg of infos) {
              yield* Effect.logInfo(msg);
            }
            for (const msg of warnings) {
              yield* Effect.logWarning(msg);
            }
            if (cernoRes.action === "failed") {
              if (desiredCernoEnabled !== runEnabled) {
                continue;
              }
              const backoffMs =
                CERNO_FAILURE_BACKOFF_MS[
                  Math.min(cernoFailures, CERNO_FAILURE_BACKOFF_MS.length - 1)
                ] ?? 900_000;
              cernoFailures += 1;
              cernoNextRetryAtMs = (yield* Clock.currentTimeMillis) + backoffMs;
              break;
            }
            lastCernoEnabled = runEnabled;
            cernoFailures = 0;
            cernoNextRetryAtMs = 0;
            if (desiredCernoEnabled === runEnabled) break;
          }
        }),
      )
      .pipe(Effect.forkIn(scope));
  });

  const runReconcile = Effect.fn("PluginCliSync.reconcile")(function* (
    settings: ServerSettings,
    force: boolean,
  ) {
    yield* scheduleCernoReconcile(settings.plugins.cerno.enabled, force);

    if (pluginClisDir === null) return;
    const key = bundledPluginEnableKey(settings);
    if (!force && key === lastBundledKey) return;
    const warnings: string[] = [];
    const infos: string[] = [];
    const result = yield* Effect.promise(() =>
      reconcilePluginClis({
        pluginClisDir,
        plugins: settings.plugins,
        platform,
        ...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        ...(options?.prefix !== undefined ? { prefix: options.prefix } : {}),
        ...(options?.env !== undefined ? { env: options.env } : {}),
        log: (msg) => infos.push(msg),
        warn: (msg) => warnings.push(msg),
      }).catch((err): ReconcilePluginClisResult => {
        warnings.push(
          `plugin-cli-sync: reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return {
          installed: [],
          removed: [],
          skipped: [],
          failed: [...MANAGED_CLI_PLUGIN_IDS],
        };
      }),
    );
    if (result.failed.length === 0) {
      lastBundledKey = key;
    }
    for (const msg of infos) {
      yield* Effect.logInfo(msg);
    }
    for (const msg of warnings) {
      yield* Effect.logWarning(msg);
    }
  });

  const changes = yield* settingsSvc.subscribeChanges;
  const initial = yield* settingsSvc.getSettings.pipe(Effect.option);
  yield* Effect.gen(function* () {
    if (Option.isSome(initial)) {
      yield* runReconcile(initial.value, true);
    }
    yield* Stream.runForEach(changes, (nextSettings) => runReconcile(nextSettings, false));
  }).pipe(Effect.forkScoped);
});
