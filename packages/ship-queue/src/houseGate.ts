// @effect-diagnostics nodeBuiltinImport:off - House stages: secret scan, §16 hygiene, protected-diff grant check, and advisory declaration challenge.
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

import type { ShipDeclaration } from "./declaration.ts";
import { revParse } from "./gitQueries.ts";
import {
  GITLEAKS_LEAKS_EXIT,
  resolveHouseGitleaksConfig,
  runDeclaredSecretScan,
  withGitleaksConfig,
} from "./houseSecretScan.ts";
import { appendLog, jobBodyPath, mark, updateJob } from "./jobStore.ts";
import { houseTrackedJunk, junkAllowProblem } from "./junkGate.ts";
import { prepareStepTree, readShipDeclaration, removeStepTree } from "./shipSteps.ts";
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

/**
 * `#6` guard-protocol: bundle inspection and the grant lookup, with no local digest logic. The
 * worker names its job, so the broker binds the check to that job's recorded thread.
 */
const RATCHET_EVAL_TIMEOUT_MS = 10_000;
const RATCHET_CACHE_TTL_MS = 60_000;
const RATCHET_CACHE_MAX = 64;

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

/** `gitleaks` over the job's own commits using `BASE:.gitleaks.toml` plus house rules; `null` when absent. */
export function gitleaksScanner(run: ProcessRunner): SecretScanner {
  return async ({ worktree, baseSha }) => {
    let res;
    try {
      const conf = await resolveHouseGitleaksConfig(run, worktree, baseSha);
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

/**
 * After the host's scan, on the commits this job adds: the repo's own `ship_secret_scan` (a
 * declaration only adds to the host's scan), then tracked-junk with the declared
 * `ship_junk_allow`. The declaration is the base's; a base with none still gets tracked-junk.
 */
async function repoHouseStages(
  deps: ShipQueueDeps,
  job: JobRecord,
  onto: string,
): Promise<HouseResult | null> {
  const log = (text: string) => appendLog(deps.root, job.id, text);
  const tip = await revParse(deps.run, job.worktree, "HEAD");
  if (!tip) {
    log(`house: cannot resolve the head of ${job.worktree}`);
    return { kind: "fail", reason: "house stage=secret-scan" };
  }
  let decl: ShipDeclaration | null;
  try {
    decl = await readShipDeclaration(deps, job, onto);
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    return { kind: "fail", reason: "declaration" };
  }
  const junkWhy = decl ? junkAllowProblem(decl, onto.slice(0, 12)) : null;
  if (junkWhy) {
    log(junkWhy);
    return { kind: "fail", reason: "declaration" };
  }
  if (decl?.secretScan.trim()) {
    const prepared = await prepareStepTree(
      deps,
      job,
      decl,
      { onto, head: onto },
      { dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "" },
    );
    if (!prepared.ok) {
      log(`house secret-scan: cannot extract the steps of ${onto.slice(0, 12)}: ${prepared.error}`);
      return { kind: "fail", reason: "house stage=secret-scan" };
    }
    try {
      const scan = await runDeclaredSecretScan({
        run: deps.run,
        mode: "stage",
        ctx: { ...prepared.ctx, tipSha: tip },
        cmdline: decl.secretScan.trim(),
        base: onto,
        tip,
      });
      log(scan.output);
      if (!scan.ok) return { kind: "fail", reason: "house stage=secret-scan" };
    } finally {
      removeStepTree(deps.root, job.id);
    }
  }
  const junk = await houseTrackedJunk(deps.run, job.worktree, onto, tip, decl?.junkAllow ?? []);
  log(junk.output);
  return junk.ok ? null : { kind: "fail", reason: "house stage=tracked-junk" };
}

export async function houseStages(
  deps: ShipQueueDeps,
  job: JobRecord,
  onto: string,
  tipSha?: string,
): Promise<HouseResult> {
  const findings = await deps.secretScan({ worktree: job.worktree, baseSha: onto });
  if (findings === null) {
    appendLog(deps.root, job.id, "secret scan failed (fail-closed): no scanner on this host");
    return { kind: "fail", reason: "house_secret_scan" };
  }
  if (findings.length > 0) {
    appendLog(deps.root, job.id, findings.map((f) => f.summary).join("\n"));
    return { kind: "fail", reason: "house_secret_scan" };
  }
  const repoStages = await repoHouseStages(deps, job, onto);
  if (repoStages) return repoStages;

  if (deps.vulnerabilityScan) {
    const osv = await deps.vulnerabilityScan({ worktree: job.worktree, baseSha: onto });
    if (osv.log) appendLog(deps.root, job.id, osv.log);
    if (osv.kind === "fail") return { kind: "fail", reason: osv.reason };
  }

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

  const bundle = await deps.guard.inspect({
    worktree: job.worktree,
    branch: job.branch,
    baseRef: onto,
    headSha: tipSha,
    repo: job.repo,
  });
  if (!bundle) return { kind: "pass" };
  const digest = protectedDiffDigest(bundle);
  // The broker binds the worker's check to the digest on the job record, so record it first.
  const digestChanged = job.action_digest !== digest;
  if (digestChanged) updateJob(deps.root, job.id, { action_digest: digest });
  // A once grant is used up; a rebase that keeps the protected diff identical needs no new one.
  if (job.granted_digest === digest) {
    appendLog(
      deps.root,
      job.id,
      `protected diff approved earlier: ${bundle.protected_paths.join(", ")}`,
    );
    return { kind: "pass" };
  }
  const grant = await deps.guard.check({
    worktree: job.worktree,
    branch: job.branch,
    bundle,
    jobId: job.id,
    consume: true,
  });
  if (grant.ok) {
    updateJob(deps.root, job.id, { granted_digest: digest });
    // An approval covers the pull request: a job that never waited found an earlier one.
    const how = job.waiting_for === "action" ? "approved" : "approval reused";
    mark(deps.root, job.id, `protected diff ${how}: ${bundle.protected_paths.join(", ")}`);
    return { kind: "pass" };
  }
  let requestId: string | undefined;
  let expiresAt: string | undefined;
  if (digestChanged || job.waiting_for !== "action") {
    const gates = bundle.gates.map((g) => g.gate_id).join(",");
    // The queue opens the owner's window itself; the agent only watches.
    const asked = await deps.guard.request?.({
      worktree: job.worktree,
      branch: job.branch,
      bundle,
      jobId: job.id,
    });
    requestId = asked?.requestId;
    expiresAt = asked?.expiresAt;
    const overrideCmd = shipOverrideCommand({
      worktree: job.worktree,
      branch: job.branch,
      protectedPaths: bundle.protected_paths,
    });
    const window = asked?.ok
      ? "the queue opened the owner's approval window"
      : `the queue could not open the owner's window (${asked?.reason ?? "no broker"}); run: ${overrideCmd}`;
    mark(
      deps.root,
      job.id,
      `ACTION_REQUIRED job=${job.id} gates=${gates} paths=${bundle.protected_paths.join(",")} digest=${digest}: the owner approves this protected diff; ${window}. The job resumes on its own once approved, and fails automatically if the approval window expires or is denied`,
    );
  }
  return {
    kind: "action",
    digest,
    digestChanged,
    ...(requestId ? { requestId } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}
