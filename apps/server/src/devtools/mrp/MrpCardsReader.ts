// oxlint-disable effecttsgo/node-builtin-import -- Reads MRP run manifests/cards and discovers workspace card JSON files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { extractCardIds } from "./MrpRunDiscovery.ts";
import { asRecord, isInside, readSafeJson, realDirectory } from "./MrpSafeFs.ts";
import type {
  MrpParamCount,
  MrpRunCardsResponse,
  MrpRunEntry,
  MrpRunMeta,
  MrpTrainerStateSummary,
  MrpWorkspaceCard,
  MrpWorkspaceCardsResponse,
} from "./MrpTypes.ts";

const MAX_TRAINER_STATE_BYTES = 2 * 1024 * 1024;
const MAX_CARDS = 100;
const MAX_TOTAL_CARD_BYTES = 4 * 1024 * 1024;
const MAX_DIRS_VISITED = 500;
const MAX_ENTRIES_PER_DIR = 500;
const MAX_MANIFEST_CARDS = 32;
const MAX_COMPONENTS = 64;
const MAX_SUMMARY_CHARS = 240;

function str(rec: Record<string, unknown>, ...keys: ReadonlyArray<string>): string | null {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

function num(rec: Record<string, unknown>, ...keys: ReadonlyArray<string>): number | null {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return null;
}

function bool(rec: Record<string, unknown>, ...keys: ReadonlyArray<string>): boolean | null {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "boolean") return v;
  }
  return null;
}

function extractMeta(rec: Record<string, unknown>): MrpRunMeta {
  const repo = asRecord(rec.repo);
  const schema = rec.schema_version ?? rec.schemaVersion;
  return {
    runId: str(rec, "run_id", "runId"),
    command: str(rec, "command", "cmd"),
    createdUtc: str(rec, "created_utc", "createdUtc", "created_at"),
    repoSha: str(rec, "repo_sha", "git_sha") ?? (repo ? str(repo, "sha", "commit") : null),
    repoDirty: bool(rec, "repo_dirty", "git_dirty") ?? (repo ? bool(repo, "dirty") : null),
    initMode: str(rec, "init_mode", "initMode"),
    schemaVersion: typeof schema === "string" || typeof schema === "number" ? schema : null,
    cardsFingerprint: str(rec, "cards_fingerprint", "cardsFingerprint"),
    toolchain: asRecord(rec.toolchain),
  };
}

function extractManifestCards(rec: Record<string, unknown>): Record<string, unknown> {
  const cards = asRecord(rec.cards);
  if (cards === null) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cards).slice(0, MAX_MANIFEST_CARDS)) {
    if (value !== null && typeof value === "object") out[key] = value;
  }
  return out;
}

function extractParamCount(rec: Record<string, unknown>): MrpParamCount {
  const byComponent: Record<string, number> = {};
  const raw = asRecord(rec.by_component) ?? asRecord(rec.byComponent) ?? asRecord(rec.components);
  if (raw) {
    for (const [key, value] of Object.entries(raw).slice(0, MAX_COMPONENTS)) {
      if (typeof value === "number" && Number.isFinite(value)) byComponent[key] = value;
    }
  }
  return {
    total: num(rec, "total", "total_params"),
    nonembed: num(rec, "nonembed", "non_embedding", "nonembedding"),
    embeddings: num(rec, "embeddings", "embedding"),
    byComponent,
  };
}

function modelCardParamCount(manifestRec: Record<string, unknown> | null): MrpParamCount | null {
  const model = asRecord(asRecord(manifestRec?.cards)?.model);
  const total = model ? num(model, "param_count", "total_params", "params") : null;
  if (model === null || total === null) return null;
  return {
    total,
    nonembed: num(model, "nonembed_params", "nonembed"),
    embeddings: num(model, "embedding_params", "embeddings"),
    byComponent: {},
  };
}

function extractTrainerState(rec: Record<string, unknown>): MrpTrainerStateSummary {
  return {
    globalStep: num(rec, "global_step"),
    maxSteps: num(rec, "max_steps"),
    epoch: num(rec, "epoch"),
    evalSteps: num(rec, "eval_steps"),
    bestMetric: num(rec, "best_metric"),
    bestGlobalStep: num(rec, "best_global_step"),
    bestModelCheckpoint: str(rec, "best_model_checkpoint"),
  };
}

/** Reads the viewable sidecars of one run; every file stays inside the run directory. */
export async function readRunCards(entry: MrpRunEntry): Promise<MrpRunCardsResponse> {
  const runDirReal = await realDirectory(entry.runDir);
  const read = (file: string, maxBytes?: number) =>
    runDirReal === null
      ? Promise.resolve(null)
      : readSafeJson(NodePath.join(runDirReal, file), {
          withinReal: runDirReal,
          ...(maxBytes !== undefined ? { maxBytes } : {}),
        });
  const [manifest, params, trainer, audit] = await Promise.all([
    read("run_manifest.json"),
    read("param_count.json"),
    read("trainer_state.json", MAX_TRAINER_STATE_BYTES),
    read("optimizer_audit.json"),
  ]);
  const manifestRec = asRecord(manifest?.value);
  const paramsRec = asRecord(params?.value);
  const trainerRec = asRecord(trainer?.value);
  return {
    runId: entry.runId,
    cardIds: extractCardIds(manifestRec) ?? {},
    cards: manifestRec ? extractManifestCards(manifestRec) : {},
    meta: manifestRec ? extractMeta(manifestRec) : null,
    paramCount: paramsRec ? extractParamCount(paramsRec) : modelCardParamCount(manifestRec),
    trainerState: trainerRec ? extractTrainerState(trainerRec) : null,
    optimizerAudit: asRecord(audit?.value),
  };
}

async function listDir(dir: string): Promise<Array<NodeFS.Dirent>> {
  try {
    const entries = await NodeFS.promises.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => !e.name.startsWith("."))
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_ENTRIES_PER_DIR);
  } catch {
    return [];
  }
}

function cardSummary(data: unknown): string | null {
  const rec = asRecord(data);
  if (rec === null) return null;
  const text = str(rec, "description", "summary", "title", "name", "card_id", "id", "kind");
  return text === null ? null : text.slice(0, MAX_SUMMARY_CHARS);
}

function cardId(realPath: string, relativePath: string): string {
  const hash = NodeCrypto.createHash("sha256").update(realPath).digest("base64url").slice(0, 12);
  const slug = relativePath
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
  return `${slug || "card"}-${hash}`;
}

interface CardsDir {
  readonly dir: string;
  readonly group: string | null;
}

async function cardsDirsIn(
  rootReal: string,
  budget: { visited: number },
): Promise<Array<CardsDir>> {
  const out: Array<CardsDir> = [];
  if (budget.visited >= MAX_DIRS_VISITED) return out;
  budget.visited += 1;
  for (const entry of await listDir(rootReal)) {
    if (budget.visited >= MAX_DIRS_VISITED) break;
    if (!entry.isDirectory()) continue;
    if (entry.name === "cards") out.push({ dir: NodePath.join(rootReal, "cards"), group: null });
    if (entry.name !== "projects") continue;
    const projectsDir = NodePath.join(rootReal, "projects");
    budget.visited += 1;
    for (const project of await listDir(projectsDir)) {
      if (budget.visited >= MAX_DIRS_VISITED) break;
      if (!project.isDirectory()) continue;
      budget.visited += 1;
      const projectDir = NodePath.join(projectsDir, project.name);
      const hasCards = (await listDir(projectDir)).some(
        (e) => e.isDirectory() && e.name === "cards",
      );
      if (hasCards) out.push({ dir: NodePath.join(projectDir, "cards"), group: project.name });
    }
  }
  return out;
}

/**
 * Finds `*.json` cards in `<root>/cards/` and `<root>/projects/<p>/cards/` (plus one subdirectory
 * level), bounded by `MAX_CARDS` and `MAX_DIRS_VISITED`. Never follows symlinks.
 */
export async function discoverWorkspaceCards(
  roots: ReadonlyArray<string>,
  workspace: string | null = null,
): Promise<MrpWorkspaceCardsResponse> {
  const cards: Array<MrpWorkspaceCard> = [];
  const seen = new Set<string>();
  const workspaceReal = workspace === null ? null : await realDirectory(workspace);
  const budget = { visited: 0 };
  let totalBytes = 0;
  let truncated = false;

  const addFile = async (rootReal: string, dir: string, name: string, group: string | null) => {
    if (cards.length >= MAX_CARDS) {
      truncated = true;
      return;
    }
    const filePath = NodePath.join(dir, name);
    if (seen.has(filePath)) return;
    const read = await readSafeJson(filePath, { withinReal: rootReal });
    if (read === null) return;
    if (totalBytes + read.size > MAX_TOTAL_CARD_BYTES) {
      truncated = true;
      return;
    }
    totalBytes += read.size;
    seen.add(filePath);
    const relativePath = NodePath.relative(rootReal, filePath).split(NodePath.sep).join("/");
    cards.push({
      id: cardId(filePath, relativePath),
      name: name.replace(/\.json$/i, ""),
      group,
      relativePath,
      updatedAtMs: Math.round(read.mtimeMs),
      summary: cardSummary(read.value),
      inWorkspace: workspaceReal !== null && rootReal === workspaceReal,
      data: read.value,
    });
  };

  for (const root of roots) {
    if (cards.length >= MAX_CARDS || budget.visited >= MAX_DIRS_VISITED) break;
    const rootReal = await realDirectory(root);
    if (rootReal === null) continue;
    for (const { dir, group } of await cardsDirsIn(rootReal, budget)) {
      const queue: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
      while (queue.length > 0 && budget.visited < MAX_DIRS_VISITED && cards.length < MAX_CARDS) {
        const current = queue.shift()!;
        budget.visited += 1;
        if (!isInside(current.dir, rootReal)) continue;
        for (const entry of await listDir(current.dir)) {
          if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
            await addFile(rootReal, current.dir, entry.name, group);
          } else if (entry.isDirectory() && current.depth < 1) {
            queue.push({ dir: NodePath.join(current.dir, entry.name), depth: current.depth + 1 });
          }
        }
      }
      if (budget.visited >= MAX_DIRS_VISITED) truncated = true;
    }
  }
  return { cards, truncated };
}
