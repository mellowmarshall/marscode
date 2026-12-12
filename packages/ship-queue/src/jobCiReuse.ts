// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- intentional boundary outside Effect runtime
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { readLocalExceptionsDigest } from "./ciExceptionsSync.ts";
import { loadCiHostsManifest } from "./ciHosts.ts";
import { ciOutputPath } from "./ciSteps.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { appendLog, isJobId, repoKey } from "./jobStore.ts";
import { plainRunOutput } from "./passOutput.ts";
import { passClean, passContext, passGitOut, passTreeKey, type PassGit } from "./passTree.ts";
import type { RemotePassProof } from "./remotePassProof.ts";
import { stepApprovalEnv } from "./stepEnv.ts";
import type { StepJobContext } from "./stepRunner.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

export const CI_REUSE_SCHEMA = 1;
export const CI_REUSE_TTL_S = 24 * 60 * 60;
const CI_REUSE_KEEP_PER_REPO = 200;
const CI_REUSE_SKEW_S = 600;

const HEX_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export interface JobCiPassRecord {
  readonly schema: 1;
  readonly job_id: string;
  readonly repo: string;
  readonly onto: string;
  readonly head: string;
  readonly tree: string;
  readonly command: string;
  readonly install: string;
  readonly context: string;
  readonly approval: string;
  readonly excludes: ReadonlyArray<string>;
  readonly manifest_sha256: string;
  readonly exceptions_sha256: string;
  readonly ci_output_sha256: string;
  readonly host: string;
  readonly time: string;
  readonly at: number;
}

export interface JobCiReuseInput {
  readonly deps: ShipQueueDeps;
  readonly job: JobRecord;
  readonly decl: ShipDeclaration;
  readonly ctx: Pick<StepJobContext, "ownerApproved" | "approvedGates" | "verifiedOpenIssues">;
  readonly onto: string;
  readonly rev: string;
  readonly bodyFile: string;
  readonly outputFile: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly manifestPath?: string | undefined;
  readonly exceptionsHomeDir?: string | undefined;
}

export interface JobCiRecordInput extends JobCiReuseInput {
  readonly host: string;
  readonly ranRemote: boolean;
  readonly output: string;
  readonly remoteProof?: RemotePassProof | undefined;
}

function sha256Hex(value: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function isLineText(value: unknown, maxLen: number, allowEmpty = false): value is string {
  return (
    typeof value === "string" &&
    (allowEmpty || value.length > 0) &&
    value.length <= maxLen &&
    !value.includes("\n") &&
    !value.includes("\0")
  );
}

function nowEpochSec(clock: ShipQueueDeps["clock"]): number {
  const ms = Date.parse(clock.now());
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

function ciPassStoreDir(root: string, repo: string): string {
  return NodePath.join(root, "ci-passes", repoKey(repo));
}

export function ciPassRecordPath(root: string, repo: string, head: string): string {
  return NodePath.join(ciPassStoreDir(root, repo), `${head}.json`);
}

function readRegularFileBuffer(filePath: string): Buffer | null {
  try {
    const st = NodeFS.lstatSync(filePath);
    if (!st.isFile()) return null;
    return NodeFS.readFileSync(filePath);
  } catch {
    return null;
  }
}

function readStoredRecord(filePath: string): JobCiPassRecord | null {
  const raw = readRegularFileBuffer(filePath);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8")) as unknown;
  } catch {
    return null;
  }
  return validateRecord(parsed) ? parsed : null;
}

function validateRecord(value: unknown): value is JobCiPassRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (r.schema !== CI_REUSE_SCHEMA) return false;
  if (typeof r.job_id !== "string" || !isJobId(r.job_id)) return false;
  if (!isLineText(r.repo, 200)) return false;
  if (typeof r.onto !== "string" || !HEX_RE.test(r.onto)) return false;
  if (typeof r.head !== "string" || !HEX_RE.test(r.head)) return false;
  if (typeof r.tree !== "string" || !HEX_RE.test(r.tree)) return false;
  if (!isLineText(r.command, 4096)) return false;
  if (!isLineText(r.install, 4096, true)) return false;
  if (typeof r.context !== "string" || !HEX_RE.test(r.context)) return false;
  if (typeof r.approval !== "string" || !SHA256_RE.test(r.approval)) return false;
  const excludes = r.excludes;
  if (
    !Array.isArray(excludes) ||
    excludes.length > 200 ||
    !excludes.every((x) => isLineText(x, 1024))
  ) {
    return false;
  }
  const sorted = [...new Set(excludes as string[])].toSorted();
  if (sorted.length !== excludes.length || sorted.some((v, i) => v !== excludes[i])) {
    return false;
  }
  if (
    typeof r.manifest_sha256 !== "string" ||
    (r.manifest_sha256 !== "" && !SHA256_RE.test(r.manifest_sha256))
  ) {
    return false;
  }
  if (
    typeof r.exceptions_sha256 !== "string" ||
    (r.exceptions_sha256 !== "" && !SHA256_RE.test(r.exceptions_sha256))
  ) {
    return false;
  }
  if (typeof r.ci_output_sha256 !== "string" || !SHA256_RE.test(r.ci_output_sha256)) return false;
  if (!isLineText(r.host, 100)) return false;
  if (!isLineText(r.time, 64)) return false;
  if (typeof r.at !== "number" || !Number.isInteger(r.at) || r.at <= 0) return false;
  return true;
}

function approvalDigest(
  ctx: Pick<StepJobContext, "ownerApproved" | "approvedGates" | "verifiedOpenIssues">,
): string {
  const env = stepApprovalEnv({
    ownerApproved: ctx.ownerApproved,
    approvedGates: ctx.approvedGates,
    verifiedOpenIssues: ctx.verifiedOpenIssues,
  });
  const canonical = Object.entries(env)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  return sha256Hex(canonical);
}

function manifestDigest(
  env: Readonly<Record<string, string | undefined>>,
  overridePath?: string | undefined,
):
  | { readonly ok: true; readonly sha256: string }
  | { readonly ok: false; readonly reason: string } {
  const loaded = loadCiHostsManifest({ overridePath, env });
  if (loaded.ok && loaded.manifest) {
    return { ok: true, sha256: sha256Hex(JSON.stringify(loaded.manifest)) };
  }
  if (loaded.path === null) return { ok: true, sha256: "" };
  return { ok: false, reason: "ci-hosts.json is invalid" };
}

function hasLiveSecrets(decl: ShipDeclaration): boolean {
  return decl.ciSecrets.length > 0 || decl.ciDoppler.length > 0;
}

function pruneCiPasses(dir: string, nowSec: number): void {
  if (!NodeFS.existsSync(dir)) return;
  let names: string[];
  try {
    names = NodeFS.readdirSync(dir);
  } catch {
    return;
  }
  const live: Array<{ readonly at: number; readonly filePath: string }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const filePath = NodePath.join(dir, name);
    const rec = readStoredRecord(filePath);
    if (!rec || nowSec - rec.at > CI_REUSE_TTL_S || rec.at > nowSec + CI_REUSE_SKEW_S) {
      NodeFS.rmSync(filePath, { force: true });
    } else {
      live.push({ at: rec.at, filePath });
    }
  }
  live.sort((a, b) => b.at - a.at);
  for (const stale of live.slice(CI_REUSE_KEEP_PER_REPO)) {
    NodeFS.rmSync(stale.filePath, { force: true });
  }
}

function writeStoredRecord(root: string, rec: JobCiPassRecord, nowSec: number): boolean {
  const target = ciPassRecordPath(root, rec.repo, rec.head);
  const dir = NodePath.dirname(target);
  NodeFS.mkdirSync(dir, { recursive: true });
  const existing = readStoredRecord(target);
  if (existing && existing.at > rec.at) return false;
  const tmp = NodePath.join(dir, `.tmp-${process.pid}-${rec.job_id}-${rec.head}.json`);
  try {
    NodeFS.writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
    NodeFS.renameSync(tmp, target);
  } catch (err) {
    NodeFS.rmSync(tmp, { force: true });
    throw err;
  }
  pruneCiPasses(dir, nowSec);
  return true;
}

function gitOf(deps: ShipQueueDeps, env: Readonly<Record<string, string | undefined>>): PassGit {
  return { run: deps.run, env };
}

async function computeFingerprints(input: JobCiReuseInput): Promise<
  | {
      readonly ok: true;
      readonly tree: string;
      readonly context: string;
      readonly approval: string;
      readonly excludes: ReadonlyArray<string>;
      readonly manifestSha: string;
      readonly exceptionsSha: string;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const env = input.env ?? process.env;
  if (!readRegularFileBuffer(input.bodyFile)) {
    return { ok: false, reason: "cannot read PR body" };
  }
  const manifest = manifestDigest(env, input.manifestPath);
  if (!manifest.ok) return manifest;
  const exceptions = readLocalExceptionsDigest(
    input.exceptionsHomeDir ? { homeDir: input.exceptionsHomeDir } : undefined,
  );
  if (!exceptions.ok) return { ok: false, reason: `exceptions.json refused: ${exceptions.error}` };
  const g = gitOf(input.deps, env);
  const excludes = [...new Set(input.decl.passExcludes)].toSorted();
  const tree = await passTreeKey(g, input.job.worktree, input.rev, excludes);
  const context = await passContext(g, {
    primary: input.job.primary,
    stepsSha: input.rev,
    baseSha: input.onto,
    decl: input.decl,
    stage: "ci",
    bodyFile: input.bodyFile,
  });
  if (!tree || !context) {
    return { ok: false, reason: "cannot read the tree or step scripts" };
  }
  return {
    ok: true,
    tree,
    context,
    approval: approvalDigest(input.ctx),
    excludes,
    manifestSha: manifest.sha256,
    exceptionsSha: exceptions.sha256,
  };
}

export async function reuseJobCiPass(input: JobCiReuseInput): Promise<boolean> {
  const log = (text: string) => appendLog(input.deps.root, input.job.id, text);
  const skip = (why: string): false => {
    log(`ci-reuse: skipped (${why})`);
    return false;
  };
  if (hasLiveSecrets(input.decl)) {
    return skip("CI receives secrets or Doppler tokens");
  }
  if (!HEX_RE.test(input.rev) || !HEX_RE.test(input.onto)) {
    return skip("invalid commit SHA");
  }
  const env = input.env ?? process.env;
  const g = gitOf(input.deps, env);
  const head = await passGitOut(g, input.job.worktree, ["rev-parse", "HEAD"]);
  if (head !== input.rev) {
    return skip(`HEAD does not match ${input.rev.slice(0, 12)}`);
  }
  if (!(await passClean(g, input.job.worktree, input.decl.passExcludes))) {
    return skip("the checkout has uncommitted files");
  }
  const recordPath = ciPassRecordPath(input.deps.root, input.job.repo, input.rev);
  if (!NodeFS.existsSync(recordPath)) {
    log(
      `ci-reuse: none (no prior passing ship_ci for ${input.rev.slice(0, 12)} on ${input.onto.slice(0, 12)})`,
    );
    return false;
  }
  const rec = readStoredRecord(recordPath);
  if (!rec) return skip("prior pass record cannot be verified");
  if (rec.repo !== input.job.repo || rec.head !== input.rev) {
    return skip(`prior pass record for job ${rec.job_id} does not match repo or head`);
  }
  if (rec.onto !== input.onto) {
    return skip(`base commit changed since job ${rec.job_id}`);
  }
  const nowSec = nowEpochSec(input.deps.clock);
  if (rec.at > nowSec + CI_REUSE_SKEW_S) {
    return skip(`prior pass record from job ${rec.job_id} has a future timestamp`);
  }
  if (nowSec - rec.at > CI_REUSE_TTL_S) {
    return skip(`prior pass from job ${rec.job_id} is older than 24h`);
  }
  const fp = await computeFingerprints(input);
  if (!fp.ok) return skip(fp.reason);
  if (rec.command !== input.decl.ci.trim() || rec.install !== input.decl.install.trim()) {
    return skip(`declared ship_ci or ship_install changed since job ${rec.job_id}`);
  }
  if (
    rec.excludes.length !== fp.excludes.length ||
    rec.excludes.some((v, i) => v !== fp.excludes[i])
  ) {
    return skip(`declared excluded paths changed since job ${rec.job_id}`);
  }
  if (rec.tree !== fp.tree) {
    return skip(`file tree changed since job ${rec.job_id}`);
  }
  if (rec.context !== fp.context) {
    return skip(`PR body or step scripts changed since job ${rec.job_id}`);
  }
  if (rec.approval !== fp.approval) {
    return skip(`approval or verified-issue context changed since job ${rec.job_id}`);
  }
  if (rec.manifest_sha256 !== fp.manifestSha) {
    return skip(`ci-hosts.json changed since job ${rec.job_id}`);
  }
  if (rec.exceptions_sha256 !== fp.exceptionsSha) {
    return skip(`exceptions.json changed since job ${rec.job_id}`);
  }
  const priorOutput = readRegularFileBuffer(ciOutputPath(input.deps.root, rec.job_id));
  if (!priorOutput || sha256Hex(priorOutput) !== rec.ci_output_sha256) {
    return skip(`prior CI output from job ${rec.job_id} is missing or modified`);
  }
  try {
    NodeFS.mkdirSync(NodePath.dirname(input.outputFile), { recursive: true });
    NodeFS.writeFileSync(input.outputFile, priorOutput, { mode: 0o600 });
  } catch {
    return skip("cannot restore prior CI output");
  }
  log(`ci-reuse: reused ship_ci from job ${rec.job_id} (host ${rec.host}, ${rec.time})`);
  return true;
}

export async function recordJobCiPass(input: JobCiRecordInput): Promise<void> {
  if (hasLiveSecrets(input.decl)) return;
  const log = (text: string) => appendLog(input.deps.root, input.job.id, text);
  const refuse = (why: string) => {
    log(`ci-reuse: not recorded (${why})`);
  };
  if (!HEX_RE.test(input.rev) || !HEX_RE.test(input.onto)) {
    return refuse("invalid commit SHA");
  }
  if (plainRunOutput(input.output).includes("pass-record: incomplete")) {
    return refuse("the step printed 'pass-record: incomplete'");
  }
  const env = input.env ?? process.env;
  const g = gitOf(input.deps, env);
  const head = await passGitOut(g, input.job.worktree, ["rev-parse", "HEAD"]);
  if (head !== input.rev) {
    return refuse("HEAD moved during the run");
  }
  if (input.ranRemote) {
    if (!input.remoteProof) {
      return refuse(`the run on ${input.host} did not prove its checkout was clean`);
    }
    if (input.remoteProof.head !== input.rev) {
      return refuse("HEAD moved during the run");
    }
    if (!input.remoteProof.clean) {
      return refuse("the run left uncommitted files outside the excluded paths");
    }
  } else if (!(await passClean(g, input.job.worktree, input.decl.passExcludes))) {
    return refuse("the run left uncommitted files outside the excluded paths");
  }
  const ciOutput = readRegularFileBuffer(input.outputFile);
  if (!ciOutput) {
    return refuse("cannot read CI output file");
  }
  const fp = await computeFingerprints(input);
  if (!fp.ok) return refuse(fp.reason);
  const nowIso = input.deps.clock.now();
  const at = nowEpochSec(input.deps.clock);
  const rec: JobCiPassRecord = {
    schema: CI_REUSE_SCHEMA,
    job_id: input.job.id,
    repo: input.job.repo,
    onto: input.onto,
    head: input.rev,
    tree: fp.tree,
    command: input.decl.ci.trim(),
    install: input.decl.install.trim(),
    context: fp.context,
    approval: fp.approval,
    excludes: fp.excludes,
    manifest_sha256: fp.manifestSha,
    exceptions_sha256: fp.exceptionsSha,
    ci_output_sha256: sha256Hex(ciOutput),
    host: input.host,
    time: nowIso,
    at,
  };
  if (!validateRecord(rec)) {
    return refuse("pass record validation failed");
  }
  let wrote: boolean;
  try {
    wrote = writeStoredRecord(input.deps.root, rec, at);
  } catch {
    return refuse("cannot write pass record");
  }
  if (!wrote) {
    return refuse("a newer pass record of this commit is already stored");
  }
  log(
    `ci-reuse: recorded ship_ci from job ${input.job.id} (host ${input.host}, head ${input.rev.slice(0, 12)})`,
  );
}
