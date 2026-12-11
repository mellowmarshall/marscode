// @effect-diagnostics nodeBuiltinImport:off - House stages: protected-diff approval first, then secret scan, OSV scan (with waiver modal fallback), §16 hygiene, and declaration challenge.
import * as NodeFS from "node:fs";

import {
  inspectWorktreeBundle,
  type WireGuardBundle,
} from "@t3tools/guard-protocol/bundle-inspect";
import {
  checkGuardGrant,
  notifyGuardJobMerged,
  requestGuardGrant,
  useGuardGrant,
} from "@t3tools/guard-protocol/client";
import { computeBundleKey, normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { sanitizeText } from "@t3tools/guard-protocol/protocol";
import {
  evaluatePlaybookDeclarationApproval,
  type PlaybookDeclarationApprovalDecision,
} from "@t3tools/playbook/checks";

import { isJobAdvisoriesDeferred } from "./depsGateEval.ts";
import {
  GITLEAKS_LEAKS_EXIT,
  resolveHouseGitleaksConfig,
  withGitleaksConfig,
} from "./houseSecretScan.ts";
import {
  checkOrRequestOsvWaiver,
  checkProtectedDiffStage,
  hasApprovedGitleaksConfigPath,
  hasApprovedOsvConfigPath,
  runRepoHouseStages,
} from "./houseStagesHelpers.ts";
import { appendLog, jobBodyPath } from "./jobStore.ts";
import type {
  DeclarationChallenger,
  JobRecord,
  ProcessRunner,
  SecretScanner,
  ShipGuard,
  ShipQueueDeps,
} from "./types.ts";

export type HouseResult =
  | { readonly kind: "pass" }
  | { readonly kind: "fail"; readonly reason: string }
  | {
      readonly kind: "action";
      readonly digest: string;
      readonly digestChanged: boolean;
      readonly actionKind?: "bundle" | "osv" | undefined;
      readonly osvAdvisories?: ReadonlyArray<string> | undefined;
      readonly requestId?: string | undefined;
      readonly expiresAt?: string | undefined;
    };

/** The grant command a bundled approval binds to, as the broker's inspector reads it. */
export function shipGrantCommand(worktree: string, branch: string): ReadonlyArray<string> {
  return ["ship-queue", "submit", worktree, branch];
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Full runnable `marscode-guard override ship-queue` command for a protected diff. */
export function shipOverrideCommand(input: {
  readonly worktree: string;
  readonly branch: string;
  readonly protectedPaths: ReadonlyArray<string>;
}): string {
  const refusal = `protected diff: ${input.protectedPaths.join(", ")}`;
  return [
    "marscode-guard",
    "override",
    "ship-queue",
    shellQuote(refusal),
    "--cwd",
    shellQuote(input.worktree),
    "--worktree",
    shellQuote(input.worktree),
    "--branch",
    shellQuote(input.branch),
    "--",
    "ship-queue",
    "submit",
    shellQuote(input.worktree),
    shellQuote(input.branch),
  ].join(" ");
}

const RATCHET_EVAL_TIMEOUT_MS = 10_000;
const RATCHET_CACHE_TTL_MS = 60_000;
const RATCHET_CACHE_MAX = 64;

/**
 * `#6` guard-protocol: bundle inspection, grant lookup, and OSV advisory waiver broker client.
 * The worker names its job, so the broker binds the check to that job's recorded thread.
 */
export function makeGuardProtocolGuard(options?: {
  readonly socketPath?: string | undefined;
  readonly evaluatePlaybookDeclaration?: (input: {
    readonly root: string;
    readonly baseRef: string;
    readonly tipSha?: string | undefined;
    readonly ownRepo?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<PlaybookDeclarationApprovalDecision>;
}): ShipGuard {
  const evalPlaybook = options?.evaluatePlaybookDeclaration ?? evaluatePlaybookDeclarationApproval;
  const cache = new Map<
    string,
    { readonly at: number; readonly decision: PlaybookDeclarationApprovalDecision }
  >();
  return {
    inspect: async ({ worktree, branch, baseRef, headSha, repo }) => {
      const command = shipGrantCommand(worktree, branch);
      const initial = inspectWorktreeBundle({
        guard: "ship-queue",
        command,
        cwd: worktree,
        worktree,
        branch,
        baseRef,
      });
      if (!initial || !initial.protected_paths.includes("playbook.json")) {
        return initial;
      }
      const expectedTip = headSha?.trim().toLowerCase();
      if (expectedTip && initial.commit_sha !== expectedTip) {
        return initial;
      }
      if (repo && normalizeRepoSlug(repo) !== normalizeRepoSlug(initial.repo)) {
        return initial;
      }
      const tipSha = expectedTip || initial.commit_sha;
      const cacheKey = `${worktree}\0${baseRef}\0${tipSha}\0${repo ?? ""}`;
      const now = performance.now();
      const hit = cache.get(cacheKey);
      let decision: PlaybookDeclarationApprovalDecision;
      if (hit && now - hit.at < RATCHET_CACHE_TTL_MS) {
        decision = hit.decision;
      } else {
        try {
          decision = await evalPlaybook({
            root: worktree,
            baseRef,
            tipSha,
            ownRepo: repo,
            signal: AbortSignal.timeout(RATCHET_EVAL_TIMEOUT_MS),
          });
        } catch {
          return initial;
        }
        if (decision.requiresApproval) {
          if (cache.size >= RATCHET_CACHE_MAX) cache.clear();
          cache.set(cacheKey, { at: now, decision });
        } else {
          cache.delete(cacheKey);
        }
      }
      if (!decision.requiresApproval) {
        if (initial.protected_paths.length === 1) return undefined;
        const excluded = inspectWorktreeBundle({
          guard: "ship-queue",
          command,
          cwd: worktree,
          worktree,
          branch,
          baseRef,
          excludePaths: ["playbook.json"],
        });
        if (!excluded || excluded.commit_sha !== tipSha) return initial;
        return excluded;
      }
      const firstReason = decision.reasons[0];
      if (!firstReason) return initial;
      const reason = sanitizeText(`playbook.json ratchet: ${firstReason}`, 180);
      if (!reason) return initial;
      return {
        ...initial,
        gates: initial.gates.map((g) =>
          g.gate_id === "playbook-declaration" ? { ...g, reason } : g,
        ),
      };
    },
    check: async ({ worktree, branch, bundle, jobId, consume, requestId }) => {
      const reply = await (consume ? useGuardGrant : checkGuardGrant)({
        guard: "ship-queue",
        command: shipGrantCommand(worktree, branch),
        cwd: worktree,
        bundle,
        jobId,
        ...(requestId ? { requestId } : {}),
        ...(options?.socketPath ? { socketPath: options.socketPath } : {}),
      });
      return {
        ok: reply.ok,
        reason: reply.error ?? reply.reason,
        ...(reply.requestStatus ? { requestStatus: reply.requestStatus } : {}),
      };
    },
    request: async ({ worktree, branch, bundle, jobId }) => {
      const reply = await requestGuardGrant({
        guard: "ship-queue",
        command: shipGrantCommand(worktree, branch),
        cwd: worktree,
        bundle,
        jobId,
        refusal: `protected diff: ${bundle.protected_paths.join(", ")}`,
        wait: false,
        ...(options?.socketPath ? { socketPath: options.socketPath } : {}),
      });
      return {
        ok: reply.ok,
        reason: reply.error ?? reply.reason,
        ...(reply.requestId ? { requestId: reply.requestId } : {}),
        ...(reply.expiresAt ? { expiresAt: reply.expiresAt } : {}),
      };
    },
    checkOsvWaiver: async ({ worktree, branch, advisories, jobId, consume, requestId }) => {
      const reply = await (consume ? useGuardGrant : checkGuardGrant)({
        guard: "ship-queue",
        command: shipGrantCommand(worktree, branch),
        cwd: worktree,
        osvAdvisories: advisories,
        jobId,
        ...(requestId ? { requestId } : {}),
        ...(options?.socketPath ? { socketPath: options.socketPath } : {}),
      });
      return {
        ok: reply.ok,
        reason: reply.error ?? reply.reason,
        ...(reply.requestStatus ? { requestStatus: reply.requestStatus } : {}),
      };
    },
    requestOsvWaiver: async ({ worktree, branch, advisories, summary, jobId }) => {
      const reply = await requestGuardGrant({
        guard: "ship-queue",
        command: shipGrantCommand(worktree, branch),
        cwd: worktree,
        osvAdvisories: advisories,
        jobId,
        refusal: summary,
        proposedReason: `Owner waiver for OSV advisories: ${advisories.slice(0, 6).join(", ")}`,
        wait: false,
        ...(options?.socketPath ? { socketPath: options.socketPath } : {}),
      });
      return {
        ok: reply.ok,
        reason: reply.error ?? reply.reason,
        ...(reply.requestId ? { requestId: reply.requestId } : {}),
        ...(reply.expiresAt ? { expiresAt: reply.expiresAt } : {}),
      };
    },
  };
}

export const guardProtocolGuard: ShipGuard = makeGuardProtocolGuard();

/**
 * `onMerged` hook that immediately tells the guard broker a job merged so active bundle grants for
 * that `(repo, branch)` are revoked without waiting for PR polling or TTL expiry.
 */
export function makeGuardMergedHook(options?: {
  readonly socketPath?: string | undefined;
}): (merged: { readonly job: JobRecord; readonly pr: number }) => Promise<void> {
  return async ({ job, pr }) => {
    await notifyGuardJobMerged({
      jobId: job.id,
      pr,
      ...(options?.socketPath ? { socketPath: options.socketPath } : {}),
    });
  };
}

export function protectedDiffDigest(bundle: WireGuardBundle): string {
  return computeBundleKey({
    repo: bundle.repo,
    branch: bundle.branch,
    prOrIssue: bundle.pr_or_issue,
    guard: "ship-queue",
    gateIds: bundle.gates.map((g) => g.gate_id),
    protectedPaths: bundle.protected_paths,
    protectedDiffSha256: bundle.protected_diff_sha256,
    bodySha256: bundle.body_sha256,
  });
}

/** `gitleaks` over the job's own commits using `BASE:.gitleaks.toml` (or approved HEAD config) plus house rules. */
export function gitleaksScanner(run: ProcessRunner): SecretScanner {
  return async ({ worktree, baseSha, approvedGitleaksConfigFromHead }) => {
    let res;
    try {
      const conf = await resolveHouseGitleaksConfig(
        run,
        worktree,
        approvedGitleaksConfigFromHead === true ? "HEAD" : baseSha,
      );
      res = await withGitleaksConfig(conf, (confPath) =>
        run({
          command: "gitleaks",
          args: [
            "git",
            `--log-opts=${baseSha}..HEAD`,
            "--no-banner",
            "--redact",
            "--config",
            confPath,
            "--exit-code",
            String(GITLEAKS_LEAKS_EXIT),
            ".",
          ],
          cwd: worktree,
        }),
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return [{ summary: `gitleaks is not installed or failed to run (fail-closed): ${detail}` }];
    }
    if (res.exitCode === 0) return [];
    if (res.exitCode === 127) {
      return [{ summary: "gitleaks is not installed on this host (fail-closed)" }];
    }
    const summary = `${res.stdout}${res.stderr}`.trim().split("\n").slice(-3).join(" ");
    if (res.exitCode === GITLEAKS_LEAKS_EXIT) {
      return [{ summary: summary || "gitleaks reported leaks" }];
    }
    return [{ summary: summary || `gitleaks could not scan (exit ${res.exitCode})` }];
  };
}

const CHALLENGE_TIMEOUT_MS = 960_000;

/** Runs `playbook challenge --advisory` against the real worktree and ensures `outFile` holds a report. */
export function playbookDeclarationChallenger(run: ProcessRunner): DeclarationChallenger {
  return async ({ jobId, worktree, baseSha, tipSha, bodyFile, outFile, threadId }) => {
    const env: Record<string, string> = {
      SHIP_QUEUE_JOB: jobId,
      SHIP_QUEUE_BODYFILE: bodyFile,
      PLAYBOOK_CHALLENGE_ADVISORY: "1",
      ...(threadId ? { T3CODE_THREAD_ID: threadId } : {}),
    };
    let res;
    try {
      res = await run({
        command: "playbook",
        args: ["challenge", "--advisory", "--base", baseSha, "--tip", tipSha, "--out", outFile],
        cwd: worktree,
        env,
        timeoutMs: CHALLENGE_TIMEOUT_MS,
      });
    } catch {
      const report = "PLAYBOOK REVIEW: NOT RUN\n  playbook is not installed on this host\n";
      NodeFS.writeFileSync(outFile, report, "utf8");
      return {
        output: "house declaration-challenge: advisory (playbook is not installed on this host)",
        report,
      };
    }
    const output = `${res.stdout}${res.stderr}`.trim();
    let report = "";
    try {
      report = NodeFS.readFileSync(outFile, "utf8").trim();
    } catch {
      report = "";
    }
    if (!report) {
      report = output || "PLAYBOOK REVIEW: NOT RUN\n  challenger produced no report";
      NodeFS.writeFileSync(outFile, `${report}\n`, "utf8");
    }
    return { output, report };
  };
}

export async function houseStages(
  deps: ShipQueueDeps,
  job: JobRecord,
  onto: string,
  tipSha?: string,
): Promise<HouseResult> {
  // 1. Inspect protected files before running scanners. If `.gitleaks.toml` is not being edited,
  // run the secret scan BEFORE consuming a protected-diff once grant so a leak never burns a grant.
  const preInspect = await deps.guard.inspect({
    worktree: job.worktree,
    branch: job.branch,
    baseRef: onto,
    headSha: tipSha,
    repo: job.repo,
  });
  const editsGitleaksConfig = hasApprovedGitleaksConfigPath(preInspect?.protected_paths);
  let ranSecretScanEarly = false;
  if (!editsGitleaksConfig) {
    const earlyFindings = await deps.secretScan({
      worktree: job.worktree,
      baseSha: onto,
    });
    if (earlyFindings === null) {
      appendLog(deps.root, job.id, "secret scan failed (fail-closed): no scanner on this host");
      return { kind: "fail", reason: "house_secret_scan" };
    }
    if (earlyFindings.length > 0) {
      appendLog(deps.root, job.id, earlyFindings.map((f) => f.summary).join("\n"));
      return { kind: "fail", reason: "house_secret_scan" };
    }
    ranSecretScanEarly = true;
  }

  const protectedDiff = await checkProtectedDiffStage(deps, job, onto, tipSha, {
    bundle: preInspect,
  });
  if (protectedDiff.kind === "action") return protectedDiff.result;

  const approvedGitleaks = hasApprovedGitleaksConfigPath(protectedDiff.approvedPaths);
  const approvedOsv = hasApprovedOsvConfigPath(protectedDiff.approvedPaths);

  // 2. Secret scan (no one-click UI waiver; false positives use owner-approved `.gitleaks.toml`).
  if (!ranSecretScanEarly) {
    const findings = await deps.secretScan({
      worktree: job.worktree,
      baseSha: onto,
      ...(approvedGitleaks ? { approvedGitleaksConfigFromHead: true } : {}),
    });
    if (findings === null) {
      appendLog(deps.root, job.id, "secret scan failed (fail-closed): no scanner on this host");
      return { kind: "fail", reason: "house_secret_scan" };
    }
    if (findings.length > 0) {
      appendLog(deps.root, job.id, findings.map((f) => f.summary).join("\n"));
      return { kind: "fail", reason: "house_secret_scan" };
    }
  }
  const repoStages = await runRepoHouseStages(deps, job, onto);
  if (repoStages) return repoStages;

  // 3. OSV vulnerability scan (uses BASE `osv-scanner.toml`, or HEAD when owner-approved; falls
  // back to a broker-verified per-advisory waiver modal — never trusts `job.json` waiver fields).
  if (deps.vulnerabilityScan) {
    const osv = await deps.vulnerabilityScan({
      worktree: job.worktree,
      baseSha: onto,
      ...(approvedOsv ? { approvedOsvConfigFromHead: true } : {}),
    });
    if (osv.log) appendLog(deps.root, job.id, osv.log);
    if (osv.kind === "fail") {
      if (osv.advisories && osv.advisories.length > 0) {
        const nowEpoch = Math.floor(Date.parse(deps.clock.now()) / 1000);
        if (
          await isJobAdvisoriesDeferred({
            queueRoot: deps.root,
            repo: job.repo,
            worktree: job.worktree,
            commitRef: tipSha ?? "HEAD",
            advisories: osv.advisories,
            run: deps.run,
            nowEpochSec: Number.isFinite(nowEpoch) ? () => nowEpoch : undefined,
          })
        ) {
          appendLog(
            deps.root,
            job.id,
            `OSV advisories covered by active 24h dependency defer: ${osv.advisories.join(", ")}`,
          );
        } else {
          const waiver = await checkOrRequestOsvWaiver(deps, job, osv.advisories);
          if (waiver.kind === "action") return waiver.result;
          if (waiver.kind === "waived") {
            // Owner waived every blocking advisory; continue to hygiene.
          } else {
            return { kind: "fail", reason: osv.reason };
          }
        }
      } else {
        return { kind: "fail", reason: osv.reason };
      }
    }
  }

  // 4. §16 public/enforced hygiene scan (no one-click UI waiver).
  const hygiene = await deps.hygieneScan({
    jobId: job.id,
    queueRoot: deps.root,
    worktree: job.worktree,
    repo: job.repo,
    baseSha: onto,
    title: job.title,
    bodyFile: jobBodyPath(deps.root, job.id),
  });
  appendLog(deps.root, job.id, hygiene.log);
  if (hygiene.kind === "fail") return { kind: "fail", reason: hygiene.reason };

  return { kind: "pass" };
}
