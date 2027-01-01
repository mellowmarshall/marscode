import { requestGuardGrant, useGuardGrant } from "@t3tools/guard-protocol/client";

import type { CiHostEntry, CiHostsManifest } from "./ciHosts.ts";
import { isToolOutOfScope } from "./ciToolVersion.ts";
import { HOST_PREFIX_POLICY_REPO } from "./hostPrefixPolicy.ts";
import {
  buildRootGrantRequest,
  buildWslProvisionLines,
  expandRootCommand,
  rootCommandOf,
  SELF_SUDO_TOKEN,
  type RootGrantRequest,
} from "./rootGrant.ts";

export interface HostRootGrantPlan {
  readonly request: RootGrantRequest;
  readonly grantLines: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<string>;
  readonly automatedRoot: boolean;
}

export interface RootDriftApprovalInput {
  readonly host: string;
  readonly queueRoot: string;
  readonly request: RootGrantRequest;
  readonly grantLines: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<string>;
  readonly automatedRoot: boolean;
  readonly reason: string;
}

export interface RootDriftApprovalResult {
  readonly approved: boolean;
  readonly approvedBy?: string | undefined;
  /** True when approval failed due to broker unavailability or missing thread context (never suppress retries). */
  readonly transient?: boolean | undefined;
  readonly error?: string | undefined;
}

/** Injectable owner root-approval hook for CI host drift reconciliation. */
export type RootDriftApprovalFn = (
  input: RootDriftApprovalInput,
) => Promise<RootDriftApprovalResult>;

/** Plans a deterministic root-grant request for one drifted host's root-required tools. */
export function buildHostRootGrantPlan(input: {
  readonly manifest: CiHostsManifest;
  readonly host: CiHostEntry;
  readonly probe: Readonly<Record<string, string>>;
  readonly rootTools: ReadonlyArray<string>;
}): HostRootGrantPlan | null {
  const hostOs = (input.probe.__os ?? "").trim().toLowerCase();
  const home = input.probe.__home?.trim() ?? "";
  const grantableTools: string[] = [];
  for (const tool of input.rootTools) {
    const spec = input.manifest.toolchain[tool];
    if (spec && isToolOutOfScope(spec, hostOs, input.probe.__arch)) continue;
    const cmd = rootCommandOf(spec, hostOs);
    if (!cmd) continue;
    if (cmd.includes("~/") && !home) return null;
    grantableTools.push(tool);
  }
  if (grantableTools.length === 0) return null;
  const wslToken = input.host.wsl ?? (input.host.sudo ? SELF_SUDO_TOKEN : "");
  const request = buildRootGrantRequest(input.manifest.toolchain, [
    {
      host: input.host.name,
      ssh: input.host.ssh ?? "",
      home: home || "/nonexistent",
      os: hostOs,
      tools: grantableTools,
      ...(wslToken ? { wsl: wslToken } : {}),
    },
  ]);
  const entry = request.hosts[0];
  if (!entry) return null;
  const grantLines = entry.ssh ? entry.grant : entry.local;
  return {
    request,
    grantLines,
    tools: grantableTools,
    automatedRoot: Boolean(input.host.wsl || input.host.sudo),
  };
}

/** Canonical command argv representing one host root-drift approval grant. */
export function rootDriftApprovalCommand(
  input: Pick<RootDriftApprovalInput, "host" | "request" | "tools">,
): ReadonlyArray<string> {
  return [
    "ship-queue",
    "hosts",
    "root-provision",
    input.host,
    input.request.request,
    ...input.tools,
  ];
}

export function formatRootDriftApprovalReason(
  host: string,
  tools: ReadonlyArray<string>,
  affectedRepos: ReadonlyArray<string>,
): string {
  const repos = [...new Set(affectedRepos.filter((r) => r !== HOST_PREFIX_POLICY_REPO))].toSorted();
  const suffix = repos.length > 0 ? ` for ${repos.join(", ")}` : "";
  return `Install cataloged CI apt tools (${tools.join(", ")}) on ${host}${suffix}`;
}

/** Human-readable refusal prompt describing the exact sudo/apt commands to approve. */
export function rootDriftApprovalRefusal(
  input: Pick<RootDriftApprovalInput, "host" | "tools" | "automatedRoot" | "grantLines">,
): string {
  const modeNote = input.automatedRoot
    ? "Approve to run automatically on this host"
    : "Approve and run these sudo commands on this host";
  return `Root apt package install needed on CI host ${input.host} (${input.tools.join(", ")}). ${modeNote}: ${input.grantLines.join("; ")}`;
}

/** Owner root-grant approval via `@t3tools/guard-protocol` (`owner-check` content-bound grant). */
export function makeGuardProtocolRootDriftApproval(options?: {
  readonly socketPath?: string | undefined;
}): RootDriftApprovalFn {
  const socket = options?.socketPath ? { socketPath: options.socketPath } : {};
  return async (input) => {
    const command = rootDriftApprovalCommand(input);
    const cwd = input.queueRoot;
    const used = await useGuardGrant({
      guard: "owner-check",
      command,
      cwd,
      ...socket,
    });
    if (used.ok) {
      return { approved: true, approvedBy: used.approvedBy ?? "human" };
    }
    const requested = await requestGuardGrant({
      guard: "owner-check",
      command,
      cwd,
      refusal: rootDriftApprovalRefusal(input),
      proposedReason: input.reason,
      ...socket,
    });
    if (requested.ok) {
      return { approved: true, approvedBy: requested.approvedBy ?? "human" };
    }
    const err = requested.error ?? requested.reason ?? "owner root approval denied or unavailable";
    const transient =
      requested.errCode === "unreachable" ||
      requested.errCode === "timeout" ||
      err.includes("verified thread_id");
    return { approved: false, transient, error: err };
  };
}

export const guardProtocolRootDriftApproval: RootDriftApprovalFn =
  makeGuardProtocolRootDriftApproval();

/** Prompts the owner through `requestRootApproval` before running root provisioning commands on `host`. */
export async function authorizeHostRootProvision(input: {
  readonly queueRoot: string;
  readonly manifest: CiHostsManifest;
  readonly host: CiHostEntry;
  readonly probe: Readonly<Record<string, string>>;
  readonly tools: ReadonlyArray<string>;
  readonly requestRootApproval: RootDriftApprovalFn;
}): Promise<RootDriftApprovalResult> {
  const plan = buildHostRootGrantPlan({
    manifest: input.manifest,
    host: input.host,
    probe: input.probe,
    rootTools: input.tools,
  });
  if (!plan) {
    return { approved: false, error: "unable to build root grant plan for requested tools" };
  }
  return input.requestRootApproval({
    host: input.host.name,
    queueRoot: input.queueRoot,
    request: plan.request,
    grantLines: plan.grantLines,
    tools: plan.tools,
    automatedRoot: plan.automatedRoot,
    reason: `Provision root tools (${plan.tools.join(", ")}) on CI host ${input.host.name}`,
  });
}

/** Plans, optionally authorizes via broker, and executes root provisioning commands for one host. */
export async function runHostRootProvision(input: {
  readonly queueRoot: string;
  readonly manifest: CiHostsManifest;
  readonly host: CiHostEntry;
  readonly probe: Readonly<Record<string, string>>;
  readonly lackingNames: ReadonlySet<string>;
  readonly onlyNames: ReadonlySet<string> | null;
  readonly allowRoot: boolean;
  readonly allowedRootSet: ReadonlySet<string> | null;
  readonly requestRootApproval?: RootDriftApprovalFn | undefined;
  readonly execCmd: (
    cmd: string,
  ) => Promise<{ readonly exitCode: number; readonly stderr: string }>;
  readonly onProgress?: ((line: string) => void) | undefined;
}): Promise<{
  readonly installedTools: ReadonlyArray<string>;
  readonly skippedRootTools: ReadonlyArray<string>;
  readonly failed: string;
}> {
  const installedTools: string[] = [];
  const skippedRootTools: string[] = [];
  let failed = "";
  const selfRootToken = input.allowRoot
    ? (input.host.wsl ?? (input.host.sudo ? SELF_SUDO_TOKEN : ""))
    : "";
  if (!selfRootToken || !input.probe.__os || !input.probe.__home) {
    return { installedTools, skippedRootTools, failed };
  }
  const rootCmds: string[] = [];
  const rootToolsAttempted: string[] = [];
  try {
    for (const toolName of input.lackingNames) {
      if (input.onlyNames && !input.onlyNames.has(toolName)) continue;
      if (input.allowedRootSet && !input.allowedRootSet.has(toolName)) continue;
      const spec = input.manifest.toolchain[toolName];
      if (spec && isToolOutOfScope(spec, input.probe.__os, input.probe.__arch)) continue;
      const rcmd = rootCommandOf(spec, input.probe.__os);
      if (rcmd) {
        rootCmds.push(expandRootCommand(rcmd, input.probe.__home));
        rootToolsAttempted.push(toolName);
      }
    }
    if (rootCmds.length > 0 && input.requestRootApproval) {
      const verdict = await authorizeHostRootProvision({
        queueRoot: input.queueRoot,
        manifest: input.manifest,
        host: input.host,
        probe: input.probe,
        tools: rootToolsAttempted,
        requestRootApproval: input.requestRootApproval,
      });
      if (!verdict.approved) {
        skippedRootTools.push(...rootToolsAttempted);
        rootCmds.length = 0;
        input.onProgress?.(
          `PROVISION host=${input.host.name} root result=skipped: ${verdict.error ?? "owner approval denied"}`,
        );
      }
    }
    if (rootCmds.length > 0) {
      let rootOk = true;
      for (const cmd of buildWslProvisionLines(selfRootToken, rootCmds)) {
        const res = await input.execCmd(cmd);
        const line =
          res.exitCode === 0
            ? `PROVISION host=${input.host.name} root result=ran`
            : `PROVISION host=${input.host.name} root result=failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`;
        input.onProgress?.(line);
        if (res.exitCode !== 0) {
          rootOk = false;
          if (!failed) failed = line;
          break;
        }
      }
      if (rootOk) installedTools.push(...rootToolsAttempted);
    }
  } catch (err) {
    const line = `PROVISION host=${input.host.name} root result=failed: ${err instanceof Error ? err.message : String(err)}`;
    input.onProgress?.(line);
    if (!failed) failed = line;
  }
  return { installedTools, skippedRootTools, failed };
}
