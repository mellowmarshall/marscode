// oxlint-disable effecttsgo/node-builtin-import -- The CI hosts a pass reads: which host this is, the queue host, a record's host and tools, and the pull of every host's outbox.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { shellSingleQuote } from "@t3tools/ssh/command";

import {
  expandDataRoot,
  loadCiHostsManifest,
  normalizeArch,
  readCiHostEntries,
  type CiHostEntry,
  type CiHostsManifest,
} from "./ciHosts.ts";
import { computeHostLacks } from "./ciToolVersion.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { buildHostProbeScript, parseProbeOutput } from "./hostProbe.ts";
import { stripHostMetaProbeKeys } from "./hostPrefixPolicy.ts";
import { dumpPassClaims, ingestPassClaims } from "./passRecord.ts";
import type { PassContext } from "./passTypes.ts";
import { buildToolchainEnv, buildToolchainShellSetup } from "./toolchainEnv.ts";

export const PASS_PULL_TIMEOUT_MS = 30_000;

export const passStoreDir = (root: string) => NodePath.join(root, "pass-records");
export const passOutboxDir = (root: string) => NodePath.join(root, "pass-outbox");

export interface PassHosts {
  /** The strict manifest; `null` when it cannot be read, and no host's tools can be judged. */
  readonly manifest: CiHostsManifest | null;
  readonly path: string | null;
  readonly entries: ReadonlyArray<CiHostEntry>;
}

export function loadPassHosts(ctx: PassContext): PassHosts {
  const options = { overridePath: ctx.pass.manifestPath, env: ctx.io.env };
  const loaded = loadCiHostsManifest(options);
  if (loaded.ok && loaded.manifest) {
    return { manifest: loaded.manifest, path: loaded.path, entries: loaded.manifest.hosts };
  }
  return { manifest: null, path: loaded.path, entries: readCiHostEntries(options) };
}

/** How a refusal names the manifest. */
export const manifestName = (hosts: PassHosts) => hosts.path ?? "ci-hosts.json";

/** This host, as the manifest names it (by name or ssh name, whatever the case or the domain). */
export function passSelfHost(ctx: PassContext, hosts: PassHosts): string {
  const h = (ctx.pass.hostname().split(".")[0] ?? "").toLowerCase();
  return (
    hosts.entries.find((e) => e.name.toLowerCase() === h || (e.ssh ?? "").toLowerCase() === h)
      ?.name ?? ""
  );
}

/** The queue host: the one the manifest reaches without ssh. */
export function passLocalHost(hosts: PassHosts): string {
  return hosts.entries.find((e) => !e.ssh)?.name ?? "";
}

export function passHostDeclared(hosts: PassHosts, name: string): boolean {
  return hosts.entries.some((e) => e.name === name);
}

/** SHIP_QUEUE_REMOTE_WORKERS names a subset (`none`: no remote host); unset, every ssh host. */
function remoteWorkers(ctx: PassContext, hosts: PassHosts): ReadonlyArray<string> {
  const named = ctx.io.env.SHIP_QUEUE_REMOTE_WORKERS;
  if (named === undefined) return hosts.entries.filter((e) => e.ssh).map((e) => e.name);
  return named === "none" ? [] : named.split(/\s+/).filter(Boolean);
}

/** HOST's data root, with `~` this user's home; empty when the manifest does not declare it. */
export function passDataRoot(ctx: PassContext, hosts: PassHosts, name: string): string {
  const entry = hosts.entries.find((e) => e.name === name);
  return entry ? expandDataRoot(entry.data_root, ctx.io.env.HOME ?? NodeOS.homedir()) : "";
}

/** The tools this run has, probed as the queue probes a host, on the run's own PATH. */
export async function probeThisHost(
  ctx: PassContext,
  hosts: PassHosts,
  dataRoot: string,
): Promise<Record<string, string> | null> {
  if (!hosts.manifest) return null;
  const res = await ctx.deps.run({
    command: "bash",
    args: ["-c", buildHostProbeScript(hosts.manifest)],
    cwd: ctx.io.env.HOME ?? NodeOS.homedir(),
    env: buildToolchainEnv(ctx.io.env, { dataRoot }),
    replaceEnv: true,
    stdin: "",
    timeoutMs: 120_000,
  });
  if (res.exitCode !== 0 || !res.stdout.includes("\t")) return null;
  const probe = stripHostMetaProbeKeys(parseProbeOutput(res.stdout));
  return Object.keys(probe).length > 0 ? probe : null;
}

/** Every tool the job needs: the declared ones, and docker for a declared service. */
export function passJobSpecs(decl: ShipDeclaration): ReadonlyArray<string> {
  return [...decl.ciTools, ...(decl.ciServices.length > 0 ? ["docker"] : [])].filter(Boolean);
}

/** Why the record from HOST with TOOLS does not stand for this repo's run; `null` when it does. */
export function judgeRecordHost(
  hosts: PassHosts,
  decl: ShipDeclaration,
  host: string,
  tools: Readonly<Record<string, string>>,
): string | null {
  if (!passHostDeclared(hosts, host)) {
    return `its host ${host} is not a CI host in ${NodePath.basename(manifestName(hosts))}`;
  }
  if (decl.ciArch.length > 0) {
    const arch = tools.__arch ? normalizeArch(tools.__arch) : "";
    if (!decl.ciArch.includes(arch || "?")) {
      return `its host ${host} is ${arch || "of an architecture its record does not say"}; the CI runs on ${decl.ciArch.join(" ")} only (ship_ci_arch)`;
    }
  }
  if (!hosts.manifest) return `the tools of its host ${host} cannot be judged`;
  const lacks = computeHostLacks(hosts.manifest, tools, "base", passJobSpecs(decl));
  return lacks.length > 0 ? `its host ${host} lacked ${lacks.join("; ")}` : null;
}

/**
 * The pull: each CI host's claims (this host's own outbox, a remote host's through its installed
 * ship-queue), written to the store as that host's. The count of claims taken.
 */
export async function passPull(
  ctx: PassContext,
  hosts: PassHosts,
  only?: string | undefined,
): Promise<number> {
  const local = passLocalHost(hosts);
  const names = [local, ...remoteWorkers(ctx, hosts).filter((n) => n !== local)].filter(Boolean);
  let total = 0;
  for (const name of names) {
    if (only && only !== name) continue;
    let out: string;
    if (name === local) {
      out = [...dumpPassClaims(passOutboxDir(ctx.root), ctx.pass.nowEpochSec()), "END"].join("\n");
    } else {
      const entry = hosts.entries.find((e) => e.name === name);
      if (!entry?.ssh) continue;
      const res = await ctx.pass
        .runRemote(entry.ssh, `${buildToolchainShellSetup()}; ship-queue pass outbox`, {
          stdin: "",
          timeoutMs: PASS_PULL_TIMEOUT_MS,
        })
        .catch(() => null);
      if (!res || res.exitCode !== 0) continue;
      out = res.stdout.replace(/\n+$/, "");
    }
    // A whole answer ends with END.
    if (!out.endsWith("\nEND") && out !== "END") continue;
    try {
      total += ingestPassClaims({
        storeDir: passStoreDir(ctx.root),
        host: name,
        lines: out.split("\n"),
        nowEpochSec: ctx.pass.nowEpochSec(),
      });
    } catch {
      // A host name the store refuses takes nothing.
    }
  }
  return total;
}

export type PassExceptionsSyncResult =
  | { readonly kind: "ok" }
  | { readonly kind: "unreachable"; readonly detail: string }
  | { readonly kind: "refused"; readonly detail: string };

/** A hand run on another host asks the queue host to push its owner `exceptions.json` here first. */
export async function askQueueHostToSyncExceptions(
  ctx: PassContext,
  queueHost: string,
  self: string,
): Promise<PassExceptionsSyncResult> {
  const res = await ctx.pass
    .runRemote(
      queueHost,
      `${buildToolchainShellSetup()}; ship-queue hosts sync ${shellSingleQuote(self)} --exceptions-only`,
      { stdin: "", timeoutMs: PASS_PULL_TIMEOUT_MS },
    )
    .catch((err: unknown) => ({
      exitCode: 255,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    }));
  if (res.exitCode === 0) return { kind: "ok" };
  const detail =
    (res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`).split("\n").at(-1) ?? "";
  if (/exceptions\.json:/i.test(res.stderr)) {
    return { kind: "refused", detail };
  }
  return { kind: "unreachable", detail };
}

/** A hand run on another host asks the queue host to take its claim now. */
export async function askQueueHostToPull(
  ctx: PassContext,
  queueHost: string,
  self: string,
): Promise<boolean> {
  const res = await ctx.pass
    .runRemote(
      queueHost,
      `${buildToolchainShellSetup()}; ship-queue pass pull ${shellSingleQuote(self)}`,
      { stdin: "", timeoutMs: PASS_PULL_TIMEOUT_MS },
    )
    .catch(() => null);
  return res?.exitCode === 0;
}
