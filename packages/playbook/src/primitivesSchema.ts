// oxlint-disable effecttsgo/node-builtin-import -- Schema parsing, search, and formatting for primitives.json (PLAYBOOK §4.3 & §12).
import * as NodePath from "node:path";

import { isRecord, parseStrictJson } from "./strictJson.ts";

export const PRIMITIVES_FILENAME = "primitives.json";
const MAX_PROMPT_CHARS = 8_000;

export interface PrimitiveEntry {
  readonly path: string;
  readonly exports: ReadonlyArray<string>;
  readonly useFor: string;
  readonly replaces: ReadonlyArray<string>;
}

export interface PrimitiveGroup {
  readonly id: string;
  readonly title: string;
  readonly entries: ReadonlyArray<PrimitiveEntry>;
}

export interface PrimitivesIndex {
  readonly schema: 1;
  readonly groups: ReadonlyArray<PrimitiveGroup>;
}

export interface PrimitivesFinding {
  readonly kind: "schema" | "missing_file" | "missing_export" | "name_collision" | "duplicate_body";
  readonly path: string;
  readonly detail: string;
}

export interface PrimitivesCheckResult {
  readonly ok: boolean;
  readonly fileCount: number;
  readonly exportCount: number;
  readonly checkedChangedFiles: number;
  readonly findings: ReadonlyArray<PrimitivesFinding>;
}

const ALLOWED_ROOT_KEYS = new Set(["schema", "groups"]);
const ALLOWED_GROUP_KEYS = new Set(["id", "title", "entries"]);
const ALLOWED_ENTRY_KEYS = new Set(["path", "exports", "useFor", "replaces"]);

function isSafeRelPath(rel: string): boolean {
  if (!rel || NodePath.isAbsolute(rel) || rel.includes("\0") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function readStringArray(
  value: unknown,
  label: string,
  findings: PrimitivesFinding[],
  required: boolean,
): string[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim().length === 0)) {
    findings.push({
      kind: "schema",
      path: PRIMITIVES_FILENAME,
      detail: `${label} must be an array of non-empty strings`,
    });
    return [];
  }
  if (required && value.length === 0) {
    findings.push({
      kind: "schema",
      path: PRIMITIVES_FILENAME,
      detail: `${label} must not be empty`,
    });
  }
  return value.map((v) => v.trim());
}

export function parsePrimitivesIndex(text: string): {
  readonly index: PrimitivesIndex | null;
  readonly findings: ReadonlyArray<PrimitivesFinding>;
} {
  const findings: PrimitivesFinding[] = [];
  let raw: unknown;
  try {
    raw = parseStrictJson(text);
  } catch (cause) {
    return {
      index: null,
      findings: [
        {
          kind: "schema",
          path: PRIMITIVES_FILENAME,
          detail: cause instanceof Error ? cause.message : String(cause),
        },
      ],
    };
  }
  if (!isRecord(raw)) {
    return {
      index: null,
      findings: [{ kind: "schema", path: PRIMITIVES_FILENAME, detail: "root must be an object" }],
    };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      findings.push({
        kind: "schema",
        path: PRIMITIVES_FILENAME,
        detail: `unknown top-level key ${JSON.stringify(key)}`,
      });
    }
  }
  if (raw.schema !== 1) {
    findings.push({
      kind: "schema",
      path: PRIMITIVES_FILENAME,
      detail: "schema must be 1",
    });
  }
  if (!Array.isArray(raw.groups) || raw.groups.length === 0) {
    findings.push({
      kind: "schema",
      path: PRIMITIVES_FILENAME,
      detail: "groups must be a non-empty array",
    });
    return { index: null, findings };
  }

  const seenGroups = new Set<string>();
  const seenPaths = new Set<string>();
  const groups: PrimitiveGroup[] = [];

  for (let gi = 0; gi < raw.groups.length; gi += 1) {
    const g = raw.groups[gi];
    const gLabel = `groups[${gi}]`;
    if (!isRecord(g)) {
      findings.push({
        kind: "schema",
        path: PRIMITIVES_FILENAME,
        detail: `${gLabel} must be an object`,
      });
      continue;
    }
    for (const key of Object.keys(g)) {
      if (!ALLOWED_GROUP_KEYS.has(key)) {
        findings.push({
          kind: "schema",
          path: PRIMITIVES_FILENAME,
          detail: `${gLabel} has unknown key ${JSON.stringify(key)}`,
        });
      }
    }
    const id = typeof g.id === "string" ? g.id.trim() : "";
    const title = typeof g.title === "string" ? g.title.trim() : "";
    if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      findings.push({
        kind: "schema",
        path: PRIMITIVES_FILENAME,
        detail: `${gLabel}.id must be a kebab-case slug`,
      });
    } else if (seenGroups.has(id)) {
      findings.push({
        kind: "schema",
        path: PRIMITIVES_FILENAME,
        detail: `duplicate group id ${JSON.stringify(id)}`,
      });
    } else {
      seenGroups.add(id);
    }
    if (!title) {
      findings.push({
        kind: "schema",
        path: PRIMITIVES_FILENAME,
        detail: `${gLabel}.title must be a non-empty string`,
      });
    }
    if (!Array.isArray(g.entries) || g.entries.length === 0) {
      findings.push({
        kind: "schema",
        path: PRIMITIVES_FILENAME,
        detail: `${gLabel}.entries must be a non-empty array`,
      });
      continue;
    }

    const entries: PrimitiveEntry[] = [];
    for (let ei = 0; ei < g.entries.length; ei += 1) {
      const e = g.entries[ei];
      const eLabel = `${gLabel}.entries[${ei}]`;
      if (!isRecord(e)) {
        findings.push({
          kind: "schema",
          path: PRIMITIVES_FILENAME,
          detail: `${eLabel} must be an object`,
        });
        continue;
      }
      for (const key of Object.keys(e)) {
        if (!ALLOWED_ENTRY_KEYS.has(key)) {
          findings.push({
            kind: "schema",
            path: PRIMITIVES_FILENAME,
            detail: `${eLabel} has unknown key ${JSON.stringify(key)}`,
          });
        }
      }
      const relPath = typeof e.path === "string" ? e.path.trim() : "";
      if (!isSafeRelPath(relPath)) {
        findings.push({
          kind: "schema",
          path: PRIMITIVES_FILENAME,
          detail: `${eLabel}.path must be a clean relative path`,
        });
      } else if (seenPaths.has(relPath)) {
        findings.push({
          kind: "schema",
          path: PRIMITIVES_FILENAME,
          detail: `duplicate primitive path ${JSON.stringify(relPath)}`,
        });
      } else {
        seenPaths.add(relPath);
      }
      const exportsList = readStringArray(e.exports, `${eLabel}.exports`, findings, true);
      const useFor = typeof e.useFor === "string" ? e.useFor.trim() : "";
      if (!useFor) {
        findings.push({
          kind: "schema",
          path: PRIMITIVES_FILENAME,
          detail: `${eLabel}.useFor must be a non-empty string`,
        });
      }
      const replaces = readStringArray(e.replaces, `${eLabel}.replaces`, findings, false);
      entries.push({ path: relPath, exports: exportsList, useFor, replaces });
    }
    groups.push({ id, title, entries });
  }

  return {
    index: findings.length === 0 ? { schema: 1, groups } : null,
    findings,
  };
}

export function searchPrimitivesIndex(
  index: PrimitivesIndex,
  query?: string,
): ReadonlyArray<PrimitiveGroup> {
  const needle = query?.trim().toLowerCase() ?? "";
  if (!needle) return index.groups;
  const out: PrimitiveGroup[] = [];
  for (const group of index.groups) {
    const groupMatch =
      group.id.toLowerCase().includes(needle) || group.title.toLowerCase().includes(needle);
    const entries = groupMatch
      ? group.entries
      : group.entries.filter((e) =>
          [e.path, e.useFor, ...e.exports, ...e.replaces].some((field) =>
            field.toLowerCase().includes(needle),
          ),
        );
    if (entries.length > 0) out.push({ ...group, entries });
  }
  return out;
}

export function formatPrimitivesIndex(
  groups: ReadonlyArray<PrimitiveGroup>,
  options: { readonly compact?: boolean } = {},
): string {
  const lines: string[] = [];
  for (const group of groups) {
    lines.push(options.compact ? `[${group.title}]` : `## ${group.title} (${group.id})`);
    for (const entry of group.entries) {
      const exportsText = entry.exports.join(", ");
      const replacesText =
        entry.replaces.length > 0 ? ` (replaces: ${entry.replaces.join(", ")})` : "";
      lines.push(`- ${entry.path} [${exportsText}] - ${entry.useFor}${replacesText}`);
    }
  }
  const text = lines.join("\n");
  return text.length > MAX_PROMPT_CHARS
    ? `${text.slice(0, MAX_PROMPT_CHARS)}\n... (primitives index truncated)`
    : text;
}
