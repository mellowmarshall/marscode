export const BUILTIN_APP_SCHEMES = ["t3code", "t3code-dev", "t3code-preview"] as const;

function normalizeSchemeToken(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/:\/?\/?$/, "")
    .toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Returns the deduplicated lowercase list of supported app URL schemes, combining built-in
 * `t3code*` schemes with any string or string-array `expoConfig.scheme` override.
 */
export function normalizeAppSchemes(
  configured?: string | ReadonlyArray<string> | null,
): ReadonlyArray<string> {
  const schemes: string[] = [...BUILTIN_APP_SCHEMES];
  const seen = new Set<string>(schemes);
  const candidates =
    typeof configured === "string" ? [configured] : Array.isArray(configured) ? configured : [];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const normalized = normalizeSchemeToken(candidate);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      schemes.push(normalized);
    }
  }
  return schemes;
}

export function buildAppLinkingPrefixes(
  schemes: ReadonlyArray<string> = BUILTIN_APP_SCHEMES,
): Array<string> {
  return schemes.map((scheme) => `${scheme}://`);
}

function readUrlSchemePrefix(
  url: string,
): { readonly scheme: string; readonly rest: string } | null {
  const colonIdx = url.indexOf(":");
  if (colonIdx <= 0) return null;
  const scheme = url.slice(0, colonIdx).toLowerCase();
  return { scheme, rest: url.slice(colonIdx + 1) };
}

export function isAppSchemeUrl(
  url: string,
  schemes: ReadonlyArray<string> = BUILTIN_APP_SCHEMES,
): boolean {
  const parsed = readUrlSchemePrefix(url);
  if (!parsed) return false;
  return schemes.includes(parsed.scheme);
}

/**
 * True when `url` is a bare app scheme launch such as `t3code://` or `custom-scheme:///`
 * with no host, path, query, or fragment.
 */
export function isBareAppSchemeUrl(
  url: string,
  schemes: ReadonlyArray<string> = BUILTIN_APP_SCHEMES,
): boolean {
  const parsed = readUrlSchemePrefix(url);
  if (!parsed || !schemes.includes(parsed.scheme)) return false;
  for (let i = 0; i < parsed.rest.length; i += 1) {
    if (parsed.rest[i] !== "/") return false;
  }
  return true;
}
