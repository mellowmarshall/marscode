// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Offline-verifiable Ed25519 owner deploy approval tokens bound to repo, env, and commit SHA.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { normalizeRepoSlug } from "./digests.ts";

export type DeployApprovalEnv =
  | "default"
  | "test"
  | "prod"
  | "both"
  | "socials"
  | "default_and_socials";
export type AutoDeployEnv = "default" | "test";

export const AUTO_DEPLOY_ENVS: ReadonlyArray<AutoDeployEnv> = ["default", "test"];
export const AUTO_DEPLOY_APPROVED_VIA = "t3-auto-deploy" as const;
export const DEPLOY_APPROVAL_GUARD = "ship-queue-deploy" as const;
export const DEPLOY_APPROVAL_KIND = "deploy_approval" as const;
export const DEPLOY_APPROVAL_DEFAULT_TTL_MS = 30 * 60 * 1000;
export const DEPLOY_APPROVAL_MIN_TTL_MS = 60 * 1000;
export const DEPLOY_APPROVAL_MAX_TTL_MS = 2 * 60 * 60 * 1000;
export const DEPLOY_APPROVAL_SHA_RE = /^[0-9a-f]{40}$/i;

const DEPLOY_APPROVAL_DOMAIN_PREFIX = "marscode-deploy-approval-v1\n";
const VALID_DEPLOY_ENVS: ReadonlySet<string> = new Set([
  "default",
  "test",
  "prod",
  "both",
  "socials",
  "default_and_socials",
]);
const MAX_CLOCK_SKEW_MS = 60_000;
const MAX_APPROVAL_FILE_BYTES = 16 * 1024;

export interface SignedDeployApprovalPayload {
  readonly v: 1;
  readonly kind: typeof DEPLOY_APPROVAL_KIND;
  readonly approvalId: string;
  readonly repo: string;
  readonly env: DeployApprovalEnv;
  readonly commitSha: string;
  readonly threadId: string;
  readonly approvedAt: string;
  readonly expiresAt: string;
  readonly approvedBy: "human";
  readonly approvedVia: string;
}

export interface SignedDeployApprovalEnvelope {
  readonly payload: SignedDeployApprovalPayload;
  readonly signature: string;
}

export type DeployApprovalVerifyResult =
  | { readonly ok: true; readonly payload: SignedDeployApprovalPayload }
  | { readonly ok: false; readonly error: string };

export function isValidDeployApprovalEnv(value: unknown): value is DeployApprovalEnv {
  return typeof value === "string" && VALID_DEPLOY_ENVS.has(value);
}

/** Auto-deploy is restricted to `default` and `test`; `prod` and `both` always require interactive approval. */
export function isAutoDeployAllowedEnv(value: unknown): value is AutoDeployEnv {
  return value === "default" || value === "test";
}

/** Whether an owner approval for `approvedEnv` authorizes running `requestedEnv`. */
export function deployApprovalCoversEnv(
  approvedEnv: DeployApprovalEnv,
  requestedEnv: DeployApprovalEnv,
): boolean {
  if (approvedEnv === requestedEnv) return true;
  if (approvedEnv === "both" && (requestedEnv === "test" || requestedEnv === "prod")) return true;
  return (
    approvedEnv === "default_and_socials" &&
    (requestedEnv === "default" || requestedEnv === "socials")
  );
}

function canonicalDeployApprovalBytes(payload: SignedDeployApprovalPayload): Buffer {
  return Buffer.from(
    `${DEPLOY_APPROVAL_DOMAIN_PREFIX}${JSON.stringify({
      v: payload.v,
      kind: payload.kind,
      approvalId: payload.approvalId,
      repo: payload.repo,
      env: payload.env,
      commitSha: payload.commitSha,
      threadId: payload.threadId,
      approvedAt: payload.approvedAt,
      expiresAt: payload.expiresAt,
      approvedBy: payload.approvedBy,
      approvedVia: payload.approvedVia,
    })}`,
    "utf8",
  );
}

export function signDeployApproval(
  payload: SignedDeployApprovalPayload,
  privateKeyPem: string,
): string {
  const sig = NodeCrypto.sign(null, canonicalDeployApprovalBytes(payload), privateKeyPem);
  return sig.toString("base64");
}

export interface SignDeployApprovalInput {
  readonly repo: string;
  readonly env: DeployApprovalEnv;
  readonly commitSha: string;
  readonly threadId?: string | undefined;
  readonly approvedVia: string;
  readonly ttlMs?: number | undefined;
}

export type SignDeployApprovalResult =
  | { readonly ok: true; readonly envelope: SignedDeployApprovalEnvelope }
  | { readonly ok: false; readonly error: string };

export function createSignedDeployApprovalEnvelope(
  input: SignDeployApprovalInput & {
    readonly privateKeyPem: string;
    readonly nowMs?: number | undefined;
  },
): SignDeployApprovalResult {
  const repo = normalizeRepoSlug(input.repo);
  if (!repo) return { ok: false, error: "invalid repository slug for deploy approval" };
  if (!isValidDeployApprovalEnv(input.env)) {
    return { ok: false, error: `invalid deploy approval env '${String(input.env)}'` };
  }
  const commitSha = input.commitSha.trim().toLowerCase();
  if (!DEPLOY_APPROVAL_SHA_RE.test(commitSha)) {
    return { ok: false, error: "deploy approval requires a 40-character git commit SHA" };
  }
  const nowMs = input.nowMs ?? Date.now();
  const rawTtl = input.ttlMs ?? DEPLOY_APPROVAL_DEFAULT_TTL_MS;
  const ttlMs = Number.isFinite(rawTtl)
    ? Math.max(DEPLOY_APPROVAL_MIN_TTL_MS, Math.min(DEPLOY_APPROVAL_MAX_TTL_MS, Math.round(rawTtl)))
    : DEPLOY_APPROVAL_DEFAULT_TTL_MS;
  const approvedVia = input.approvedVia.trim() || "t3-deploy-prompt";
  const payload: SignedDeployApprovalPayload = {
    v: 1,
    kind: DEPLOY_APPROVAL_KIND,
    approvalId: `t3d_${NodeCrypto.randomBytes(12).toString("hex")}`,
    repo,
    env: input.env,
    commitSha,
    threadId: input.threadId?.trim() ?? "",
    approvedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    approvedBy: "human",
    approvedVia,
  };
  try {
    const signature = signDeployApproval(payload, input.privateKeyPem);
    return { ok: true, envelope: { payload, signature } };
  } catch (err) {
    return {
      ok: false,
      error: `failed to sign deploy approval: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function parseEnvelope(raw: unknown): SignedDeployApprovalEnvelope | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return "deploy approval envelope must be a JSON object";
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.signature !== "string" || !rec.signature.trim()) {
    return "deploy approval envelope is missing signature";
  }
  const p = rec.payload;
  if (!p || typeof p !== "object" || Array.isArray(p)) {
    return "deploy approval envelope is missing payload";
  }
  const pr = p as Record<string, unknown>;
  if (pr.v !== 1 || pr.kind !== DEPLOY_APPROVAL_KIND) {
    return "unsupported deploy approval payload version or kind";
  }
  if (typeof pr.approvalId !== "string" || !pr.approvalId.trim()) {
    return "deploy approval payload is missing approvalId";
  }
  if (typeof pr.repo !== "string" || !pr.repo.trim()) {
    return "deploy approval payload is missing repo";
  }
  if (!isValidDeployApprovalEnv(pr.env)) {
    return "deploy approval payload has invalid env";
  }
  if (typeof pr.commitSha !== "string" || !DEPLOY_APPROVAL_SHA_RE.test(pr.commitSha)) {
    return "deploy approval payload has invalid commitSha";
  }
  if (typeof pr.threadId !== "string") {
    return "deploy approval payload has invalid threadId";
  }
  if (typeof pr.approvedAt !== "string" || typeof pr.expiresAt !== "string") {
    return "deploy approval payload is missing timestamps";
  }
  if (pr.approvedBy !== "human") {
    return "deploy approval must be approved by human";
  }
  if (typeof pr.approvedVia !== "string" || !pr.approvedVia.trim()) {
    return "deploy approval payload is missing approvedVia";
  }
  return {
    payload: {
      v: 1,
      kind: DEPLOY_APPROVAL_KIND,
      approvalId: pr.approvalId,
      repo: pr.repo,
      env: pr.env,
      commitSha: pr.commitSha,
      threadId: pr.threadId,
      approvedAt: pr.approvedAt,
      expiresAt: pr.expiresAt,
      approvedBy: "human",
      approvedVia: pr.approvedVia,
    },
    signature: rec.signature,
  };
}

export function verifyDeployApproval(
  rawEnvelope: unknown,
  publicKeyPem: string,
  options?: {
    readonly repo?: string | undefined;
    readonly env?: DeployApprovalEnv | undefined;
    readonly commitSha?: string | undefined;
    readonly nowMs?: number | undefined;
  },
): DeployApprovalVerifyResult {
  const parsed = parseEnvelope(rawEnvelope);
  if (typeof parsed === "string") return { ok: false, error: parsed };
  const { payload, signature } = parsed;

  const nowMs = options?.nowMs ?? Date.now();
  const approvedMs = Date.parse(payload.approvedAt);
  const expiresMs = Date.parse(payload.expiresAt);
  if (!Number.isFinite(approvedMs) || !Number.isFinite(expiresMs)) {
    return { ok: false, error: "deploy approval timestamps are malformed" };
  }
  if (expiresMs <= approvedMs || expiresMs - approvedMs > DEPLOY_APPROVAL_MAX_TTL_MS) {
    return { ok: false, error: "deploy approval lifetime is out of bounds" };
  }
  if (approvedMs > nowMs + MAX_CLOCK_SKEW_MS) {
    return { ok: false, error: "deploy approval timestamp is in the future" };
  }
  if (expiresMs <= nowMs) {
    return { ok: false, error: "deploy approval has expired" };
  }

  if (payload.approvedVia === AUTO_DEPLOY_APPROVED_VIA && !isAutoDeployAllowedEnv(payload.env)) {
    return {
      ok: false,
      error: `auto-deploy approval is not allowed for env '${payload.env}'`,
    };
  }

  let verified = false;
  try {
    const sig = Buffer.from(signature, "base64");
    if (sig.byteLength === 64) {
      verified = NodeCrypto.verify(null, canonicalDeployApprovalBytes(payload), publicKeyPem, sig);
    }
  } catch {
    verified = false;
  }
  if (!verified) {
    return { ok: false, error: "deploy approval signature is invalid" };
  }

  if (options?.repo !== undefined) {
    const expectedRepo = normalizeRepoSlug(options.repo);
    const actualRepo = normalizeRepoSlug(payload.repo);
    if (!expectedRepo || actualRepo !== expectedRepo) {
      return {
        ok: false,
        error: `deploy approval repo '${payload.repo}' does not match '${options.repo}'`,
      };
    }
  }

  if (options?.commitSha !== undefined) {
    const expectedSha = options.commitSha.trim().toLowerCase();
    if (
      !DEPLOY_APPROVAL_SHA_RE.test(expectedSha) ||
      payload.commitSha.toLowerCase() !== expectedSha
    ) {
      return {
        ok: false,
        error: `deploy approval commit '${payload.commitSha.slice(0, 12)}' does not match '${expectedSha.slice(0, 12)}'`,
      };
    }
  }

  if (options?.env !== undefined) {
    if (!deployApprovalCoversEnv(payload.env, options.env)) {
      return {
        ok: false,
        error: `deploy approval env '${payload.env}' does not cover '${options.env}'`,
      };
    }
  }

  return { ok: true, payload };
}

function passwdHomeDir(): string {
  try {
    return NodeOS.userInfo().homedir || NodeOS.homedir();
  } catch {
    return NodeOS.homedir();
  }
}

/**
 * Canonical location of MarsCode's Ed25519 guard public key (`~/.t3/userdata/guards/guard-grant-ed25519.pub`).
 * Always resolves from OS passwd home; ignores `T3CODE_HOME`/`HOME` unless BOTH an in-process
 * `allowTestOverride: true` flag and `HOST_GUARDS_TEST=1` are set.
 */
export function defaultGuardSigningPublicKeyPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly allowTestOverride?: boolean | undefined },
): string {
  if (options?.allowTestOverride === true && env.HOST_GUARDS_TEST === "1") {
    if (env.T3CODE_HOME?.trim()) {
      return NodePath.join(env.T3CODE_HOME.trim(), "userdata", "guards", "guard-grant-ed25519.pub");
    }
    if (env.HOME?.trim()) {
      return NodePath.join(env.HOME.trim(), ".t3", "userdata", "guards", "guard-grant-ed25519.pub");
    }
  }
  return NodePath.join(passwdHomeDir(), ".t3", "userdata", "guards", "guard-grant-ed25519.pub");
}

function readRegularOwnedFile(
  filePath: string,
  label: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } {
  let st: NodeFS.Stats;
  try {
    st = NodeFS.lstatSync(filePath);
  } catch {
    return { ok: false, error: `${label} is missing: ${filePath}` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `${label} must be a regular file` };
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    return { ok: false, error: `${label} is not owned by the current user` };
  }
  if (st.size > MAX_APPROVAL_FILE_BYTES) {
    return { ok: false, error: `${label} exceeds maximum size` };
  }
  try {
    return { ok: true, text: NodeFS.readFileSync(filePath, "utf8") };
  } catch (err) {
    return {
      ok: false,
      error: `cannot read ${label}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function readAndVerifyDeployApprovalFile(input: {
  readonly filePath: string;
  readonly pubkeyPath?: string | undefined;
  readonly repo?: string | undefined;
  readonly env?: DeployApprovalEnv | undefined;
  readonly commitSha?: string | undefined;
  readonly envMap?: Readonly<Record<string, string | undefined>> | undefined;
  readonly allowTestOverride?: boolean | undefined;
  readonly nowMs?: number | undefined;
}): DeployApprovalVerifyResult {
  const filePath = input.filePath.trim();
  if (!filePath) return { ok: false, error: "deploy approval file path is empty" };
  const rawFile = readRegularOwnedFile(NodePath.resolve(filePath), "deploy approval file");
  if (!rawFile.ok) return rawFile;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawFile.text) as unknown;
  } catch {
    return { ok: false, error: "deploy approval file is not valid JSON" };
  }

  const pubPath = input.pubkeyPath?.trim()
    ? NodePath.resolve(input.pubkeyPath.trim())
    : defaultGuardSigningPublicKeyPath(input.envMap, {
        allowTestOverride: input.allowTestOverride,
      });
  const rawPub = readRegularOwnedFile(pubPath, "guard public key");
  if (!rawPub.ok) return rawPub;
  if (!rawPub.text.includes("PUBLIC KEY")) {
    return { ok: false, error: "guard public key file is malformed" };
  }

  return verifyDeployApproval(parsedJson, rawPub.text, {
    repo: input.repo,
    env: input.env,
    commitSha: input.commitSha,
    nowMs: input.nowMs,
  });
}
