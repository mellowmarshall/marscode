// oxlint-disable effecttsgo/node-builtin-import -- Static source scanners for Python timeout safety and Anti-Playbook dead knobs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { contractsOf, loadDeclaration } from "./declaration.ts";
import type { RsiFinding } from "./rsiEvaluate.ts";
import { referencedManifestPaths, type RsiManifest } from "./rsiSchema.ts";
import { isRecord } from "./strictJson.ts";

const DEAD_FLOAT_KNOBS = [
  "anchor_l2",
  "ewc_lambda",
  "nullspace_strength",
  "max_layer_delta_ratio",
] as const;

export function readRepoFile(root: string, rel: string): string | null {
  try {
    const realRoot = NodeFS.realpathSync(root);
    const full = NodePath.join(realRoot, rel);
    const st = NodeFS.lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 1024 * 1024) return null;
    const realTarget = NodeFS.realpathSync(full);
    if (!realTarget.startsWith(`${realRoot}${NodePath.sep}`)) return null;
    return NodeFS.readFileSync(realTarget, "utf8");
  } catch {
    return null;
  }
}

export function sizeExceptions(root: string): ReadonlySet<string> {
  const decl = loadDeclaration(root);
  const size = contractsOf(decl.data).size;
  const out = new Set<string>();
  if (isRecord(size) && Array.isArray(size.exceptions)) {
    for (const entry of size.exceptions) {
      if (isRecord(entry) && typeof entry.subject === "string") {
        out.add(entry.subject.trim().replace(/^\.\//, ""));
      }
    }
  }
  return out;
}

const SKIP_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  ".venv",
  "venv",
  "dist",
  "build",
  "__pycache__",
]);

export function listRsiModules(root: string, manifest: RsiManifest): ReadonlyArray<string> {
  const refSet = new Set(referencedManifestPaths(manifest));
  const testSet = new Set(manifest.tests);
  const codeRefs = [...refSet].filter((rel) => !testSet.has(rel));
  const dir = (manifest.rsiDir ?? NodePath.posix.dirname(manifest.entrypoint)).replace(/\/+$/, "");
  if (!dir || dir === ".") return codeRefs.toSorted();
  const realRoot = NodeFS.realpathSync(root);
  const abs = NodePath.join(realRoot, dir);
  let rootStat: NodeFS.Stats;
  try {
    rootStat = NodeFS.lstatSync(abs);
  } catch {
    return codeRefs.toSorted();
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return codeRefs.toSorted();
  const dedicatedRsiDir = /(?:^|\/)rsi$/i.test(dir);
  const modules = new Set<string>(codeRefs);
  const stack: Array<{ readonly absDir: string; readonly relDir: string }> = [
    { absDir: abs, relDir: dir },
  ];
  while (stack.length > 0) {
    const { absDir, relDir } = stack.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const childAbs = NodePath.join(absDir, entry.name);
      const childRel = NodePath.posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_WALK_DIRS.has(entry.name)) {
          stack.push({ absDir: childAbs, relDir: childRel });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name.startsWith("test_") || /\.test\.(?:ts|js|py)$/.test(name)) continue;
      if (!/\.(?:py|ts|js|rs)$/.test(name)) continue;
      if (dedicatedRsiDir || /^rsi[_-]/.test(name)) {
        modules.add(childRel);
      }
    }
  }
  return [...modules].toSorted();
}

export function validateReferencedFiles(
  root: string,
  manifest: RsiManifest,
  findings: RsiFinding[],
): void {
  const realRoot = NodeFS.realpathSync(root);
  for (const rel of referencedManifestPaths(manifest)) {
    const full = NodePath.join(realRoot, rel);
    try {
      const st = NodeFS.lstatSync(full);
      const realTarget = st.isFile() ? NodeFS.realpathSync(full) : "";
      if (
        st.isSymbolicLink() ||
        !st.isFile() ||
        !realTarget.startsWith(`${realRoot}${NodePath.sep}`)
      ) {
        findings.push({
          layer: "Schema",
          severity: "fail",
          file: rel,
          line: null,
          message: "referenced RSI path is not a regular file inside the repository",
          fix: `replace '${rel}' in rsi.json with a real tracked regular file inside the repo`,
        });
      }
    } catch {
      findings.push({
        layer: "Schema",
        severity: "fail",
        file: rel,
        line: null,
        message: "referenced RSI path does not exist",
        fix: `implement '${rel}' or update rsi.json to point at the real module`,
      });
    }
  }
}

export function lineNumberOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function findUnwrappedPythonTimeouts(text: string): ReadonlyArray<number> {
  const lines = text.split(/\r?\n/);
  const flagged: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/subprocess\.run\(/.test(line)) continue;
    let call = line;
    let end = i;
    let depth = (line.match(/\(/g)?.length ?? 0) - (line.match(/\)/g)?.length ?? 0);
    while (depth > 0 && end + 1 < lines.length && end - i < 12) {
      end++;
      call += `\n${lines[end]!}`;
      depth += (lines[end]!.match(/\(/g)?.length ?? 0) - (lines[end]!.match(/\)/g)?.length ?? 0);
    }
    if (!/\btimeout\s*=/.test(call)) continue;
    const callIndent = line.search(/\S/);
    let tryLine = -1;
    let tryIndent = -1;
    for (let j = i - 1; j >= 0; j--) {
      const prev = lines[j]!;
      if (!prev.trim() || prev.trim().startsWith("#")) continue;
      const indent = prev.search(/\S/);
      if (indent < callIndent && /^try\s*:/.test(prev.trim())) {
        tryLine = j;
        tryIndent = indent;
        break;
      }
      if (indent < callIndent && /^(?:def|class|async def)\s+/.test(prev.trim())) break;
    }
    let caught = false;
    if (tryLine >= 0) {
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (!next.trim() || next.trim().startsWith("#")) continue;
        const indent = next.search(/\S/);
        if (indent < tryIndent) break;
        if (
          indent === tryIndent &&
          /^except(?:\s*:|\b[^:]*\b(?:TimeoutExpired|Exception|BaseException)\b)/.test(next.trim())
        ) {
          caught = true;
          break;
        }
        if (indent === tryIndent && !/^(?:except|else|finally)\b/.test(next.trim())) break;
      }
    }
    if (!caught) flagged.push(i + 1);
  }
  return flagged;
}

export function scanAntiPlaybookKnobs(
  root: string,
  modules: ReadonlyArray<string>,
  noCoarseBitmaskGrid: boolean,
  findings: RsiFinding[],
): boolean {
  let clean = true;
  for (const file of modules) {
    const text = readRepoFile(root, file);
    if (!text) continue;
    for (const knob of DEAD_FLOAT_KNOBS) {
      const m = new RegExp(`(?:^|[,{\\s])${knob}["']?\\s*[:=]\\s*0(?:\\.0+)?\\b`, "m").exec(text);
      if (m) {
        clean = false;
        findings.push({
          layer: "Anti-Playbook",
          severity: "fail",
          file,
          line: lineNumberOf(text, m.index),
          message: `dead zero-valued regularizer knob '${knob}' present`,
          fix: `remove unused '${knob}' knob (RSI_PLAYBOOK.md §4)`,
        });
      }
    }
    const teacherOff = /(?:^|[,\s{"'])use_anchor_teacher["']?\s*[:=]\s*False\b/m.exec(text);
    if (teacherOff) {
      clean = false;
      findings.push({
        layer: "Anti-Playbook",
        severity: "fail",
        file,
        line: lineNumberOf(text, teacherOff.index),
        message: "dead knob 'use_anchor_teacher = False' present",
        fix: "remove unused 'use_anchor_teacher' knob (RSI_PLAYBOOK.md §4)",
      });
    }
    if (noCoarseBitmaskGrid && /MID_SWEEP_POINTS\s*(?::[^=]+)?=\s*\(/.test(text)) {
      if (!/continuous|interpolate|refine_threshold|quantile_sweep/i.test(text)) {
        clean = false;
        findings.push({
          layer: "Anti-Playbook",
          severity: "fail",
          file,
          line: null,
          message: "coarse discrete MID_SWEEP_POINTS grid without continuous threshold refinement",
          fix: "add continuous float threshold refinement beyond the discrete bitmask grid",
        });
      }
    }
  }
  return clean;
}
