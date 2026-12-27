import { requestGuardGrant, useGuardGrant } from "@t3tools/guard-protocol/client";
import type {
  GuardRootProvisionSource,
  GuardRootProvisionSpec,
} from "@t3tools/guard-protocol/root-provision-request";

import { normalizeArch, type CiHostEntry, type CiHostsManifest } from "./ciHosts.ts";
import { HOST_PREFIX_POLICY_REPO } from "./hostPrefixPolicy.ts";
import {
  buildRootGrantRequest,
  buildWslProvisionLines,
  expandRootCommand,
  rootCommandOf,
  SELF_SUDO_TOKEN,
  type RootGrantRequest,
} from "./rootGrant.ts";
import type { HostToolDrift, ToolDriftReport } from "./toolDrift.ts";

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
  readonly rootProvision?: GuardRootProvisionSpec | undefined;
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
    const cmd = rootCommandOf(input.manifest.toolchain[tool], hostOs);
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

function formatBoundedList(items: ReadonlyArray<string>, maxItems: number): string {
  if (items.length <= maxItems) return items.join(", ");
  return `${items.slice(0, maxItems).join(", ")} +${items.length - maxItems} more`;
}

function requiredToolNames(specs: ReadonlyArray<string>): Set<string> {
  const out = new Set<string>();
  for (const spec of specs) {
    const at = spec.indexOf("@");
    out.add(at >= 0 ? spec.slice(0, at) : spec);
  }
  return out;
}

export function buildRootDriftProvisionContext(input: {
  readonly source: GuardRootProvisionSource;
  readonly manifest: CiHostsManifest;
  readonly report: ToolDriftReport;
  readonly hostDrift: HostToolDrift;
  readonly grantPlan: HostRootGrantPlan;
  readonly cooldownMinutes: number;
}): { readonly rootProvision: GuardRootProvisionSpec; readonly reason: string } {
  const affectedRepos = [
    ...new Set(input.hostDrift.affectedRepos.filter((r) => r !== HOST_PREFIX_POLICY_REPO)),
  ].toSorted();
  const affectedSet = new Set(affectedRepos);
  const affectedStatuses = input.report.repos.filter((r) => affectedSet.has(r.repo));
  const zeroRepos = affectedStatuses.filter((r) => r.zeroSatisfyingHosts);
  const strandedRepos = affectedStatuses.filter(
    (r) => !r.zeroSatisfyingHosts && r.strandedOnSingleHost,
  );
  const otherRepos = affectedStatuses.filter(
    (r) => !r.zeroSatisfyingHosts && !r.strandedOnSingleHost,
  );

  const relevantRequiredTools = new Set<string>();
  const relevantEligibleHosts = new Set<string>();
  for (const status of affectedStatuses) {
    for (const tool of requiredToolNames(status.requiredTools)) relevantRequiredTools.add(tool);
    for (const h of status.eligibleHosts) relevantEligibleHosts.add(h);
  }

  const peerNotes: string[] = [];
  for (const offHost of input.report.offHosts) {
    if (offHost !== input.hostDrift.host) peerNotes.push(`${offHost}: off`);
  }
  for (const unreachable of input.report.unreachableHosts) {
    if (unreachable !== input.hostDrift.host) peerNotes.push(`${unreachable}: unreachable`);
  }
  for (const peer of input.report.hosts) {
    if (peer.host === input.hostDrift.host) continue;
    const touchesAffected =
      peer.affectedRepos.some((r) => affectedSet.has(r)) || relevantEligibleHosts.has(peer.host);
    if (!touchesAffected) continue;
    const relevantMissing =
      relevantRequiredTools.size > 0
        ? peer.missing.filter((m) => relevantRequiredTools.has(m.tool))
        : peer.missing;
    const shownMissing = relevantMissing.length > 0 ? relevantMissing : peer.missing;
    if (shownMissing.length === 0) continue;
    peerNotes.push(
      `${peer.host}: missing ${formatBoundedList(
        shownMissing.map((m) => m.tool),
        3,
      )}`,
    );
  }

  const boundedPeers =
    peerNotes.length <= 6
      ? peerNotes
      : [...peerNotes.slice(0, 6), `+${peerNotes.length - 6} more hosts`];
  const peerSuffix = boundedPeers.length > 0 ? ` (${boundedPeers.join("; ")})` : "";

  let whyNow: string;
  let urgencySuffix = "";
  if (zeroRepos.length > 0) {
    const names = formatBoundedList(
      zeroRepos.map((r) => r.repo),
      4,
    );
    const verb = zeroRepos.length === 1 ? "has" : "have";
    const extraStranded =
      strandedRepos.length > 0
        ? ` ${formatBoundedList(
            strandedRepos.map((r) => r.repo),
            3,
          )} stranded on 1 CI host.`
        : "";
    whyNow = `${names} ${verb} 0 satisfying CI hosts${peerSuffix}.${extraStranded}`;
    urgencySuffix = " (0 satisfying CI hosts)";
  } else if (strandedRepos.length > 0) {
    const names = formatBoundedList(
      strandedRepos.map((r) => r.repo),
      4,
    );
    const verb = strandedRepos.length === 1 ? "is" : "are";
    const strandedHosts = [
      ...new Set(strandedRepos.map((r) => r.strandedHost).filter(Boolean) as string[]),
    ];
    const hostClause = strandedHosts.length === 1 ? ` (${strandedHosts[0]})` : "";
    whyNow = `${names} ${verb} stranded on 1 CI host${hostClause}${peerSuffix}.`;
    urgencySuffix = " (stranded on 1 CI host)";
  } else if (otherRepos.length > 0) {
    const names = formatBoundedList(
      otherRepos.map((r) => r.repo),
      4,
    );
    const verb = otherRepos.length === 1 ? "declares" : "declare";
    const satisfying = [
      ...new Set(
        otherRepos.flatMap((r) => r.satisfyingHosts).filter((h) => h !== input.hostDrift.host),
      ),
    ].toSorted();
    const satNote =
      satisfying.length > 0 ? `; currently satisfied on ${formatBoundedList(satisfying, 4)}` : "";
    whyNow = `${names} ${verb} ${input.grantPlan.tools.join(", ")}, which ${input.hostDrift.host} lacks${satNote}${peerSuffix}.`;
  } else {
    whyNow = `${input.hostDrift.host} lacks cataloged CI tools (${input.grantPlan.tools.join(", ")})${peerSuffix}.`;
  }

  const optionalTools = input.grantPlan.tools.filter(
    (tool) => input.manifest.toolchain[tool]?.optional === true,
  );
  const toolsList = input.grantPlan.tools.join(", ");
  const reposClause = affectedRepos.length > 0 ? ` for ${formatBoundedList(affectedRepos, 4)}` : "";
  const reason = `Install ${toolsList} on ${input.hostDrift.host}${reposClause}${urgencySuffix}`;

  const rootProvision: GuardRootProvisionSpec = {
    source: input.source,
    host: input.hostDrift.host,
    ...(input.hostDrift.os ? { os: input.hostDrift.os } : {}),
    ...(input.hostDrift.arch ? { arch: input.hostDrift.arch } : {}),
    tools: [...input.grantPlan.tools],
    ...(optionalTools.length > 0 ? { optionalTools } : {}),
    affectedRepos,
    whyNow,
    commands: [...input.grantPlan.grantLines],
    automatedRoot: input.grantPlan.automatedRoot,
    cooldownMinutes: Math.max(1, Math.min(1440, Math.round(input.cooldownMinutes))),
  };

  return { rootProvision, reason };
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
  const hostOs = (input.probe.__os ?? "").trim().toLowerCase();
  const hostArch = normalizeArch(input.probe.__arch ?? "");
  const optionalTools = plan.tools.filter(
    (tool) => input.manifest.toolchain[tool]?.optional === true,
  );
  const rootProvision: GuardRootProvisionSpec = {
    source: "cli-provision",
    host: input.host.name,
    ...(hostOs ? { os: hostOs } : {}),
    ...(hostArch ? { arch: hostArch } : {}),
    tools: [...plan.tools],
    ...(optionalTools.length > 0 ? { optionalTools } : {}),
    affectedRepos: [],
    whyNow: `Manual root provisioning requested on ${input.host.name} for ${plan.tools.join(", ")}.`,
    commands: [...plan.grantLines],
    automatedRoot: plan.automatedRoot,
  };
  return input.requestRootApproval({
    host: input.host.name,
    queueRoot: input.queueRoot,
    request: plan.request,
    grantLines: plan.grantLines,
    tools: plan.tools,
    automatedRoot: plan.automatedRoot,
    reason: `Provision root tools (${plan.tools.join(", ")}) on CI host ${input.host.name}`,
    rootProvision,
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
      const rcmd = rootCommandOf(input.manifest.toolchain[toolName], input.probe.__os);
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
