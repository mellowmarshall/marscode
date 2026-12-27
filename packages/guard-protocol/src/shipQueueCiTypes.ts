// Pure wire types and bounded validators for PeerLink-dispatched ship-queue CI discovery and execution.

export const SHIP_QUEUE_CI_MAX_STEPS = 32;
export const SHIP_QUEUE_CI_MAX_SECRETS = 64;
export const SHIP_QUEUE_CI_MAX_LIST_ITEMS = 64;
/** Covers `CI_TIMEOUT_MS` (90 min) plus slow-host `ipc_factor` scaling. */
export const SHIP_QUEUE_CI_MAX_STEP_TIMEOUT_MS = 4 * 3_600_000;

const SAFE_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_SHA_RE = /^[0-9a-f]{40}$/;
const ALLOWED_SECRET_KEY_RE =
  /^(?:CLOUDFLARE_API_TOKEN|FLY_API_TOKEN|FLY_ACCESS_TOKEN|HCLOUD_TOKEN|NEON_API_KEY|OP_SERVICE_ACCOUNT_TOKEN|SUPABASE_ACCESS_TOKEN|DOPPLER_TOKEN_[A-Z0-9_]{1,96}|DOPPLER_CONFIGS_[A-Z0-9_]{1,96})$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

function isSafeRelativePath(raw: string): boolean {
  if (!raw || raw.startsWith("/") || raw.startsWith("\\") || CTRL_CHAR_RE.test(raw)) return false;
  const segs = raw.split(/[\\/]/);
  return segs.every((s) => s !== "" && s !== "." && s !== "..");
}

function isSafeRepoSlug(slug: string): boolean {
  if (!SAFE_SLUG_RE.test(slug)) return false;
  const [owner, name] = slug.split("/");
  return Boolean(
    owner &&
    name &&
    owner !== "." &&
    owner !== ".." &&
    name !== "." &&
    name !== ".." &&
    !owner.includes("..") &&
    !name.includes("..") &&
    !owner.startsWith("-") &&
    !name.startsWith("-"),
  );
}

/**
 * Validates and normalizes `baseRef` strictly into `refs/remotes/<remote>/<branch>`, rejecting
 * arbitrary `refs/heads/*`, `refs/tags/*`, or traversal refs so PeerLink CI never overwrites
 * local branches or tags.
 */
export function validateRemoteBaseRef(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    /\s/.test(trimmed) ||
    CTRL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  let stripped = trimmed;
  if (trimmed.startsWith("refs/")) {
    if (!trimmed.startsWith("refs/remotes/")) return null;
    stripped = trimmed.slice("refs/remotes/".length);
  }
  const slash = stripped.indexOf("/");
  if (slash <= 0 || slash === stripped.length - 1) return null;
  const remote = stripped.slice(0, slash);
  const branch = stripped.slice(slash + 1);
  if (
    !SAFE_REMOTE_NAME_RE.test(remote) ||
    remote === "." ||
    remote === ".." ||
    remote.startsWith("-")
  ) {
    return null;
  }
  if (branch.startsWith("-") || branch.endsWith("/") || branch.endsWith(".lock")) return null;
  const branchSegs = branch.split("/");
  if (
    branchSegs.some(
      (s) =>
        s === "" ||
        s === "." ||
        s === ".." ||
        s.startsWith(".") ||
        s.endsWith(".") ||
        /[~^:?*[\\]/.test(s),
    )
  ) {
    return null;
  }
  return `refs/remotes/${remote}/${branch}`;
}

export interface ShipQueueCiPeerInfo {
  readonly environmentId: string;
  readonly label: string;
  readonly hostname: string;
  readonly os: string;
  readonly arch: string;
  readonly cpus: number;
  readonly cpuPct: number;
  readonly power: "ac" | "battery";
  readonly dataRoot: string;
  readonly tools: Readonly<Record<string, string>>;
  readonly maintenance: boolean;
  readonly sampledAtIso: string;
}

export interface ShipQueueCiStepSpec {
  readonly name: string;
  readonly cmdline: string;
  readonly withholdSecrets: boolean;
  readonly timeoutMs: number;
  readonly stamp?: boolean | undefined;
}

export interface ShipQueueCiRunRequest {
  readonly jobId: string;
  readonly repo: string;
  readonly repoName: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly ontoSha: string;
  readonly tipSha: string;
  readonly bundleBase64: string;
  readonly body: string;
  readonly steps: ReadonlyArray<ShipQueueCiStepSpec>;
  readonly secrets: Readonly<Record<string, string>>;
  readonly ciEnvFile?: string | undefined;
  readonly ciEvidence: ReadonlyArray<string>;
  readonly passExcludes: ReadonlyArray<string>;
  readonly ciTools: ReadonlyArray<string>;
  readonly ciServices: ReadonlyArray<string>;
  readonly ciPaths?: ReadonlyArray<string> | undefined;
  readonly ciCores?: number | undefined;
  readonly ciWorkers?: number | undefined;
  readonly ownerApproved?: boolean | undefined;
  readonly approvedGates?: ReadonlyArray<string> | undefined;
  readonly verifiedOpenIssues?: ReadonlyArray<string> | undefined;
  readonly pr?: number | undefined;
  readonly jobsBehind?: number | undefined;
  readonly includePassProof?: boolean | undefined;
}

export type ShipQueueCiRunStreamEvent =
  | { readonly type: "log"; readonly text: string }
  | {
      readonly type: "service_timing";
      readonly name: string;
      readonly ms: number;
      readonly ok: boolean;
    }
  | {
      readonly type: "step";
      readonly name: string;
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly durationMs: number;
    }
  | { readonly type: "evidence"; readonly base64: string }
  | {
      readonly type: "result";
      readonly kind: "ran" | "refused" | "infra" | "need_full_bundle";
      readonly detail?: string | undefined;
      readonly passProof?: {
        readonly head: string;
        readonly clean: boolean;
        readonly tools: Readonly<Record<string, string>>;
      };
    }
  | { readonly type: "ping" }
  | { readonly type: "exit"; readonly code: number };

function parseBoundedStringArray(
  raw: unknown,
  maxItems = SHIP_QUEUE_CI_MAX_LIST_ITEMS,
): ReadonlyArray<string> | null {
  if (!Array.isArray(raw) || raw.length > maxItems) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || CTRL_CHAR_RE.test(item) || item.length > 512) return null;
    out.push(item);
  }
  return out;
}

function parseSteps(raw: unknown): ReadonlyArray<ShipQueueCiStepSpec> | null {
  if (!Array.isArray(raw) || raw.length > SHIP_QUEUE_CI_MAX_STEPS) return null;
  const out: ShipQueueCiStepSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.name !== "string" ||
      !SAFE_NAME_RE.test(rec.name) ||
      typeof rec.cmdline !== "string" ||
      !rec.cmdline.trim() ||
      rec.cmdline.length > 2048 ||
      CTRL_CHAR_RE.test(rec.cmdline) ||
      typeof rec.withholdSecrets !== "boolean" ||
      typeof rec.timeoutMs !== "number" ||
      !Number.isFinite(rec.timeoutMs) ||
      rec.timeoutMs <= 0 ||
      rec.timeoutMs > SHIP_QUEUE_CI_MAX_STEP_TIMEOUT_MS
    ) {
      return null;
    }
    if (rec.stamp !== undefined && typeof rec.stamp !== "boolean") return null;
    out.push({
      name: rec.name,
      cmdline: rec.cmdline,
      withholdSecrets: rec.withholdSecrets,
      timeoutMs: Math.floor(rec.timeoutMs),
      ...(rec.stamp !== undefined ? { stamp: rec.stamp } : {}),
    });
  }
  return out;
}

function parseSecrets(raw: unknown): Readonly<Record<string, string>> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > SHIP_QUEUE_CI_MAX_SECRETS) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (
      !ALLOWED_SECRET_KEY_RE.test(k) ||
      typeof v !== "string" ||
      v.length > 16_384 ||
      /[\x00\r\n]/.test(v)
    ) {
      return null;
    }
    out[k] = v;
  }
  return out;
}

export function parseShipQueueCiRunRequest(raw: unknown): ShipQueueCiRunRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.jobId !== "string" ||
    !SAFE_NAME_RE.test(rec.jobId) ||
    rec.jobId === "." ||
    rec.jobId === ".." ||
    typeof rec.repo !== "string" ||
    !isSafeRepoSlug(rec.repo) ||
    typeof rec.repoName !== "string" ||
    !SAFE_NAME_RE.test(rec.repoName) ||
    rec.repoName === "." ||
    rec.repoName === ".." ||
    rec.repoName.startsWith("-") ||
    typeof rec.branch !== "string" ||
    !rec.branch.trim() ||
    rec.branch.startsWith("-") ||
    rec.branch.includes("..") ||
    rec.branch.length > 200 ||
    CTRL_CHAR_RE.test(rec.branch) ||
    typeof rec.baseRef !== "string" ||
    validateRemoteBaseRef(rec.baseRef) === null ||
    typeof rec.baseSha !== "string" ||
    !SAFE_SHA_RE.test(rec.baseSha) ||
    typeof rec.ontoSha !== "string" ||
    !SAFE_SHA_RE.test(rec.ontoSha) ||
    typeof rec.tipSha !== "string" ||
    !SAFE_SHA_RE.test(rec.tipSha) ||
    typeof rec.bundleBase64 !== "string" ||
    rec.bundleBase64.length === 0 ||
    typeof rec.body !== "string"
  ) {
    return null;
  }
  const steps = parseSteps(rec.steps);
  const secrets = parseSecrets(rec.secrets);
  const ciEvidence = parseBoundedStringArray(rec.ciEvidence);
  const passExcludes = parseBoundedStringArray(rec.passExcludes);
  const ciTools = parseBoundedStringArray(rec.ciTools);
  const ciServices = parseBoundedStringArray(rec.ciServices);
  if (!steps || !secrets || !ciEvidence || !passExcludes || !ciTools || !ciServices) return null;
  if (!ciEvidence.every(isSafeRelativePath)) return null;

  const ciPaths = rec.ciPaths !== undefined ? parseBoundedStringArray(rec.ciPaths) : undefined;
  if (ciPaths === null || (ciPaths !== undefined && !ciPaths.every(isSafeRelativePath))) {
    return null;
  }

  const approvedGates =
    rec.approvedGates !== undefined ? parseBoundedStringArray(rec.approvedGates) : undefined;
  if (rec.approvedGates !== undefined && approvedGates === null) return null;
  const verifiedOpenIssues =
    rec.verifiedOpenIssues !== undefined
      ? parseBoundedStringArray(rec.verifiedOpenIssues)
      : undefined;
  if (rec.verifiedOpenIssues !== undefined && verifiedOpenIssues === null) return null;

  if (
    rec.ciEnvFile !== undefined &&
    (typeof rec.ciEnvFile !== "string" || !isSafeRelativePath(rec.ciEnvFile.trim()))
  ) {
    return null;
  }
  const ciEnvFile = typeof rec.ciEnvFile === "string" ? rec.ciEnvFile.trim() : undefined;
  const posInt = (v: unknown) =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : undefined;

  return {
    jobId: rec.jobId,
    repo: rec.repo,
    repoName: rec.repoName,
    branch: rec.branch,
    baseRef: rec.baseRef,
    baseSha: rec.baseSha,
    ontoSha: rec.ontoSha,
    tipSha: rec.tipSha,
    bundleBase64: rec.bundleBase64,
    body: rec.body,
    steps,
    secrets,
    ...(ciEnvFile ? { ciEnvFile } : {}),
    ciEvidence,
    passExcludes,
    ciTools,
    ciServices,
    ...(ciPaths && ciPaths.length > 0 ? { ciPaths } : {}),
    ...(posInt(rec.ciCores) !== undefined ? { ciCores: posInt(rec.ciCores) } : {}),
    ...(posInt(rec.ciWorkers) !== undefined ? { ciWorkers: posInt(rec.ciWorkers) } : {}),
    ...(typeof rec.ownerApproved === "boolean" ? { ownerApproved: rec.ownerApproved } : {}),
    ...(approvedGates ? { approvedGates } : {}),
    ...(verifiedOpenIssues ? { verifiedOpenIssues } : {}),
    ...(posInt(rec.pr) !== undefined ? { pr: posInt(rec.pr) } : {}),
    ...(posInt(rec.jobsBehind) !== undefined ? { jobsBehind: posInt(rec.jobsBehind) } : {}),
    ...(typeof rec.includePassProof === "boolean"
      ? { includePassProof: rec.includePassProof }
      : {}),
  };
}
