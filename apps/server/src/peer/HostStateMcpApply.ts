import type {
  McpServerConfig,
  McpServerName,
  McpServerTransport,
} from "@t3tools/contracts/agentTools";
import type { HostStateMcpEntry } from "@t3tools/contracts/hostState";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type * as Settings from "../serverSettings.ts";
import { hasPlaintextCredentialArgs, PLAIN_HEADER_REF } from "./PeerMcpSyncArgs.ts";
import {
  collectSyncableMcpServers,
  MAX_SYNC_MCP_SERVERS,
  sanitizeIncomingMcpTransport,
} from "./PeerMcpSyncPortable.ts";
import { PLAIN_ENV_REF } from "./PeerMcpSyncUrl.ts";
import { digestSectionValue, type HostStateStore } from "./HostStateStore.ts";

const COMMAND_CHECK_CONCURRENCY = 4;
const COMMAND_CHECK_TIMEOUT = Duration.seconds(5);

const commandAvailableSafe = (command: string, env: NodeJS.ProcessEnv) =>
  isCommandAvailable(command, { env }).pipe(
    Effect.timeoutOption(COMMAND_CHECK_TIMEOUT),
    Effect.map(Option.getOrElse(() => false)),
    Effect.orElseSucceed(() => false),
  );

const resolveLocalStdioCommand = Effect.fn("HostStateMcpApply.resolveLocalStdioCommand")(function* (
  command: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  pathService: Path.Path,
) {
  if (yield* commandAvailableSafe(command, env)) return command;
  if (!command.includes("/") && !command.includes("\\")) {
    const localBin = pathService.join(homeDir, ".local", "bin", command);
    if (yield* commandAvailableSafe(localBin, env)) return localBin;
  }
  return null;
});

function hasLocalSecretVars(server: McpServerConfig): boolean {
  if (server.transport.type === "stdio") {
    if (hasPlaintextCredentialArgs(server.transport.args)) return true;
    return server.transport.env.some(
      (variable) =>
        variable.sensitive ||
        variable.valueRedacted === true ||
        variable.storedAs !== undefined ||
        (variable.value !== "" && !PLAIN_ENV_REF.test(variable.value)),
    );
  }
  if (
    server.transport.headers.some(
      (variable) =>
        variable.sensitive ||
        variable.valueRedacted === true ||
        variable.storedAs !== undefined ||
        (variable.value !== "" && !PLAIN_HEADER_REF.test(variable.value)),
    )
  ) {
    return true;
  }
  const secret = server.transport.oauth?.clientSecret;
  if (secret !== undefined) {
    if (secret.sensitive || secret.valueRedacted === true || secret.storedAs !== undefined) {
      return true;
    }
    if (secret.value !== "" && !PLAIN_ENV_REF.test(secret.value)) {
      return true;
    }
  }
  return false;
}

export const applyIncomingMcpServers = Effect.fn("HostStateMcpApply.applyIncomingMcpServers")(
  function* (input: {
    readonly entries: ReadonlyArray<HostStateMcpEntry>;
    readonly incomingTimestampMs: number;
    readonly localTimestampMs: number;
    readonly serverSettings: Settings.ServerSettingsService["Service"];
    readonly store: HostStateStore;
    readonly homeDir: string;
    readonly env: NodeJS.ProcessEnv;
  }): Effect.fn.Return<
    { readonly applied: Array<McpServerName>; readonly skipped: Array<McpServerName> },
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const { serverSettings, store, homeDir, env, incomingTimestampMs, localTimestampMs } = input;

    const uniqueMcps: Array<HostStateMcpEntry> = [];
    const seenMcps = new Set<McpServerName>();
    for (const entry of input.entries.slice(0, MAX_SYNC_MCP_SERVERS)) {
      if (seenMcps.has(entry.name)) continue;
      seenMcps.add(entry.name);
      uniqueMcps.push(entry);
    }

    const mcpNewer = incomingTimestampMs > localTimestampMs;
    const mcpLocked =
      isManagedSettingPath(serverSettings.managedPolicy, "mcpServers") ||
      isManagedSettingPath(serverSettings.managedPolicy, "autoProvisionedMcpServerNames");
    const eagerLocked = isManagedSettingPath(serverSettings.managedPolicy, "eagerMcpServers");
    const appliedMcpSet = new Set<McpServerName>();
    let mcpWriteFailed = false;

    if (!mcpLocked && serverSettings.provisionMcpServers !== undefined && uniqueMcps.length > 0) {
      const currentSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const existingServers = currentSettings?.mcpServers ?? {};
      const autoProvisionedNames = new Set<string>(
        currentSettings?.autoProvisionedMcpServerNames ?? [],
      );

      const candidates = uniqueMcps.filter((entry) => {
        const existing = existingServers[entry.name];
        if (existing === undefined) {
          return !autoProvisionedNames.has(entry.name) || mcpNewer;
        }
        return mcpNewer && !hasLocalSecretVars(existing);
      });

      const prepared = yield* Effect.forEach(
        candidates,
        Effect.fnUntraced(function* (entry) {
          const sanitizedTransport = sanitizeIncomingMcpTransport(
            entry.transport,
            homeDir,
            pathService,
          );
          if (sanitizedTransport === null) {
            return { entry, transport: null as McpServerTransport | null };
          }
          if (sanitizedTransport.type === "stdio") {
            const resolvedCommand = yield* resolveLocalStdioCommand(
              sanitizedTransport.command,
              homeDir,
              env,
              pathService,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, pathService),
            );
            if (resolvedCommand === null) {
              return { entry, transport: null as McpServerTransport | null };
            }
            const transport: McpServerTransport =
              resolvedCommand === sanitizedTransport.command
                ? sanitizedTransport
                : { ...sanitizedTransport, command: resolvedCommand };
            return { entry, transport };
          }
          return { entry, transport: sanitizedTransport };
        }),
        { concurrency: COMMAND_CHECK_CONCURRENCY },
      );

      yield* Effect.gen(function* () {
        store.beginPeerApply("mcpServers");
        const freshSettings = yield* serverSettings.getSettings.pipe(
          Effect.orElseSucceed(() => currentSettings),
        );
        const freshServers = freshSettings?.mcpServers ?? {};
        const freshAutoProvisioned = new Set<string>(
          freshSettings?.autoProvisionedMcpServerNames ?? [],
        );
        const freshEager = new Set<McpServerName>(freshSettings?.eagerMcpServers ?? []);

        const toProvision: Array<{
          readonly name: McpServerName;
          readonly server: McpServerConfig;
          readonly eager: boolean;
        }> = [];
        const toUpdate: Record<string, McpServerConfig> = {};
        const eagerAdd = new Set<McpServerName>();
        const eagerRemove = new Set<McpServerName>();
        const updatedNames: Array<McpServerName> = [];

        for (const { entry, transport } of prepared) {
          if (transport === null) continue;
          const existing = freshServers[entry.name];
          const nextConfig: McpServerConfig = { enabled: true, transport };
          const wantsEager = !eagerLocked && transport.type === "stdio" && entry.eager === true;
          if (existing === undefined && !freshAutoProvisioned.has(entry.name)) {
            toProvision.push({ name: entry.name, server: nextConfig, eager: wantsEager });
          } else if (mcpNewer && (existing === undefined || !hasLocalSecretVars(existing))) {
            const sameConfig =
              existing !== undefined &&
              existing.enabled === true &&
              digestSectionValue(existing.transport) === digestSectionValue(transport);
            const curEager = freshEager.has(entry.name);
            const needEagerToggle =
              !eagerLocked && transport.type === "stdio" && curEager !== wantsEager;
            if (!sameConfig || needEagerToggle) {
              if (!sameConfig) toUpdate[entry.name] = nextConfig;
              if (needEagerToggle) {
                if (wantsEager) eagerAdd.add(entry.name);
                else eagerRemove.add(entry.name);
              }
              updatedNames.push(entry.name);
            }
          }
        }

        if (toProvision.length > 0 && serverSettings.provisionMcpServers !== undefined) {
          const provisioned = yield* serverSettings.provisionMcpServers(toProvision).pipe(
            Effect.map((list) => ({ list, failed: false })),
            Effect.orElseSucceed(() => ({
              list: [] as ReadonlyArray<McpServerName>,
              failed: true,
            })),
          );
          if (provisioned.failed) mcpWriteFailed = true;
          for (const name of provisioned.list) appliedMcpSet.add(name);
        }

        if (updatedNames.length > 0) {
          let nextEagerList: Array<McpServerName> | undefined;
          if (!eagerLocked && (eagerAdd.size > 0 || eagerRemove.size > 0)) {
            // Re-read eagerMcpServers AFTER provisionMcpServers so newly provisioned eager servers are preserved.
            const postProvision = yield* serverSettings.getSettings.pipe(
              Effect.orElseSucceed(() => freshSettings),
            );
            const mergedEager = new Set<McpServerName>(postProvision?.eagerMcpServers ?? []);
            for (const name of eagerAdd) mergedEager.add(name);
            for (const name of eagerRemove) mergedEager.delete(name);
            nextEagerList = [...mergedEager].toSorted();
          }
          const patched = yield* serverSettings
            .updateSettings({
              ...(Object.keys(toUpdate).length > 0 ? { mcpServers: toUpdate } : {}),
              ...(nextEagerList !== undefined ? { eagerMcpServers: nextEagerList } : {}),
            })
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
          if (patched) {
            for (const name of updatedNames) appliedMcpSet.add(name);
          } else {
            mcpWriteFailed = true;
          }
        }

        const appliedCount = appliedMcpSet.size;
        if (!mcpWriteFailed && (appliedCount > 0 || mcpNewer)) {
          const latest = yield* serverSettings.getSettings.pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (latest !== undefined) {
            store.recordAppliedSection(
              "mcpServers",
              digestSectionValue(collectSyncableMcpServers(latest, homeDir)),
              Math.max(localTimestampMs, incomingTimestampMs),
            );
          }
        } else if (mcpWriteFailed && appliedCount > 0) {
          const latest = yield* serverSettings.getSettings.pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (latest !== undefined) {
            store.recordAppliedDigestOnly(
              "mcpServers",
              digestSectionValue(collectSyncableMcpServers(latest, homeDir)),
            );
          }
        }
      }).pipe(Effect.ensuring(Effect.sync(() => store.endPeerApply("mcpServers"))));
    } else if (!mcpLocked && mcpNewer) {
      const latest = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      if (latest !== undefined) {
        store.recordAppliedSection(
          "mcpServers",
          digestSectionValue(collectSyncableMcpServers(latest, homeDir)),
          Math.max(localTimestampMs, incomingTimestampMs),
        );
      }
    }

    const applied = uniqueMcps
      .filter((entry) => appliedMcpSet.has(entry.name))
      .map((entry) => entry.name);
    const skipped = uniqueMcps
      .filter((entry) => !appliedMcpSet.has(entry.name))
      .map((entry) => entry.name);

    return { applied, skipped };
  },
);
