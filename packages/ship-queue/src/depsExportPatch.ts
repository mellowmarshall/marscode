// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isTrackedDepPath } from "./depsEcosystems.ts";

export const MINIMUM_RELEASE_AGE = "7 days";
export const MINIMUM_RELEASE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface ExportedDepUpdate {
  readonly depName?: string;
  readonly packageFile?: string;
  readonly currentValue?: string;
  readonly newValue?: string;
  readonly newVersion?: string;
  readonly updateType?: string;
  readonly releaseTimestamp?: string | null;
  readonly isVulnerabilityAlert?: boolean;
}

export interface ExportPatchReceipt {
  readonly base: string;
  readonly files: Readonly<Record<string, string>>;
  readonly patch: string;
  readonly updates: ReadonlyArray<ExportedDepUpdate>;
}

interface PostUpgradeData {
  readonly errors?: ReadonlyArray<unknown>;
  readonly updates?: ReadonlyArray<ExportedDepUpdate>;
  readonly output?: string;
}

function gitOut(cwd: string, args: ReadonlyArray<string>): Buffer {
  return NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
}

function sha256Hex(data: Buffer | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function atomicWriteJson(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, filePath);
}

function assertUpdateReleaseAge(updates: ReadonlyArray<ExportedDepUpdate>, nowMs: number): void {
  for (const update of updates) {
    if (update.isVulnerabilityAlert === true || update.updateType === "pinDigest") continue;
    const rawTs = typeof update.releaseTimestamp === "string" ? update.releaseTimestamp.trim() : "";
    const parsedMs = rawTs ? Date.parse(rawTs) : Number.NaN;
    if (!Number.isFinite(parsedMs)) {
      throw new Error(
        `refused undated dependency update: ${update.depName ?? "unknown"} (${update.newVersion ?? update.newValue ?? "unknown"})`,
      );
    }
    if (nowMs - parsedMs < MINIMUM_RELEASE_AGE_MS) {
      throw new Error(
        `refused update younger than ${MINIMUM_RELEASE_AGE}: ${update.depName ?? "unknown"} ${update.newVersion ?? update.newValue ?? ""}`.trim(),
      );
    }
  }
}

export function runDepPatchExport(
  cwd: string,
  dataFilePath: string,
  nowMs: number = Date.now(),
): ExportPatchReceipt {
  const raw = JSON.parse(NodeFS.readFileSync(dataFilePath, "utf8")) as PostUpgradeData;
  const outDir = typeof raw.output === "string" ? raw.output : "";
  if (
    !outDir ||
    !NodeFS.existsSync(outDir) ||
    NodeFS.existsSync(NodePath.join(outDir, "complete.json"))
  ) {
    throw new Error("export directory is missing or already complete");
  }
  if (Array.isArray(raw.errors) && raw.errors.length > 0) {
    throw new Error(`Renovate artifact errors: ${JSON.stringify(raw.errors).slice(0, 1000)}`);
  }
  const actualUpdates = Array.isArray(raw.updates) ? raw.updates : [];
  if (actualUpdates.length === 0) {
    throw new Error("missing Renovate update metadata");
  }
  assertUpdateReleaseAge(actualUpdates, nowMs);

  const changed = gitOut(cwd, ["diff", "--name-only", "HEAD"])
    .toString("utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const untracked = gitOut(cwd, ["ls-files", "--others", "--exclude-standard"])
    .toString("utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (untracked.length > 0) {
    throw new Error(`unexpected untracked files: ${untracked.slice(0, 5).join(", ")}`);
  }
  if (changed.length === 0) {
    throw new Error("empty dependency update diff");
  }
  const files: Record<string, string> = {};
  for (const relPath of changed) {
    if (!isTrackedDepPath(relPath)) {
      throw new Error(`non-dependency file changed: ${relPath}`);
    }
    const absPath = NodePath.join(cwd, relPath);
    const stat = NodeFS.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`dependency file is a symlink: ${relPath}`);
    }
    files[relPath] = sha256Hex(NodeFS.readFileSync(absPath));
  }
  const patch = gitOut(cwd, ["diff", "--binary", "HEAD"]);
  NodeFS.writeFileSync(NodePath.join(outDir, "changes.patch"), patch, { mode: 0o600 });
  const base = gitOut(cwd, ["rev-parse", "HEAD"]).toString("utf8").trim();
  const receipt: ExportPatchReceipt = {
    base,
    files,
    patch: sha256Hex(patch),
    updates: actualUpdates,
  };
  atomicWriteJson(NodePath.join(outDir, "complete.json"), receipt);
  return receipt;
}
