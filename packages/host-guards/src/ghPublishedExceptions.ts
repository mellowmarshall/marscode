// oxlint-disable effecttsgo/node-builtin-import -- Reads a repo's published §16.7 exceptions through the real gh.
/**
 * PLAYBOOK §16.7 for posted `gh` text. A scoped exception covers a flagged line only when that
 * exact line is already in the excepted file on the target repo's default branch, as GitHub
 * serves it. A release archive that bundles such a file passes; text that is not yet public
 * stays refused. Every failure applies no exception.
 */
import * as NodeChildProcess from "node:child_process";

import { parsePolicy, type Finding, type HygieneClass } from "@t3tools/hygiene";

import { printableRuns, type PostedText } from "./ghTextSources.ts";
import type { HostGuardsConfig } from "./hostConfig.ts";

const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const POLICY_FILE = "hygiene.exceptions.json";
const FETCH_TIMEOUT_MS = 5_000;
const MAX_PUBLISHED_BYTES = 1024 * 1024;
const MAX_EXCEPTED_FILES = 4;

export interface PostedFinding {
  readonly finding: Finding;
  readonly entry: PostedText;
}

function fetchPublished(
  slug: string,
  file: string,
  config: HostGuardsConfig,
  env: NodeJS.ProcessEnv,
): Buffer | null {
  const path = file.split("/").map(encodeURIComponent).join("/");
  const res = NodeChildProcess.spawnSync(
    config.realGh,
    ["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${slug}/contents/${path}`],
    {
      timeout: FETCH_TIMEOUT_MS,
      maxBuffer: MAX_PUBLISHED_BYTES,
      env: { ...env, GH_PROMPT_DISABLED: "1" },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  return res.status === 0 && Buffer.isBuffer(res.stdout) ? res.stdout : null;
}

/** The file's lines, plus the printable runs a binary asset that bundles it would carry. */
function publishedLines(bytes: Buffer): ReadonlySet<string> {
  const lines = new Set<string>();
  for (const line of bytes.toString("utf8").split(/\r?\n/)) if (line) lines.add(line);
  for (const run of printableRuns(bytes).split("\n")) if (run) lines.add(run);
  return lines;
}

function loadPublishedLines(
  slug: string,
  classIds: ReadonlySet<HygieneClass>,
  config: HostGuardsConfig,
  env: NodeJS.ProcessEnv,
): ReadonlyMap<HygieneClass, ReadonlySet<string>> {
  const out = new Map<HygieneClass, Set<string>>();
  if (!SLUG_RE.test(slug)) return out;
  const rawPolicy = fetchPublished(slug, POLICY_FILE, config, env);
  if (!rawPolicy) return out;
  let exceptions: ReturnType<typeof parsePolicy>["exceptions"];
  try {
    exceptions = parsePolicy(rawPolicy.toString("utf8")).exceptions;
  } catch {
    return out;
  }
  const byFile = new Map<string, ReadonlySet<string>>();
  for (const exception of exceptions) {
    if (!classIds.has(exception.classId)) continue;
    let lines = byFile.get(exception.file);
    if (!lines) {
      if (byFile.size >= MAX_EXCEPTED_FILES) continue;
      const bytes = fetchPublished(slug, exception.file, config, env);
      lines = bytes ? publishedLines(bytes) : new Set<string>();
      byFile.set(exception.file, lines);
    }
    const merged = out.get(exception.classId) ?? new Set<string>();
    for (const line of lines) merged.add(line);
    out.set(exception.classId, merged);
  }
  return out;
}

/** Drops each finding whose flagged line is already published in a §16.7 excepted file of `slug`. */
export function dropPublishedExceptions(
  hits: ReadonlyArray<PostedFinding>,
  slug: string,
  config: HostGuardsConfig,
  env: NodeJS.ProcessEnv,
): ReadonlyArray<PostedFinding> {
  if (hits.length === 0) return hits;
  const classIds = new Set(hits.map((hit) => hit.finding.classId));
  const published = loadPublishedLines(slug, classIds, config, env);
  if (published.size === 0) return hits;
  const linesOf = new Map<PostedText, ReadonlyArray<string>>();
  return hits.filter(({ finding, entry }) => {
    const allowed = published.get(finding.classId);
    if (!allowed) return true;
    let lines = linesOf.get(entry);
    if (!lines) {
      lines = entry.text.split(/\r?\n/);
      linesOf.set(entry, lines);
    }
    const line = lines[finding.line - 1];
    return line === undefined || !allowed.has(line);
  });
}
