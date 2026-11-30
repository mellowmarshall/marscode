// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { isTrackedDepPath } from "./depsEcosystems.ts";
import type { DepReportRecord, DepUpdateItem } from "./depsTypes.ts";

export interface ExportPatchReceipt {
  readonly base: string;
  readonly files: Readonly<Record<string, string>>;
  readonly patch: string;
  readonly updates: ReadonlyArray<Record<string, unknown>>;
}

interface PostUpgradeData {
  readonly errors?: ReadonlyArray<unknown>;
  readonly updates?: ReadonlyArray<Record<string, unknown>>;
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

function targetSignature(u: Record<string, unknown> | DepUpdateItem): string {
  const rec = u as Record<string, unknown>;
  return JSON.stringify([
    String(rec.packageFile ?? ""),
    String(rec.depName ?? ""),
    String(rec.newValue ?? rec.newVersion ?? ""),
    String(rec.newDigest ?? ""),
  ]);
}

function atomicWriteJson(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, filePath);
}

export function runDepPatchExport(cwd: string, dataFilePath: string): ExportPatchReceipt {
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
  const approvedPath = NodePath.join(outDir, "approved.json");
  const approved = JSON.parse(NodeFS.readFileSync(approvedPath, "utf8")) as DepReportRecord;
  const actualUpdates = Array.isArray(raw.updates) ? raw.updates : [];
  const expectedSigs = new Set(approved.updates.map((u) => targetSignature(u)));
  for (const actual of actualUpdates) {
    if (!expectedSigs.has(targetSignature(actual))) {
      throw new Error(
        `Renovate produced unapproved target: ${String(actual.packageFile ?? "")}:${String(actual.depName ?? "")}`,
      );
    }
  }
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
  const allowedFiles = new Set(Object.keys(approved.files ?? {}));
  const files: Record<string, string> = {};
  for (const relPath of changed) {
    if (!isTrackedDepPath(relPath) && !allowedFiles.has(relPath)) {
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

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  const dataFile = process.env.RENOVATE_POST_UPGRADE_COMMAND_DATA_FILE ?? "";
  try {
    if (!dataFile) throw new Error("RENOVATE_POST_UPGRADE_COMMAND_DATA_FILE is not set");
    runDepPatchExport(process.cwd(), dataFile);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(dataFile, "utf8")) as PostUpgradeData;
      if (parsed.output && NodeFS.existsSync(parsed.output)) {
        const complete = NodePath.join(parsed.output, "complete.json");
        if (!NodeFS.existsSync(complete)) {
          NodeFS.writeFileSync(NodePath.join(parsed.output, "error.txt"), `${msg}\n`);
        }
      }
    } catch {
      // ignore error recording failure
    }
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  }
}
