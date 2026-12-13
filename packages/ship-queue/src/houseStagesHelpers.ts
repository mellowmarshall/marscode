// oxlint-disable effecttsgo/node-builtin-import -- Helpers for ship-queue house stages: protected-diff & OSV approval checks and repo house stages.
import * as NodePath from "node:path";

import type { WireGuardBundle } from "@t3tools/guard-protocol/bundle-inspect";
import { computeOsvWaiverKey } from "@t3tools/guard-protocol/digests";

import type { ShipDeclaration } from "./declaration.ts";
import { revParse } from "./gitQueries.ts";
import { protectedDiffDigest, shipOverrideCommand, type HouseResult } from "./houseGate.ts";
import { runDeclaredSecretScan } from "./houseSecretScan.ts";
import { appendLog, mark, updateJob } from "./jobStore.ts";
import { houseTrackedJunk, junkAllowProblem } from "./junkGate.ts";
import { prepareStepTree, readShipDeclaration, removeStepTree } from "./shipSteps.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

export function hasApprovedOsvConfigPath(paths: ReadonlyArray<string> | undefined): boolean {
  if (!paths || paths.length === 0) return false;
  return paths.some((p) => {
    const base = NodePath.posix.basename(p.replaceAll("\\", "/"));
    return base === "osv-scanner.toml" || base === ".osv-scanner.toml";
  });
}

export function hasApprovedGitleaksConfigPath(paths: ReadonlyArray<string> | undefined): boolean {
  if (!paths || paths.length === 0) return false;
  return paths.some((p) => {
    const base = NodePath.posix.basename(p.replaceAll("\\", "/"));
    return base === ".gitleaks.toml" || base === ".gitleaksignore";
  });
}

/**
 * Checks whether the PR modifies protected files (including `osv-scanner.toml`, `.gitleaks.toml`,
 * `hygiene.exceptions.json`, `PLAYBOOK.md`, `playbook.json`, `.tree-guard.conf`, etc.) BEFORE
 * scanners run so the owner approves waiver/config edits in one modal.
 */
export async function checkProtectedDiffStage(
  deps: ShipQueueDeps,
  job: JobRecord,
  onto: string,
  tipSha?: string,
  preInspected?: { readonly bundle: WireGuardBundle | undefined },
): Promise<
  | {
      readonly kind: "ok";
      readonly approvedPaths: ReadonlyArray<string>;
      readonly approvedGates: ReadonlyArray<string>;
    }
  | { readonly kind: "action"; readonly result: Extract<HouseResult, { readonly kind: "action" }> }
> {
  const bundle = preInspected
    ? preInspected.bundle
    : await deps.guard.inspect({
        worktree: job.worktree,
        branch: job.branch,
        baseRef: onto,
        headSha: tipSha,
        repo: job.repo,
      });
  if (!bundle) {
    return {
      kind: "ok",
      approvedPaths: job.granted_paths ?? [],
      approvedGates: job.granted_gates ?? [],
    };
  }
  const digest = protectedDiffDigest(bundle);
  const digestChanged = job.action_digest !== digest || job.action_kind !== "bundle";
  if (digestChanged) {
    updateJob(deps.root, job.id, {
      action_digest: digest,
      action_kind: "bundle",
      action_osv_advisories: undefined,
    });
  }
  const gateIds = bundle.gates.map((g) => g.gate_id);
  if (job.granted_digest === digest) {
    appendLog(
      deps.root,
      job.id,
      `protected diff approved earlier: ${bundle.protected_paths.join(", ")}`,
    );
    return {
      kind: "ok",
      approvedPaths: bundle.protected_paths,
      approvedGates: gateIds,
    };
  }
  const grant = await deps.guard.check({
    worktree: job.worktree,
    branch: job.branch,
    bundle,
    jobId: job.id,
    consume: true,
  });
  if (grant.ok) {
    updateJob(deps.root, job.id, {
      granted_digest: digest,
      granted_gates: gateIds,
      granted_paths: bundle.protected_paths,
    });
    const how = job.waiting_for === "action" ? "approved" : "approval reused";
    mark(deps.root, job.id, `protected diff ${how}: ${bundle.protected_paths.join(", ")}`);
    return {
      kind: "ok",
      approvedPaths: bundle.protected_paths,
      approvedGates: gateIds,
    };
  }
  let requestId: string | undefined;
  let expiresAt: string | undefined;
  if (digestChanged || job.waiting_for !== "action") {
    const gates = gateIds.join(",");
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
      `ACTION_REQUIRED job=${job.id} gates=${gates} paths=${bundle.protected_paths.join(",")} digest=${digest}: the owner approves this protected diff; ${window}. The job resumes on its own once approved, and fails automatically if the approval window expires or is denied. A job bound to your thread needs no watch: T3 tells the thread when the owner decides and when the job ends`,
    );
  }
  return {
    kind: "action",
    result: {
      kind: "action",
      digest,
      digestChanged,
      actionKind: "bundle",
      ...(requestId ? { requestId } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    },
  };
}

export function osvWaiverSummary(advisories: ReadonlyArray<string>): string {
  return `OSV advisories introduced: ${advisories.slice(0, 6).join(", ")}`;
}

/**
 * Fallback owner waiver path when `house_osv_scan` finds unwaived introduced CVEs and no
 * `osv-scanner.toml` waiver was authored: parks on `waiting_for: "action"` (`action_kind: "osv"`)
 * bound per advisory ID so the job never hits a dead-end failure without an approval modal.
 */
export async function checkOrRequestOsvWaiver(
  deps: ShipQueueDeps,
  job: JobRecord,
  advisories: ReadonlyArray<string>,
): Promise<
  | { readonly kind: "waived" }
  | { readonly kind: "action"; readonly result: Extract<HouseResult, { readonly kind: "action" }> }
  | { readonly kind: "unavailable" }
> {
  if (!deps.guard.checkOsvWaiver || !deps.guard.requestOsvWaiver || advisories.length === 0) {
    return { kind: "unavailable" };
  }
  const digest = computeOsvWaiverKey(advisories);
  const digestChanged = job.action_digest !== digest || job.action_kind !== "osv";
  if (digestChanged) {
    updateJob(deps.root, job.id, {
      action_digest: digest,
      action_kind: "osv",
      action_osv_advisories: advisories,
    });
  }
  const grant = await deps.guard.checkOsvWaiver({
    worktree: job.worktree,
    branch: job.branch,
    advisories,
    jobId: job.id,
    consume: true,
  });
  if (grant.ok) {
    mark(deps.root, job.id, `OSV advisories waived by owner: ${advisories.join(", ")}`);
    return { kind: "waived" };
  }
  let requestId: string | undefined;
  let expiresAt: string | undefined;
  if (digestChanged || job.waiting_for !== "action") {
    const asked = await deps.guard.requestOsvWaiver({
      worktree: job.worktree,
      branch: job.branch,
      advisories,
      summary: osvWaiverSummary(advisories),
      jobId: job.id,
    });
    requestId = asked?.requestId;
    expiresAt = asked?.expiresAt;
    const window = asked?.ok
      ? "the queue opened the owner's OSV waiver window"
      : `the queue could not open the owner's window (${asked?.reason ?? "no broker"})`;
    mark(
      deps.root,
      job.id,
      `ACTION_REQUIRED job=${job.id} gates=osv-waiver advisories=${advisories.join(",")} digest=${digest}: unwaived OSV advisories require owner waiver or osv-scanner.toml entry; ${window}`,
    );
  }
  return {
    kind: "action",
    result: {
      kind: "action",
      digest,
      digestChanged,
      actionKind: "osv",
      osvAdvisories: advisories,
      ...(requestId ? { requestId } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    },
  };
}

/**
 * Repo's own `ship_secret_scan` and tracked-junk check against the base declaration.
 */
export async function runRepoHouseStages(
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
