// @effect-diagnostics nodeBuiltinImport:off - Owner sudo/root approval planning and guard-protocol client for CI host tool-drift reconciliation.
import { requestGuardGrant, useGuardGrant } from "@t3tools/guard-protocol/client";

import type { CiHostEntry, CiHostsManifest } from "./ciHosts.ts";
import {
  buildRootGrantRequest,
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
  readonly request: RootGrantRequest;
  readonly grantLines: ReadonlyArray<string>;
  readonly tools: ReadonlyArray<string>;
  readonly automatedRoot: boolean;
  readonly reason: string;
}

export interface RootDriftApprovalResult {
  readonly approved: boolean;
  readonly approvedBy?: string | undefined;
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
  const grantableTools = input.rootTools.filter((tool) =>
    Boolean(rootCommandOf(input.manifest.toolchain[tool], hostOs)),
  );
  if (grantableTools.length === 0) return null;
  const home = input.probe.__home?.trim() || "/root";
  const wslToken = input.host.wsl ?? (input.host.sudo ? SELF_SUDO_TOKEN : "");
  const request = buildRootGrantRequest(input.manifest.toolchain, [
    {
      host: input.host.name,
      ssh: input.host.ssh ?? "",
      home,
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

/** Owner root-grant approval via `@t3tools/guard-protocol` (`owner-check` content-bound grant). */
export function makeGuardProtocolRootDriftApproval(options?: {
  readonly socketPath?: string | undefined;
}): RootDriftApprovalFn {
  const socket = options?.socketPath ? { socketPath: options.socketPath } : {};
  return async (input) => {
    const command = [
      "ship-queue",
      "hosts",
      "root-provision",
      input.host,
      input.request.request,
      ...input.tools,
    ];
    const cwd = process.cwd();
    const used = await useGuardGrant({
      guard: "owner-check",
      command,
      cwd,
      ...socket,
    });
    if (used.ok) {
      return { approved: true, approvedBy: used.approvedBy ?? "human" };
    }
    const modeNote = input.automatedRoot
      ? "Approve to run automatically on this host"
      : "Approve and run these sudo commands on this host";
    const refusal = `Root apt package install needed on CI host ${input.host} (${input.tools.join(", ")}). ${modeNote}: ${input.grantLines.join("; ")}`;
    const requested = await requestGuardGrant({
      guard: "owner-check",
      command,
      cwd,
      refusal,
      proposedReason: input.reason,
      ...socket,
    });
    if (requested.ok) {
      return { approved: true, approvedBy: requested.approvedBy ?? "human" };
    }
    return {
      approved: false,
      error: requested.error ?? requested.reason ?? "owner root approval denied or unavailable",
    };
  };
}

export const guardProtocolRootDriftApproval: RootDriftApprovalFn =
  makeGuardProtocolRootDriftApproval();
