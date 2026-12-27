// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- intentional boundary outside Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isTrackedDepPath } from "./depsEcosystems.ts";
import { loadPinsSpec } from "./pins.ts";
import { refreshChangedPins, type RefreshPinsOptions } from "./pinsRefresh.ts";
import type { ProcessRunner } from "./types.ts";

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
    if (update.updateType === "pinDigest") continue;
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

export async function runDepPatchExport(
  cwd: string,
  dataFilePath: string,
  nowMs: number = Date.now(),
  options?: {
    readonly refreshPins?: Partial<Omit<RefreshPinsOptions, "root" | "base">> | undefined;
  },
): Promise<ExportPatchReceipt> {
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

  let changed = gitOut(cwd, ["diff", "--no-renames", "--name-only", "-z", "HEAD"])
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  const pinsSpecPath =
    options?.refreshPins?.specPath ?? NodePath.join(cwd, "infra", "ci-host", "sq_pins.json");
  if (NodeFS.existsSync(pinsSpecPath)) {
    const spec = options?.refreshPins?.spec ?? loadPinsSpec(pinsSpecPath);
    const pinFiles = new Set(spec.pins.map((p) => p.file));
    if (changed.some((rel) => pinFiles.has(rel))) {
      await refreshChangedPins({
        ...options?.refreshPins,
        root: cwd,
        base: "HEAD",
        specPath: pinsSpecPath,
        spec,
      });
      changed = gitOut(cwd, ["diff", "--no-renames", "--name-only", "-z", "HEAD"])
        .toString("utf8")
        .split("\0")
        .filter(Boolean);
    }
  }
  const untracked = gitOut(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])
    .toString("utf8")
    .split("\0")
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
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`dependency file is not a regular file: ${relPath}`);
    }
    files[relPath] = sha256Hex(NodeFS.readFileSync(absPath));
  }
  const patch = gitOut(cwd, ["diff", "--binary", "--no-renames", "HEAD"]);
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

export function verifyExportedPatchDigest(
  patchBytes: Buffer | Uint8Array,
  receipt: ExportPatchReceipt,
): void {
  if (sha256Hex(patchBytes) !== receipt.patch) {
    throw new Error("exported patch SHA-256 does not match receipt");
  }
}

export async function readAppliedWorktreePaths(
  run: ProcessRunner,
  worktree: string,
): Promise<ReadonlyArray<string>> {
  const stagedRes = await run({
    command: "git",
    args: ["-C", worktree, "diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD"],
    cwd: worktree,
  });
  if (stagedRes.exitCode !== 0) {
    throw new Error(stagedRes.stderr.trim() || `git diff --cached failed (${stagedRes.exitCode})`);
  }
  const unstagedRes = await run({
    command: "git",
    args: ["-C", worktree, "diff", "--no-renames", "--name-only", "-z"],
    cwd: worktree,
  });
  if (unstagedRes.exitCode !== 0) {
    throw new Error(unstagedRes.stderr.trim() || `git diff failed (${unstagedRes.exitCode})`);
  }
  const untrackedRes = await run({
    command: "git",
    args: ["-C", worktree, "ls-files", "--others", "--exclude-standard", "-z"],
    cwd: worktree,
  });
  if (untrackedRes.exitCode !== 0) {
    throw new Error(
      untrackedRes.stderr.trim() || `git ls-files --others failed (${untrackedRes.exitCode})`,
    );
  }
  const unstaged = unstagedRes.stdout.split("\0").filter(Boolean);
  const untracked = untrackedRes.stdout.split("\0").filter(Boolean);
  if (unstaged.length > 0 || untracked.length > 0) {
    throw new Error(
      `applied patch left unstaged or untracked files: ${[...unstaged, ...untracked].slice(0, 5).join(", ")}`,
    );
  }
  return stagedRes.stdout.split("\0").filter(Boolean);
}

export function verifyAppliedWorktreeMatchesReceipt(
  worktree: string,
  changedPaths: ReadonlyArray<string>,
  receipt: ExportPatchReceipt,
): void {
  const expectedFiles = receipt.files;
  const expectedKeys = new Set(Object.keys(expectedFiles));
  const seen = new Set<string>();
  for (const relPath of changedPaths) {
    if (!isTrackedDepPath(relPath)) {
      throw new Error(`applied patch modified non-dependency path: ${relPath}`);
    }
    if (!expectedKeys.has(relPath)) {
      throw new Error(`applied patch modified unexpected path: ${relPath}`);
    }
    const absPath = NodePath.join(worktree, relPath);
    const stat = NodeFS.lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`applied patch produced non-regular file: ${relPath}`);
    }
    const actualSha = sha256Hex(NodeFS.readFileSync(absPath));
    if (actualSha !== expectedFiles[relPath]) {
      throw new Error(`applied patch digest mismatch for ${relPath}`);
    }
    seen.add(relPath);
  }
  if (seen.size !== expectedKeys.size) {
    throw new Error("applied patch file count does not match export receipt");
  }
}

export function formatReceiptCommitMessage(receipt: ExportPatchReceipt): {
  readonly title: string;
  readonly body: string;
} {
  const count = receipt.updates.length;
  const first = receipt.updates[0]?.depName;
  const title =
    count === 1 && first
      ? `chore(deps): update ${first}`
      : `chore(deps): update ${count} dependencies`;
  const lines = receipt.updates.slice(0, 40).map((u) => {
    const from = u.currentValue ?? "";
    const to = u.newVersion ?? u.newValue ?? "";
    return `- \`${u.depName ?? "unknown"}\` (${u.packageFile ?? ""}): \`${from}\` -> \`${to}\``;
  });
  if (receipt.updates.length > 40) {
    lines.push(`- ...and ${receipt.updates.length - 40} more updates`);
  }
  return {
    title,
    body: `Automated dependency update prepared by Renovate.\n\n${lines.join("\n")}\n`,
  };
}
