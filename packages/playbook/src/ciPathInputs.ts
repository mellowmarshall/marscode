type PathMatcher = (path: string) => boolean;

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._@-]+$/;
const SAFE_EXT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const FORBID_REGEX_META_RE = /[\\^$*+?()[\]{}|]/;
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;

function basename(file: string): string {
  const slash = file.lastIndexOf("/");
  return slash < 0 ? file : file.slice(slash + 1);
}

function dirname(file: string): string {
  const slash = file.lastIndexOf("/");
  return slash < 0 ? "" : file.slice(0, slash);
}

function isSafeSegment(segment: string): boolean {
  return segment.length > 0 && segment !== "." && segment !== ".." && SAFE_SEGMENT_RE.test(segment);
}

function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.endsWith("/")) return false;
  return path.split("/").every(isSafeSegment);
}

function matchesExt(file: string, ext: string): boolean {
  const base = basename(file);
  return base.length > ext.length + 1 && base.endsWith(`.${ext}`);
}

export function parsePlainPathInput(spec: string): PathMatcher | null {
  if (spec.length === 0) return null;

  if (spec.startsWith("*.")) {
    const ext = spec.slice(2);
    return SAFE_EXT_RE.test(ext) ? (file) => matchesExt(file, ext) : null;
  }

  if (spec.startsWith("**/*.")) {
    const ext = spec.slice(5);
    return SAFE_EXT_RE.test(ext) ? (file) => matchesExt(file, ext) : null;
  }

  if (spec.startsWith("**/")) {
    const name = spec.slice(3);
    return !name.includes("/") && !name.includes("*") && isSafeSegment(name)
      ? (file) => basename(file) === name
      : null;
  }

  const subtreeExt = spec.indexOf("/**/*.");
  if (subtreeExt > 0) {
    const dir = spec.slice(0, subtreeExt);
    const ext = spec.slice(subtreeExt + 6);
    if (isSafeRelativePath(dir) && SAFE_EXT_RE.test(ext)) {
      const prefix = `${dir}/`;
      return (file) => file.startsWith(prefix) && matchesExt(file, ext);
    }
    return null;
  }

  const dirExt = spec.indexOf("/*.");
  if (dirExt > 0 && !spec.includes("**")) {
    const dir = spec.slice(0, dirExt);
    const ext = spec.slice(dirExt + 3);
    if (isSafeRelativePath(dir) && SAFE_EXT_RE.test(ext)) {
      return (file) => dirname(file) === dir && matchesExt(file, ext);
    }
    return null;
  }

  if (spec.endsWith("/") && !spec.includes("*")) {
    const dir = spec.slice(0, -1);
    return isSafeRelativePath(dir) ? (file) => file.startsWith(spec) : null;
  }

  if (!spec.includes("*") && isSafeRelativePath(spec)) {
    return (file) => file === spec;
  }

  return null;
}

export function compileCheckInputs(inputs: unknown): ReadonlyArray<PathMatcher> | string {
  if (
    !Array.isArray(inputs) ||
    inputs.length === 0 ||
    !inputs.every((p): p is string => typeof p === "string" && p.length > 0)
  ) {
    return "inputs must be a non-empty array of path declarations";
  }
  const matchers: PathMatcher[] = [];
  for (const entry of inputs) {
    const plain = parsePlainPathInput(entry);
    if (plain) {
      matchers.push(plain);
      continue;
    }
    if (PATH_TRAVERSAL_RE.test(entry)) {
      return `inputs entry '${entry}' must not contain '..' path traversal`;
    }
    if (entry.includes("*")) {
      return `inputs entry '${entry}' uses unsupported '*' syntax (regexes and arbitrary globs are not allowed): use dir/, *.ext, dir/*.ext, dir/**/*.ext, or **/basename`;
    }
    return `inputs entry '${entry}' is not a valid plain path declaration (regexes are not allowed): use exact path, dir/, *.ext, dir/*.ext, dir/**/*.ext, or **/basename`;
  }
  return matchers;
}

function isPlainForbidExact(entry: string): boolean {
  return entry.trim().length > 0 && !FORBID_REGEX_META_RE.test(entry);
}

function isPlainForbidPrefix(entry: string): boolean {
  return (
    entry.length > 1 &&
    entry.endsWith("*") &&
    !entry.endsWith(".*") &&
    entry.slice(0, -1).trim().length > 0 &&
    !FORBID_REGEX_META_RE.test(entry.slice(0, -1))
  );
}

export function forbidsCheck(entry: string, name: string): boolean {
  if (isPlainForbidExact(entry)) return entry === name;
  if (isPlainForbidPrefix(entry)) return name.startsWith(entry.slice(0, -1));
  return false;
}

export function forbidEntryProblem(entry: string): string | null {
  if (entry.length === 0) return null;
  if (entry.trim().length === 0) return "must not be blank";
  if (isPlainForbidExact(entry) || isPlainForbidPrefix(entry)) return null;
  return "must be an exact check name or a plain prefix ending in * (regexes are not allowed)";
}

/**
 * Normalize a historical base commit's literal `<prefix>.*` forbid to `<prefix>*` so migrating
 * from legacy regex forbids to plain prefixes passes the ratchet without false loosening.
 */
export function normalizeLegacyForbidForBase(entry: string): string {
  if (!entry.endsWith(".*")) return entry;
  const prefix = entry.slice(0, -2);
  if (prefix.includes(".")) return entry;
  const plainPrefix = `${prefix}*`;
  return isPlainForbidPrefix(plainPrefix) ? plainPrefix : entry;
}
