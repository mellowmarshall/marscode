// oxlint-disable effecttsgo/node-builtin-import -- Reads a repo's published §16.7 exceptions through the real gh.
/**
 * PLAYBOOK §16.7 for posted `gh` text. A scoped exception covers a flagged line only when that
 * exact line is already in the excepted file on the default branch of a public target repo, as
 * github.com serves it to a hardened `gh`. A release archive that bundles such a file passes;
 * text that is not yet public stays refused. Every failure applies no exception.
 */
import * as NodeChildProcess from "node:child_process";

import { parsePolicy, type Finding, type HygieneClass } from "@t3tools/hygiene";

import { printableRuns, type PostedText } from "./ghTextSources.ts";
import type { HostGuardsConfig } from "./hostConfig.ts";
import { hardenedGhEnv, validSlug } from "./upstreamVerify.ts";

const POLICY_FILE = "hygiene.exceptions.json";
const FETCH_TIMEOUT_MS = 5_000;
const MAX_PUBLISHED_BYTES = 1024 * 1024;
const MAX_EXCEPTED_FILES = 4;

export interface PostedFinding {
  readonly finding: Finding;
  readonly entry: PostedText;
}

/** Where published exceptions are read from; `env` is the caller's and is hardened per request. */
export interface PublishedSource {
  readonly slug: string;
  readonly config: HostGuardsConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly testMode: boolean;
}

function ghApi(source: PublishedSource, args: ReadonlyArray<string>): Buffer | null {
  const res = NodeChildProcess.spawnSync(source.config.realGh, ["api", ...args], {
    timeout: FETCH_TIMEOUT_MS,
    maxBuffer: MAX_PUBLISHED_BYTES,
    env: hardenedGhEnv(source.env, source.testMode),
    stdio: ["ignore", "pipe", "ignore"],
  });
  return res.status === 0 && Buffer.isBuffer(res.stdout) ? res.stdout : null;
}

function isPublicRepo(source: PublishedSource, slug: string): boolean {
  const answer = ghApi(source, [`repos/${slug}`, "--jq", ".visibility"]);
  return answer?.toString("utf8").trim().toLowerCase() === "public";
}

function fetchPublished(source: PublishedSource, slug: string, file: string): Buffer | null {
  const path = file.split("/").map(encodeURIComponent).join("/");
  return ghApi(source, [
    "-H",
    "Accept: application/vnd.github.raw+json",
    `repos/${slug}/contents/${path}`,
  ]);
}

/** The file's lines, plus the printable runs a binary asset that bundles it would carry. */
function publishedLines(bytes: Buffer): ReadonlySet<string> {
  const lines = new Set<string>();
  for (const line of bytes.toString("utf8").split(/\r?\n/)) if (line) lines.add(line);
  for (const run of printableRuns(bytes).split("\n")) if (run) lines.add(run);
  return lines;
}

function loadPublishedLines(
  source: PublishedSource,
  classIds: ReadonlySet<HygieneClass>,
): ReadonlyMap<HygieneClass, ReadonlySet<string>> {
  const out = new Map<HygieneClass, Set<string>>();
  const slug = validSlug(source.slug);
  if (!slug || !isPublicRepo(source, slug)) return out;
  const rawPolicy = fetchPublished(source, slug, POLICY_FILE);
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
      const bytes = fetchPublished(source, slug, exception.file);
      lines = bytes ? publishedLines(bytes) : new Set<string>();
      byFile.set(exception.file, lines);
    }
    const merged = out.get(exception.classId) ?? new Set<string>();
    for (const line of lines) merged.add(line);
    out.set(exception.classId, merged);
  }
  return out;
}

/** Drops each finding whose flagged line is already published in a §16.7 excepted file. */
export function dropPublishedExceptions(
  hits: ReadonlyArray<PostedFinding>,
  source: PublishedSource,
): ReadonlyArray<PostedFinding> {
  if (hits.length === 0) return hits;
  const classIds = new Set(hits.map((hit) => hit.finding.classId));
  const published = loadPublishedLines(source, classIds);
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
