import { closingQuoteIndex } from "./logQuoteScan.ts";

const REDACTED = "[REDACTED]";

// A Cookie / Set-Cookie header or key, with the (maybe escaped) quote that opens a whole header
// (`-H 'Cookie: …'`) or closes a key (`"cookie": …`, `\"cookie\": …`). The name starts at a word
// boundary or right after curl's `-H`, so `--cookie` (see redactCurlCookieFlags) and `mycookie` stay.
const COOKIE_HEADER_NAME_RE =
  /(\\["']|["']|)(?<=^|[^\w-]|(?:^|\s)-[A-Za-z]*H)((?:[A-Za-z][A-Za-z0-9]*[-_])*(?:set)?cookie(?:2|s)?)(\\["']|["']|)\s*[:=]\s*/gi;
const SET_COOKIE_NAME_RE = /set[-_]?cookie2?$/i;
// An unquoted header that is one shell word: `-H Cookie:a=1`, `--header=Cookie:a=1`.
const HEADER_FLAG_PREFIX_RE = /(?:^|\s)(?:-[A-Za-z]*H\s*|--header(?:=|\s+))$/;
// curl `--cookie <data>` / `--cookie=<data>` / `-b <data>` / combined `-sb <data>`. Like curl
// itself, data without `=` is read as a cookie file name and stays.
const CURL_COOKIE_FLAG_RE = /(^|\s)(--cookie(?:=|\s+)|-[A-Za-z]*b\s*)(?=\S)/g;
const CURL_COMMAND_RE = /(?:^|[\s/])curl(?:\s|$)/;
// A comma that starts another cookie of a folded Set-Cookie line (not the comma of an Expires date).
const SET_COOKIE_SPLIT_RE = /,(?=\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+\s*=)/;
const JSON_SCALAR_END_RE = /[,}\]]/;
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
  // A cookie name has no whitespace: `SECRET trace=1` is a value that runs into other text.
  if (eq === -1 || /\s/.test(body.slice(0, eq))) return `${lead}${REDACTED}${trail}`;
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

/** The quote that opens at `i`: `"`, `'`, an escaped `\"` / `\'`, or "" for none. */
function quoteAt(line: string, i: number): string {
  if (isQuote(line[i])) return line[i]!;
  return line[i] === "\\" && isQuote(line[i + 1]) ? line.slice(i, i + 2) : "";
}

/** Index of the `quote` that closes a value starting at `from`, or the line length. */
function closingQuoteEnd(line: string, quote: string, from: number): number {
  const close =
    quote.length === 1 ? closingQuoteIndex(line, quote, from) : line.indexOf(quote, from);
  return close === -1 ? line.length : close;
}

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
function unquotedValueEnd(
  line: string,
  start: number,
  match: RegExpExecArray,
  isSetCookie: boolean,
): number {
  const [, openQuote = "", , closeQuote = ""] = match;
  if (openQuote && !closeQuote) return closingQuoteEnd(line, openQuote, start);
  // A quoted key: a JSON scalar ends at `,` `}` `]`; a Set-Cookie value may hold an Expires comma.
  if (openQuote && closeQuote) {
    return isSetCookie ? line.length : searchFrom(line, start, JSON_SCALAR_END_RE);
  }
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
    const quote = quoteAt(line, start);
    out += line.slice(last, start);
    if (quote) {
      const end = closingQuoteEnd(line, quote, start + quote.length);
      out += `${quote}${redactCookieString(line.slice(start + quote.length, end), isSetCookie)}`;
      last = end;
    } else if (ch === "[" || ch === "{") {
      const structured = redactStructuredValue(line, start, isSetCookie);
      out += structured.text;
      last = structured.end;
    } else {
      const end = unquotedValueEnd(line, start, match, isSetCookie);
      const value = line.slice(start, end);
      out += value.trim() === "null" ? value : redactCookieString(value, isSetCookie);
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
    if (!match[2]!.startsWith("--") && !CURL_COMMAND_RE.test(line.slice(0, match.index))) continue;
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
 * It works on one line: a value on the line after its header (multi-line object dumps) is not seen.
 */
export function redactCookieValues(line: string): string {
  return redactCurlCookieFlags(redactCookieHeaders(line));
}
