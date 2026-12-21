// oxlint-disable effecttsgo/node-builtin-import -- Scans tracked repo files and manifests for AI/ML/RSI signals.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { git } from "./git.ts";

export interface AiWorkSignal {
  readonly kind: "file" | "dependency" | "manifest";
  readonly file: string;
  readonly detail: string;
}

export interface AiWorkDetection {
  readonly hasAiWork: boolean;
  readonly signals: ReadonlyArray<AiWorkSignal>;
}

const SKIP_DIRS = new Set([".git", "node_modules", "target", ".venv", "venv", "dist", "build"]);
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_WALK_FILES = 20_000;

const AI_FILE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|\/)rsi\.json$/, "RSI manifest"],
  [/(?:^|\/)holdout_ledger\.json$/, "RSI holdout ledger"],
  [/(?:^|\/)scripts\/rsi\/[^/]+\.(?:py|ts|js|rs)$/, "RSI pipeline directory"],
  [/(?:^|\/)rsi[_-][^/]+\.(?:py|ts|rs)$/, "RSI module"],
  [/(?:^|\/)train[_-][^/]*\.py$/, "model training script"],
  [/(?:^|\/)finetune[^/]*\.(?:py|ts)$/, "fine-tuning script"],
  [/(?:^|\/)distill[^/]*\.(?:py|ts)$/, "distillation script"],
  [/\.(?:gguf|cerno|safetensors|onnx|pt|pth|ckpt)$/, "tracked model artifact"],
];

const PYTHON_ML_DEPS = [
  "torch",
  "transformers",
  "peft",
  "trl",
  "accelerate",
  "tunix",
  "vllm",
  "mlx",
  "llama-cpp-python",
  "onnxruntime",
  "dspy",
  "gepa",
] as const;

const RUST_ML_DEPS = ["candle-core", "burn", "ort", "llama-cpp", "ggml"] as const;

const JS_ML_DEPS = ["@huggingface/transformers", "@mlc-ai/web-llm"] as const;

const ROOT_SKIP_PREFIXES = /^(?:\.repos|packages\/playbook)\//;
const FIXTURE_CODE_SEGMENTS = /(?:^|\/)(?:__fixtures__|fixtures|testdata)\//;
const MANIFEST_OR_MODEL_RE =
  /(?:^|\/)(?:pyproject\.toml|requirements.*\.txt|Cargo\.toml|package\.json|rsi\.json|holdout_ledger\.json)$|\.(?:gguf|cerno|safetensors|onnx|pt|pth|ckpt)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$/;

function normalizeRel(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function listRepoFiles(root: string): ReadonlyArray<string> {
  const res = git(root, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  if (res.code === 0) {
    return res.stdout.split(/\r?\n/).map(normalizeRel).filter(Boolean);
  }
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0 && files.length < MAX_WALK_FILES) {
    const dir = stack.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(NodePath.join(dir, entry.name));
      } else if (entry.isFile()) {
        files.push(normalizeRel(NodePath.relative(root, NodePath.join(dir, entry.name))));
      }
    }
  }
  return files;
}

function readSmallFile(root: string, rel: string): string | null {
  try {
    const full = NodePath.join(root, rel);
    const st = NodeFS.lstatSync(full);
    if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) return null;
    return NodeFS.readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasPythonDep(text: string, dep: string): boolean {
  const escaped = escapeRe(dep);
  const reqRe = new RegExp(
    `^\\s*${escaped}(?:\\s*\\[[^\\]]*\\])?(?:\\s*(?:==|>=|<=|~=|!=|>|<|@|$))`,
    "im",
  );
  const tomlArrRe = new RegExp(
    `["']${escaped}(?:\\[[^\\]]*\\])?(?:==|>=|<=|~=|!=|>|<|@|["'])`,
    "i",
  );
  const tomlKeyRe = new RegExp(`^\\s*${escaped}\\s*=`, "im");
  return reqRe.test(text) || tomlArrRe.test(text) || tomlKeyRe.test(text);
}

function hasRustDep(text: string, dep: string): boolean {
  const escaped = escapeRe(dep);
  return new RegExp(`^\\s*${escaped}\\s*=`, "m").test(text);
}

function detectManifestDeps(root: string, rel: string, out: AiWorkSignal[]): void {
  const base = NodePath.posix.basename(rel);
  if (base === "pyproject.toml" || /^requirements.*\.txt$/.test(base)) {
    const text = readSmallFile(root, rel);
    if (!text) return;
    for (const dep of PYTHON_ML_DEPS) {
      if (hasPythonDep(text, dep)) {
        out.push({ kind: "dependency", file: rel, detail: `Python ML dependency '${dep}'` });
        return;
      }
    }
    return;
  }
  if (base === "Cargo.toml") {
    const text = readSmallFile(root, rel);
    if (!text) return;
    for (const dep of RUST_ML_DEPS) {
      if (hasRustDep(text, dep)) {
        out.push({ kind: "dependency", file: rel, detail: `Rust ML dependency '${dep}'` });
        return;
      }
    }
    return;
  }
  if (base === "package.json") {
    const text = readSmallFile(root, rel);
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const obj = parsed as Record<string, unknown>;
    const deps = {
      ...(obj.dependencies && typeof obj.dependencies === "object"
        ? (obj.dependencies as Record<string, unknown>)
        : {}),
      ...(obj.devDependencies && typeof obj.devDependencies === "object"
        ? (obj.devDependencies as Record<string, unknown>)
        : {}),
    };
    for (const dep of JS_ML_DEPS) {
      if (dep in deps) {
        out.push({ kind: "dependency", file: rel, detail: `JS ML dependency '${dep}'` });
        return;
      }
    }
  }
}

/**
 * Detect whether a repository contains AI/ML model training, distillation, local
 * inference artifacts, or RSI loop code. Plain apps that only invoke remote LLM APIs
 * stay false so non-AI repositories are never forced into contracts.rsi.
 */
export function detectAiWork(root: string): AiWorkDetection {
  const files = listRepoFiles(root);
  const signals: AiWorkSignal[] = [];
  const seen = new Set<string>();

  for (const rel of files) {
    if (ROOT_SKIP_PREFIXES.test(rel)) continue;
    const isManifestOrModel = MANIFEST_OR_MODEL_RE.test(rel);
    if (!isManifestOrModel && (FIXTURE_CODE_SEGMENTS.test(rel) || TEST_FILE_RE.test(rel))) continue;
    for (const [pattern, detail] of AI_FILE_PATTERNS) {
      if (pattern.test(rel)) {
        const key = `${detail}:${rel}`;
        if (!seen.has(key)) {
          seen.add(key);
          signals.push({
            kind: rel === "rsi.json" || rel.endsWith("/rsi.json") ? "manifest" : "file",
            file: rel,
            detail,
          });
        }
        break;
      }
    }
    if (signals.length >= 20) break;
    detectManifestDeps(root, rel, signals);
    if (signals.length >= 20) break;
  }

  return { hasAiWork: signals.length > 0, signals };
}
