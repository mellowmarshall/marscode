// oxlint-disable effecttsgo/node-builtin-import -- Persisted state and permanent-error classification for CI host tool-drift reconciliation.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface HostReconcileState {
  readonly lastAttemptAtMs: number;
  readonly consecutiveFailures: number;
  readonly nextEligibleAtMs: number;
  readonly lastError?: string | undefined;
  readonly lastInstalledTools?: ReadonlyArray<string> | undefined;
  readonly lastManifestDigest?: string | undefined;
  readonly lastRootRequestId?: string | undefined;
  readonly lastRootRequestAtMs?: number | undefined;
  readonly blockedRootRequestId?: string | undefined;
}

export interface ToolDriftReconcilePersistedState {
  readonly schema: 1;
  readonly lastSweepAtMs: number;
  readonly lastManifestDigest?: string | undefined;
  readonly hosts: Readonly<Record<string, HostReconcileState>>;
}

export function computeManifestDigest(manifestPath: string | undefined): string | undefined {
  if (!manifestPath) return undefined;
  try {
    return NodeCrypto.createHash("sha256")
      .update(NodeFS.readFileSync(manifestPath))
      .digest("hex")
      .slice(0, 16);
  } catch {
    return undefined;
  }
}

const ROOT_FAILURE_LINE_RE = /\broot result=failed:\s/;

const PERMANENT_ROOT_PROVISION_ERROR_RE =
  /\b(?:Unable to locate package|has no installation candidate|Couldn't find any package|is not available, but is referred to by another package|a password is required|is not in the sudoers file)\b/i;

export function isPermanentRootProvisionError(message: string): boolean {
  return ROOT_FAILURE_LINE_RE.test(message) && PERMANENT_ROOT_PROVISION_ERROR_RE.test(message);
}

export function toolDriftReconcileStatePath(queueRoot: string): string {
  return NodePath.join(queueRoot, "hosts", "tool-drift-reconcile.json");
}

export function readToolDriftReconcileState(queueRoot: string): ToolDriftReconcilePersistedState {
  const filePath = toolDriftReconcileStatePath(queueRoot);
  if (!NodeFS.existsSync(filePath)) {
    return { schema: 1, lastSweepAtMs: 0, hosts: {} };
  }
  try {
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const lastSweepAtMs =
      typeof raw.lastSweepAtMs === "number" && Number.isFinite(raw.lastSweepAtMs)
        ? raw.lastSweepAtMs
        : 0;
    const rawHosts =
      raw.hosts && typeof raw.hosts === "object" && !Array.isArray(raw.hosts)
        ? (raw.hosts as Record<string, unknown>)
        : {};
    const hosts: Record<string, HostReconcileState> = {};
    for (const [name, item] of Object.entries(rawHosts)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      hosts[name] = {
        lastAttemptAtMs:
          typeof rec.lastAttemptAtMs === "number" && Number.isFinite(rec.lastAttemptAtMs)
            ? rec.lastAttemptAtMs
            : 0,
        consecutiveFailures:
          typeof rec.consecutiveFailures === "number" &&
          Number.isInteger(rec.consecutiveFailures) &&
          rec.consecutiveFailures >= 0
            ? rec.consecutiveFailures
            : 0,
        nextEligibleAtMs:
          typeof rec.nextEligibleAtMs === "number" && Number.isFinite(rec.nextEligibleAtMs)
            ? rec.nextEligibleAtMs
            : 0,
        ...(typeof rec.lastError === "string" ? { lastError: rec.lastError } : {}),
        ...(Array.isArray(rec.lastInstalledTools)
          ? {
              lastInstalledTools: rec.lastInstalledTools.filter(
                (t): t is string => typeof t === "string",
              ),
            }
          : {}),
        ...(typeof rec.lastManifestDigest === "string"
          ? { lastManifestDigest: rec.lastManifestDigest }
          : {}),
        ...(typeof rec.lastRootRequestId === "string"
          ? { lastRootRequestId: rec.lastRootRequestId }
          : {}),
        ...(typeof rec.lastRootRequestAtMs === "number" && Number.isFinite(rec.lastRootRequestAtMs)
          ? { lastRootRequestAtMs: rec.lastRootRequestAtMs }
          : {}),
        ...(typeof rec.blockedRootRequestId === "string"
          ? { blockedRootRequestId: rec.blockedRootRequestId }
          : {}),
      };
    }
    return {
      schema: 1,
      lastSweepAtMs,
      ...(typeof raw.lastManifestDigest === "string"
        ? { lastManifestDigest: raw.lastManifestDigest }
        : {}),
      hosts,
    };
  } catch {
    return { schema: 1, lastSweepAtMs: 0, hosts: {} };
  }
}

export function mergeAndWriteReconcileState(
  queueRoot: string,
  sweepAtMs: number,
  updatedHosts: Readonly<Record<string, HostReconcileState>>,
  manifestDigest?: string | undefined,
): void {
  const latest = readToolDriftReconcileState(queueRoot);
  const nextManifestDigest = manifestDigest ?? latest.lastManifestDigest;
  const merged: ToolDriftReconcilePersistedState = {
    schema: 1,
    lastSweepAtMs: Math.max(latest.lastSweepAtMs, sweepAtMs),
    ...(nextManifestDigest ? { lastManifestDigest: nextManifestDigest } : {}),
    hosts: { ...latest.hosts, ...updatedHosts },
  };
  const filePath = toolDriftReconcileStatePath(queueRoot);
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${NodeCrypto.randomUUID()}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, filePath);
}
