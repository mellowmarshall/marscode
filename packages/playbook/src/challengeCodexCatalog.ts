// oxlint-disable effecttsgo/node-builtin-import -- Codex Astra model catalog discovery and version selection for challenge and generate runners.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const CATALOG_TIMEOUT_MS = 30_000;
const ASTRA_SLUG_RE = /^gpt-(\d+(?:\.\d+)*)-astra$/;

function resolveHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || NodeOS.homedir();
}

function compareVersions(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isCodexAstraAlias(model: string): boolean {
  const trimmed = model.trim();
  return !trimmed || trimmed === "auto:astra" || trimmed === "astra";
}

/** Pick the highest versioned `gpt-<ver>-astra` slug from a list of model slugs, or null. */
export function pickLatestAstraFromSlugs(slugs: ReadonlyArray<string>): string | null {
  const matches: Array<{ readonly version: ReadonlyArray<number>; readonly slug: string }> = [];
  for (const slug of slugs) {
    const trimmed = slug.trim();
    const m = ASTRA_SLUG_RE.exec(trimmed);
    if (!m?.[1]) continue;
    matches.push({
      version: m[1].split(".").map((n) => Number.parseInt(n, 10)),
      slug: trimmed,
    });
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => compareVersions(a.version, b.version));
  return matches.at(-1)!.slug;
}

export function pickLatestAstraFromCatalog(catalogJson: string, effort: string): string {
  const parsed = JSON.parse(catalogJson) as { models?: unknown };
  if (!parsed || !Array.isArray(parsed.models)) {
    throw new Error("invalid Codex model catalog");
  }
  const matches: Array<{ readonly version: ReadonlyArray<number>; readonly slug: string }> = [];
  for (const entry of parsed.models) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const model = entry as Record<string, unknown>;
    if (model.visibility !== "list" || model.supported_in_api === false) continue;
    if (typeof model.slug !== "string") continue;
    const m = ASTRA_SLUG_RE.exec(model.slug);
    if (!m?.[1]) continue;
    const levels = model.supported_reasoning_levels;
    if (
      !Array.isArray(levels) ||
      !levels.some(
        (lvl) =>
          lvl &&
          typeof lvl === "object" &&
          !Array.isArray(lvl) &&
          (lvl as Record<string, unknown>).effort === effort,
      )
    ) {
      continue;
    }
    matches.push({
      version: m[1].split(".").map((n) => Number.parseInt(n, 10)),
      slug: model.slug,
    });
  }
  if (matches.length === 0) {
    throw new Error(`the Codex catalog has no Astra model at ${effort} effort`);
  }
  matches.sort((a, b) => compareVersions(a.version, b.version));
  return matches.at(-1)!.slug;
}

export function readCachedCodexAstraModel(effort: string, env: NodeJS.ProcessEnv): string | null {
  const codexHome = env.CODEX_HOME?.trim() || NodePath.join(resolveHome(env), ".codex");
  const cachePath = NodePath.join(codexHome, "models_cache.json");
  if (!NodeFS.existsSync(cachePath)) return null;
  try {
    return pickLatestAstraFromCatalog(NodeFS.readFileSync(cachePath, "utf8"), effort);
  } catch {
    return null;
  }
}
