// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Transfers git worktree bundles and executes declared CI steps on a linked T3 PeerLink worker without SSH.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ShipQueueCiRunRequest } from "@t3tools/guard-protocol/ship-queue-ci-types";
import {
  forwardShipQueueCommand,
  SHIP_QUEUE_FORWARD_MAX_BUNDLE_BYTES,
  SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
} from "@t3tools/guard-protocol/ship-queue-forward";

import { evidenceDir, unpackEvidence } from "./ciEvidence.ts";
import type { CiHostEntry } from "./ciHosts.ts";
import type { RemoteCiResult, RemoteStep } from "./ciRemote.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { git } from "./gitQueries.ts";
import type { RemotePassProof } from "./remotePassProof.ts";
import type { StepJobContext } from "./stepRunner.ts";
import type { ProcessResult, ProcessRunner } from "./types.ts";

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const GH_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const CANCEL_POLL_MS = 250;

export interface PeerLinkCiInput {
  readonly host: CiHostEntry & { readonly peerEnvironmentId: string };
  readonly decl: ShipDeclaration;
  readonly ctx: StepJobContext & { readonly ontoSha: string; readonly tipSha: string };
  readonly body: string;
  readonly steps: ReadonlyArray<RemoteStep>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly ciTools?: ReadonlyArray<string> | undefined;
  readonly serviceNames?: ReadonlyArray<string> | undefined;
  readonly onServiceTiming?: ((name: string, ms: number, ok: boolean) => void) | undefined;
  readonly includePassProof?: boolean | undefined;
  readonly run: ProcessRunner;
  readonly log: (text: string) => void;
  readonly isCancelled?: (() => boolean) | undefined;
  readonly onStep: (step: RemoteStep, res: ProcessResult, ms: number) => boolean;
  readonly socketPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly allowTestOverride?: boolean | undefined;
}

async function createCiBundleBase64(input: {
  readonly run: ProcessRunner;
  readonly worktree: string;
  readonly jobId: string;
  readonly ontoSha: string;
  readonly tipSha: string;
  readonly mode: "delta" | "full";
}): Promise<
  | { readonly ok: true; readonly bundleBase64: string; readonly bytes: number }
  | { readonly ok: false; readonly detail: string }
> {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-peer-ci-bundle-"));
  const bundlePath = NodePath.join(tmpDir, `${NodeCrypto.randomBytes(6).toString("hex")}.bundle`);
  const tempBaseRef = `refs/ci-bundle/${input.jobId}/base`;
  const tempTipRef = `refs/ci-bundle/${input.jobId}/tip`;
  try {
    const r1 = await git(input.run, input.worktree, ["update-ref", tempBaseRef, input.ontoSha]);
    const r2 = await git(input.run, input.worktree, ["update-ref", tempTipRef, input.tipSha]);
    if (r1.exitCode !== 0 || r2.exitCode !== 0) {
      return { ok: false, detail: "failed to prepare temporary bundle refs" };
    }
    const bundleArgs =
      input.mode === "delta"
        ? ["bundle", "create", bundlePath, tempBaseRef, tempTipRef, `^${input.ontoSha}~1`]
        : ["bundle", "create", bundlePath, tempBaseRef, tempTipRef];
    let created = await git(input.run, input.worktree, bundleArgs);
    if (created.exitCode !== 0 && input.mode === "delta") {
      // Root commit or shallow base has no ontoSha~1: fall back directly to full bundle.
      created = await git(input.run, input.worktree, [
        "bundle",
        "create",
        bundlePath,
        tempBaseRef,
        tempTipRef,
      ]);
    }
    if (created.exitCode !== 0) {
      return {
        ok: false,
        detail: `git bundle create failed: ${(created.stderr || created.stdout).trim() || `exit ${created.exitCode}`}`,
      };
    }
    const bytes = NodeFS.readFileSync(bundlePath);
    if (bytes.byteLength === 0) {
      return { ok: false, detail: "git bundle was empty" };
    }
    if (bytes.byteLength > SHIP_QUEUE_FORWARD_MAX_BUNDLE_BYTES) {
      return {
        ok: false,
        detail: `git bundle (${Math.ceil(bytes.byteLength / (1024 * 1024))} MiB) exceeds PeerLink limit`,
      };
    }
    return { ok: true, bundleBase64: bytes.toString("base64"), bytes: bytes.byteLength };
  } finally {
    await git(input.run, input.worktree, ["update-ref", "-d", tempBaseRef]).catch(() => {});
    await git(input.run, input.worktree, ["update-ref", "-d", tempTipRef]).catch(() => {});
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function executeOnePeerRun(
  input: PeerLinkCiInput,
  payload: ShipQueueCiRunRequest,
): Promise<RemoteCiResult | { readonly kind: "need_full_bundle"; readonly detail: string }> {
  const abortController = new AbortController();
  const pollTimer = input.isCancelled
    ? setInterval(() => {
        if (input.isCancelled?.()) abortController.abort();
      }, CANCEL_POLL_MS)
    : null;
  pollTimer?.unref?.();

  let carry = "";
  let stderrBuf = "";
  const state: {
    stepStopped: boolean;
    expectedStepIndex: number;
    failedStepSeen: boolean;
    protocolError: string | null;
    terminalResult:
      | RemoteCiResult
      | { readonly kind: "need_full_bundle"; readonly detail: string }
      | null;
  } = {
    stepStopped: false,
    expectedStepIndex: 0,
    failedStepSeen: false,
    protocolError: null,
    terminalResult: null,
  };
  const evidencePayloads: string[] = [];

  const recordProtocolError = (detail: string) => {
    if (state.protocolError === null) state.protocolError = detail;
  };

  const handleEventLine = (line: string) => {
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      recordProtocolError(`malformed NDJSON event from peer ${input.host.name}`);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      recordProtocolError(`invalid non-object stream event from peer ${input.host.name}`);
      return;
    }
    const ev = parsed as Record<string, unknown>;
    if (ev.type === "log" && typeof ev.text === "string") {
      input.log(ev.text);
    } else if (ev.type === "service_timing") {
      if (
        typeof ev.name === "string" &&
        typeof ev.ms === "number" &&
        Number.isFinite(ev.ms) &&
        ev.ms >= 0 &&
        typeof ev.ok === "boolean"
      ) {
        input.onServiceTiming?.(ev.name, ev.ms, ev.ok);
      } else {
        recordProtocolError(`malformed service_timing event from peer ${input.host.name}`);
      }
    } else if (ev.type === "step") {
      if (
        typeof ev.name !== "string" ||
        typeof ev.exitCode !== "number" ||
        !Number.isInteger(ev.exitCode) ||
        typeof ev.stdout !== "string" ||
        typeof ev.stderr !== "string" ||
        typeof ev.durationMs !== "number" ||
        !Number.isFinite(ev.durationMs) ||
        ev.durationMs < 0
      ) {
        recordProtocolError(`malformed step event from peer ${input.host.name}`);
        return;
      }
      const expectedStep = input.steps[state.expectedStepIndex];
      if (state.failedStepSeen || !expectedStep || expectedStep.name !== ev.name) {
        recordProtocolError(
          `unexpected step event '${ev.name}' from peer ${input.host.name} (expected '${expectedStep?.name ?? "none"}')`,
        );
        return;
      }
      state.expectedStepIndex += 1;
      if (ev.exitCode !== 0) state.failedStepSeen = true;
      if (!state.stepStopped) {
        const res: ProcessResult = {
          exitCode: ev.exitCode,
          stdout: ev.stdout,
          stderr: ev.stderr,
        };
        if (!input.onStep(expectedStep, res, ev.durationMs)) {
          state.stepStopped = true;
        }
      }
    } else if (ev.type === "evidence" && typeof ev.base64 === "string" && ev.base64) {
      evidencePayloads.push(ev.base64);
    } else if (ev.type === "result") {
      if (ev.kind === "ran") {
        const rawProof =
          ev.passProof && typeof ev.passProof === "object" && !Array.isArray(ev.passProof)
            ? (ev.passProof as Record<string, unknown>)
            : null;
        const passProof: RemotePassProof | undefined =
          rawProof &&
          typeof rawProof.head === "string" &&
          typeof rawProof.clean === "boolean" &&
          rawProof.tools &&
          typeof rawProof.tools === "object" &&
          !Array.isArray(rawProof.tools)
            ? {
                head: rawProof.head,
                clean: rawProof.clean,
                tools: rawProof.tools as Readonly<Record<string, string>>,
              }
            : undefined;
        state.terminalResult = { kind: "ran", ...(passProof ? { passProof } : {}) };
      } else if (ev.kind === "refused") {
        state.terminalResult = {
          kind: "refused",
          detail: typeof ev.detail === "string" ? ev.detail : "CI refused by peer",
        };
      } else if (ev.kind === "need_full_bundle") {
        state.terminalResult = {
          kind: "need_full_bundle",
          detail: typeof ev.detail === "string" ? ev.detail : "missing prerequisite",
        };
      } else {
        state.terminalResult = {
          kind: "infra",
          detail: typeof ev.detail === "string" ? ev.detail : "peer CI infra failure",
        };
      }
    } else if (ev.type !== "ping" && ev.type !== "exit") {
      recordProtocolError(
        `unknown stream event type '${String(ev.type)}' from peer ${input.host.name}`,
      );
    }
  };

  try {
    const res = await forwardShipQueueCommand(
      {
        v: SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
        op: "ci_run",
        environmentId: input.host.peerEnvironmentId,
        payload,
      },
      {
        stdout: (chunk) => {
          const text = carry + chunk;
          const lines = text.split("\n");
          carry = lines.pop() ?? "";
          for (const line of lines) handleEventLine(line.trim());
        },
        stderr: (chunk) => {
          stderrBuf += chunk;
        },
      },
      {
        socketPath: input.socketPath,
        env: input.env,
        allowTestOverride: input.allowTestOverride,
        signal: abortController.signal,
      },
    );
    if (carry.trim()) handleEventLine(carry.trim());
    for (const b64 of evidencePayloads) {
      const dest = evidenceDir(input.ctx.queueRoot, input.ctx.jobId, input.host.name);
      const out = await unpackEvidence({ run: input.run, base64: b64, dest });
      input.log(
        out.ok
          ? `CI evidence from ${input.host.name}: ${dest} (${out.files} file(s); kept and dropped: ${dest}/.ship-queue-evidence.txt)`
          : `no CI evidence came back from ${input.host.name} (${out.why})`,
      );
    }
    if (state.terminalResult) {
      if (state.terminalResult.kind === "ran") {
        if (state.protocolError !== null) {
          return { kind: "infra", detail: state.protocolError };
        }
        if (!state.failedStepSeen && state.expectedStepIndex !== input.steps.length) {
          return {
            kind: "infra",
            detail: `peer ${input.host.name} returned ran with incomplete step results (${state.expectedStepIndex}/${input.steps.length})`,
          };
        }
      }
      return state.terminalResult;
    }
    if (res.kind !== "forwarded") {
      return {
        kind: "infra",
        detail: `PeerLink forward socket ${res.kind} for ${input.host.name}`,
      };
    }
    return {
      kind: "infra",
      detail: `${input.host.name} ended without CI result (exit ${res.exitCode}): ${stderrBuf.trim() || "connection closed"}`,
    };
  } finally {
    if (pollTimer) clearInterval(pollTimer);
  }
}

/**
 * Runs declared CI steps on a T3 PeerLink worker without SSH:
 * transfers the branch commits via git bundle (delta first, retrying once with a full bundle
 * when a credential-free worker bootstrapped an empty checkout), clones/bootstraps the repo on
 * demand on the peer, and streams back step results, evidence, and pass proof.
 */
export async function runPeerLinkCi(input: PeerLinkCiInput): Promise<RemoteCiResult> {
  const { host, decl, ctx } = input;
  const ghRepo = decl.ghRepo || ctx.ghRepo || "";
  const repoName = decl.repo || ghRepo.split("/")[1] || "";
  if (
    !NAME_RE.test(repoName) ||
    repoName === "." ||
    repoName === ".." ||
    repoName.startsWith("-") ||
    !GH_REPO_RE.test(ghRepo) ||
    !NAME_RE.test(ctx.jobId)
  ) {
    return { kind: "infra", detail: `repo '${repoName}' or '${ghRepo}' is not a safe remote path` };
  }

  for (const mode of ["delta", "full"] as const) {
    const bundle = await createCiBundleBase64({
      run: input.run,
      worktree: ctx.worktree,
      jobId: ctx.jobId,
      ontoSha: ctx.ontoSha,
      tipSha: ctx.tipSha,
      mode,
    });
    if (!bundle.ok) {
      return { kind: "infra", detail: bundle.detail };
    }
    const payload: ShipQueueCiRunRequest = {
      jobId: ctx.jobId,
      repo: ghRepo,
      repoName,
      branch: ctx.branch,
      baseRef: decl.baseRef || ctx.baseRef || "origin/main",
      baseSha: ctx.baseSha,
      ontoSha: ctx.ontoSha,
      tipSha: ctx.tipSha,
      bundleBase64: bundle.bundleBase64,
      body: input.body,
      steps: input.steps.map((s) => ({
        name: s.name,
        cmdline: s.cmdline,
        withholdSecrets: s.withholdSecrets,
        timeoutMs: s.timeoutMs,
        ...(s.stamp !== undefined ? { stamp: s.stamp } : {}),
      })),
      secrets: input.secrets,
      ...(ctx.ciEnvFile ? { ciEnvFile: ctx.ciEnvFile } : {}),
      ciEvidence: decl.ciEvidence,
      passExcludes: decl.passExcludes,
      ciTools: input.ciTools ?? decl.ciTools,
      ciServices: input.serviceNames ?? decl.ciServices,
      ...(decl.ciPaths.length > 0 ? { ciPaths: decl.ciPaths } : {}),
      ...(ctx.ciCores !== undefined ? { ciCores: ctx.ciCores } : {}),
      ...(ctx.ciWorkers !== undefined ? { ciWorkers: ctx.ciWorkers } : {}),
      ...(ctx.ownerApproved !== undefined ? { ownerApproved: ctx.ownerApproved } : {}),
      ...(ctx.approvedGates ? { approvedGates: ctx.approvedGates } : {}),
      ...(ctx.verifiedOpenIssues ? { verifiedOpenIssues: ctx.verifiedOpenIssues } : {}),
      ...(ctx.pr !== undefined ? { pr: ctx.pr } : {}),
      ...(ctx.jobsBehind !== undefined ? { jobsBehind: ctx.jobsBehind } : {}),
      ...(input.includePassProof ? { includePassProof: true } : {}),
    };
    const outcome = await executeOnePeerRun(input, payload);
    if (outcome.kind === "need_full_bundle" && mode === "delta") {
      input.log(`${host.name} bootstrapped ${ghRepo} without origin history; sending full bundle`);
      continue;
    }
    if (outcome.kind === "need_full_bundle") {
      return { kind: "infra", detail: outcome.detail };
    }
    return outcome;
  }
  return { kind: "infra", detail: `exhausted bundle modes for ${host.name}` };
}
