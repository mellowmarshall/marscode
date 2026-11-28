import { closingQuoteIndex } from "./logQuoteScan.ts";

const REDACTED = "[REDACTED]";

// A Cookie / Set-Cookie header or key (`Cookie:`, `"set-cookie":`, `x-session-cookie=`, `cookies=`),
// with the quote that may open a whole header (`-H 'Cookie: …'`) or close a key (`"cookie": …`).
// The lookbehind keeps curl's `--cookie` flag out; redactCurlCookieFlags handles it.
const COOKIE_HEADER_NAME_RE =
  /(["']?)(?<![\w-])((?:[A-Za-z][A-Za-z0-9]*[-_])*(?:set)?cookie(?:2|s)?)(["']?)\s*[:=]\s*/gi;
const SET_COOKIE_NAME_RE = /set[-_]?cookie2?$/i;
// An unquoted header that is one shell word: `-H Cookie:a=1`, `--header=Cookie:a=1`.
const HEADER_FLAG_PREFIX_RE = /(?:^|\s)(?:-H\s*|--header(?:=|\s+))$/;
// curl `--cookie <data>` / `--cookie=<data>` / `-b <data>`; data without `=` names a cookie file.
const CURL_COOKIE_FLAG_RE = /(^|\s)(--cookie(?:=|\s+)|-b\s*)(?=\S)/g;
const CURL_COMMAND_RE = /(?:^|[\s/])curl(?:\s|$)/;
// A comma that starts another cookie of a folded Set-Cookie line (not the comma of an Expires date).
const SET_COOKIE_SPLIT_RE = /,(?=\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+\s*=)/;
const JSON_SCALAR_END_RE = /[\s,}\]]/;
const SET_COOKIE_ATTRIBUTES = new Set([
  "path",
  "domain",
  "expires",
  "max-age",
  "secure",
  "httponly",
  "samesite",
  "partitioned",
  "priority",
  "version",
  "comment",
]);

/** `name=value` becomes `name=[REDACTED]`; a nameless value becomes `[REDACTED]`. */
function redactCookiePair(segment: string): string {
  if (segment.trim() === "") return segment;
  const lead = /^\s*/.exec(segment)![0];
  const trail = /\s*$/.exec(segment.slice(lead.length))![0];
  const body = segment.slice(lead.length, segment.length - trail.length);
  const eq = body.indexOf("=");
  if (eq === -1) return `${lead}${REDACTED}${trail}`;
  if (body.slice(eq + 1).trim() === "") return segment;
  return `${lead}${body.slice(0, eq + 1)}${REDACTED}${trail}`;
}

function redactSetCookieAttribute(segment: string): string {
  const name = segment.split("=", 1)[0]!.trim().toLowerCase();
  return SET_COOKIE_ATTRIBUTES.has(name) ? segment : redactCookiePair(segment);
}

/** Redacts every cookie value of a header value, keeping names and Set-Cookie attributes. */
function redactCookieString(value: string, isSetCookie: boolean): string {
  if (!isSetCookie) return value.split(";").map(redactCookiePair).join(";");
  return value
    .split(SET_COOKIE_SPLIT_RE)
    .map((cookie) =>
      cookie
        .split(";")
        .map((segment, index) =>
          index === 0 ? redactCookiePair(segment) : redactSetCookieAttribute(segment),
        )
        .join(";"),
    )
    .join(",");
}

/** Index of the first `re` match at or after `from`, or the line length when there is none. */
function searchFrom(line: string, from: number, re: RegExp): number {
  const found = line.slice(from).search(re);
  return found === -1 ? line.length : from + found;
}

const isQuote = (ch: string | undefined): ch is '"' | "'" => ch === '"' || ch === "'";

/**
 * Redacts a JSON-like array or object value that opens at `start`: array strings are cookie
 * strings (`["a=1; Path=/", "b=2"]`), object values are cookie values (`{"sid": "abc"}`), and keys
 * stay. Returns the redacted text and the index just past the closing bracket.
 */
function redactStructuredValue(
  line: string,
  start: number,
  isSetCookie: boolean,
): { readonly text: string; readonly end: number } {
  const stack: string[] = [];
  let out = "";
  let i = start;
  const isKeyAt = (from: number) => /^\s*:/.test(line.slice(from));
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "[" || ch === "{") {
      stack.push(ch);
      out += ch;
      i += 1;
    } else if (ch === "]" || ch === "}") {
      stack.pop();
      out += ch;
      i += 1;
      if (stack.length === 0) break;
    } else if (isQuote(ch)) {
      const close = closingQuoteIndex(line, ch, i + 1);
      const end = close === -1 ? line.length : close;
      const inner = line.slice(i + 1, end);
      const after = close === -1 ? line.length : close + 1;
      const kept = isKeyAt(after)
        ? inner
        : stack.at(-1) === "["
          ? redactCookieString(inner, isSetCookie)
          : inner === ""
            ? inner
            : REDACTED;
      out += `${ch}${kept}${close === -1 ? "" : ch}`;
      i = after;
    } else if (/[\s,:]/.test(ch)) {
      out += ch;
      i += 1;
    } else {
      const run = /^[^\s,:[\]{}"']+/.exec(line.slice(i))![0];
      out += isKeyAt(i + run.length) || run === "null" ? run : REDACTED;
      i += run.length;
    }
  }
  return { text: out, end: i };
}

/** Where the unquoted value of a header that starts at `start` ends. */
function unquotedValueEnd(line: string, start: number, match: RegExpExecArray): number {
  const [, openQuote = "", , closeQuote = ""] = match;
  if (openQuote && !closeQuote) {
    const close = closingQuoteIndex(line, openQuote, start);
    return close === -1 ? line.length : close;
  }
  if (openQuote && closeQuote) return searchFrom(line, start, JSON_SCALAR_END_RE);
  if (HEADER_FLAG_PREFIX_RE.test(line.slice(0, match.index))) return searchFrom(line, start, /\s/);
  return line.length;
}

function redactCookieHeaders(line: string): string {
  let out = "";
  let last = 0;
  for (const match of line.matchAll(COOKIE_HEADER_NAME_RE)) {
    if (match.index < last) continue;
    const start = match.index + match[0].length;
    const isSetCookie = SET_COOKIE_NAME_RE.test(match[2] ?? "");
    const ch = line[start];
    out += line.slice(last, start);
    if (isQuote(ch)) {
      const close = closingQuoteIndex(line, ch, start + 1);
      const end = close === -1 ? line.length : close;
      out += `${ch}${redactCookieString(line.slice(start + 1, end), isSetCookie)}`;
      out += close === -1 ? "" : ch;
      last = close === -1 ? line.length : close + 1;
    } else if (ch === "[" || ch === "{") {
      const structured = redactStructuredValue(line, start, isSetCookie);
      out += structured.text;
      last = structured.end;
    } else {
      const end = unquotedValueEnd(line, start, match);
      const value = line.slice(start, end);
      out += value === "null" ? value : redactCookieString(value, isSetCookie);
      last = end;
    }
  }
  return out + line.slice(last);
}

function redactCurlCookieFlags(line: string): string {
  let out = "";
  let last = 0;
  for (const match of line.matchAll(CURL_COOKIE_FLAG_RE)) {
    if (match.index < last) continue;
    if (match[2]!.startsWith("-b") && !CURL_COMMAND_RE.test(line.slice(0, match.index))) continue;
    const start = match.index + match[0].length;
    const ch = line[start];
    const valueStart = isQuote(ch) ? start + 1 : start;
    const close = isQuote(ch) ? closingQuoteIndex(line, ch, valueStart) : -1;
    const end = isQuote(ch) ? (close === -1 ? line.length : close) : searchFrom(line, start, /\s/);
    const value = line.slice(valueStart, end);
    if (!value.includes("=")) continue;
    out += `${line.slice(last, valueStart)}${redactCookieString(value, false)}`;
    last = end;
  }
  return out + line.slice(last);
}

/**
 * Replaces every cookie value in Cookie / Set-Cookie headers (bare header lines, quoted curl
 * `-H` / `--header`, JSON keys with string, array or object values) and in curl `-b` / `--cookie`
 * data. Cookie names and non-secret Set-Cookie attributes (Path, Domain, Expires, …) stay.
 */
export function redactCookieValues(line: string): string {
  return redactCurlCookieFlags(redactCookieHeaders(line));
}
