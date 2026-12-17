// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Verifies upstream merge parents against github.com via realGh.
import * as NodeChildProcess from "node:child_process";

import type { UpstreamRepository } from "@t3tools/hygiene";

import { resolveRepoVisibility } from "./ghVisibility.ts";
import { canonicalHomeDir, type HostGuardsConfig } from "./hostConfig.ts";

const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const PROBE_TIMEOUT_MS = 30_000;
const MAX_UPSTREAM_REPOS = 8;
const MAX_UPSTREAM_PROBES = 4;

const STRIPPED_PROBE_ENV_VARS: ReadonlyArray<string> = [
  "GITHUB_API_URL",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

export function validSlug(raw: string): string | null {
  const slug = raw.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) return null;
  const parts = slug.split("/");
  if (
    parts.length !== 2 ||
    parts[0] === "." ||
    parts[0] === ".." ||
    parts[1] === "." ||
    parts[1] === ".."
  ) {
    return null;
  }
  return slug;
}

export function hardenedGhEnv(env: NodeJS.ProcessEnv, testMode: boolean): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of STRIPPED_PROBE_ENV_VARS) {
    delete out[key];
  }
  if (!testMode) {
    delete out.GH_CONFIG_DIR;
    delete out.XDG_CONFIG_HOME;
    out.HOME = canonicalHomeDir();
  }
  out.GH_HOST = "github.com";
  out.GH_PROMPT_DISABLED = "1";
  return out;
}

/**
 * Verifies via GitHub's compare API that `sha` is a direct ancestor of `slug`'s default branch
 * (`HEAD`), immune to cross-fork object sharing because `behind_by === 0` and
 * `merge_base_commit.sha === sha` hold only on the default branch lineage. Fails closed.
 */
function probeUpstreamAncestor(
  slug: string,
  sha: string,
  config: HostGuardsConfig,
  probeEnv: NodeJS.ProcessEnv,
): boolean {
  const endpoint = `repos/${slug}/compare/${sha}...HEAD?per_page=1`;
  const res = NodeChildProcess.spawnSync(
    config.realGh,
    [
      "api",
      "-H",
      "Accept: application/vnd.github+json",
      endpoint,
      "--jq",
      '[.status, (.behind_by // -1), (.merge_base_commit.sha // "")] | @tsv',
    ],
    {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: probeEnv,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (res.error || res.status !== 0) return false;
  const lines = (res.stdout ?? "").trim().split(/\r?\n/).filter(Boolean);
  if (lines.length !== 1) return false;
  const parts = lines[0]!.split("\t");
  if (parts.length !== 3) return false;
  const [status, behindBy, mergeBase] = parts;
  return (
    (status === "ahead" || status === "identical") &&
    behindBy === "0" &&
    mergeBase?.toLowerCase() === sha.toLowerCase()
  );
}

function markAncestors(
  startSha: string,
  newCommits: ReadonlySet<string>,
  commitParents: ReadonlyMap<string, ReadonlyArray<string>>,
  verified: Set<string>,
): void {
  const queue: string[] = [startSha];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i]!;
    const norm = cur.toLowerCase();
    if (verified.has(norm) || !newCommits.has(cur)) continue;
    verified.add(norm);
    for (const parent of commitParents.get(cur) ?? []) {
      if (newCommits.has(parent) && !verified.has(parent.toLowerCase())) {
        queue.push(parent);
      }
    }
  }
}

export function resolveVerifiedUpstreamCommits(input: {
  readonly upstreamRepositories: ReadonlyArray<UpstreamRepository>;
  readonly newCommits: ReadonlySet<string>;
  readonly commitParents: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly mergeCommits: ReadonlyArray<string>;
  readonly config: HostGuardsConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly testMode?: boolean | undefined;
  readonly now?: number | undefined;
}): ReadonlySet<string> {
  const verified = new Set<string>();
  if (input.upstreamRepositories.length === 0 || input.mergeCommits.length === 0) {
    return verified;
  }

  const slugs = Array.from(
    new Set(
      input.upstreamRepositories
        .map((entry) => validSlug(entry.repository))
        .filter((s): s is string => s !== null),
    ),
  ).slice(0, MAX_UPSTREAM_REPOS);
  if (slugs.length === 0) return verified;

  const now = input.now ?? Date.now();
  const probeEnv = hardenedGhEnv(input.env, input.testMode === true);
  const publicSlugs = slugs.filter(
    (slug) => resolveRepoVisibility(slug, input.config, probeEnv, now) === "public",
  );
  if (publicSlugs.length === 0) return verified;

  const probed = new Set<string>();
  let probesUsed = 0;

  for (const mergeSha of input.mergeCommits) {
    const parents = input.commitParents.get(mergeSha) ?? [];
    for (const parentSha of parents.slice(1)) {
      if (!input.newCommits.has(parentSha)) continue;
      const normParent = parentSha.toLowerCase();
      if (verified.has(normParent) || !FULL_SHA_RE.test(normParent)) continue;

      let matched = false;
      for (const slug of publicSlugs) {
        const key = `${slug}:${normParent}`;
        if (probed.has(key) || probesUsed >= MAX_UPSTREAM_PROBES) continue;
        probed.add(key);
        probesUsed += 1;
        if (probeUpstreamAncestor(slug, normParent, input.config, probeEnv)) {
          matched = true;
          break;
        }
      }

      if (matched) {
        markAncestors(parentSha, input.newCommits, input.commitParents, verified);
      }
    }
  }

  return verified;
}
