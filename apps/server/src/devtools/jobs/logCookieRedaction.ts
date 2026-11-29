import { redactCookieRecords } from "./logCookieRecords.ts";
import { redactCurlCookieArgs } from "./logCurlCookieArgs.ts";
import { REDACTED, redactCookieString } from "./logCookieValue.ts";
import { closingQuoteIndex } from "./logQuoteScan.ts";

// A Cookie / Set-Cookie header, key or `["Cookie", "…"]` pair, with the (maybe escaped) quote that opens a whole header
// (`-H 'Cookie: …'`) or closes a key (`"cookie": …`, `\"cookie\": …`). The name starts at a word
// boundary or right after curl's `-H`, so `--cookie` (see redactCurlCookieFlags) and `mycookie` stay.
const COOKIE_HEADER_NAME_RE =
  /((?<!\\)\\*["']|)(?<=^|[^\w-]|(?:^|[\s"'])-[A-Za-z0-9]*H)((?:[A-Za-z][A-Za-z0-9]*[-_])*(?:set)?cookie(?:2|s)?)(\\*["']|)\s*(?:=>|[:=]|(?<=["']\s*),(?=\s*\\*["'])(?!\s*\\*["'][\w-]*\\*["']\s*:))\s*/gi;
const SET_COOKIE_NAME_RE = /set[-_]?cookie2?$/i;
const JSON_SCALAR_END_RE = /[,}\]]/;
// An unquoted header that is one shell word: `-H Cookie:a=1`, `--header=Cookie:a=1`.
const HEADER_FLAG_PREFIX_RE = /(?:^|\s)(["']?)(?:-[A-Za-z0-9]*H\s*|--header(?:=|\s+))$/;
// curl `--cookie <data>` / `--cookie=<data>` / `-b <data>` / combined `-sb <data>`. Like curl
// itself, data without `=` is read as a cookie file name and stays. A flag that opens a quoted
// argv element (`"--cookie=a=1"`) ends with that element.
const CURL_COOKIE_FLAG_RE = /(^|\s|["'])(--cookie(?:=|\s+)|-[A-Za-z0-9]*b\s*)(?=\S)/g;
const CURL_COMMAND_RE = /(?:^|[\s/\\"'(|;&`])curl(?:\.exe)?(?:[\s"']|$)/i;
// A quoted curl cookie flag and its data: an argv list (`"-b", "a=1; b=2"`) or shell words
// quoted apart (`'-b' 'a=1'`, `'--cookie' a=1`, `"-b"a=1`).
const CURL_ARGV_COOKIE_RE = /(["'])(--cookie|-[A-Za-z0-9]*b)\1(?:\s*,\s*|\s*)(?=\S)/g;
/** Index of the first `re` match at or after `from`, or the line length when there is none. */
function searchFrom(line: string, from: number, re: RegExp): number {
  const found = line.slice(from).search(re);
  return found === -1 ? line.length : from + found;
}

const isQuote = (ch: string | undefined): ch is '"' | "'" => ch === '"' || ch === "'";

/** The quote that opens at `i`: `"`, `'`, an escaped `\"` / `\\\"` / …, or "" for none. */
function quoteAt(line: string, i: number): string {
  let end = i;
  while (line[end] === "\\") end += 1;
  return isQuote(line[end]) ? line.slice(i, end + 1) : "";
}

/**
 * Index of the `quote` that closes a value starting at `from`, or the line length. An escaped
 * quote (JSON inside a JSON string) closes only with the same number of backslashes: more is a
 * quote inside the value, and fewer ends an outer string, so the value too.
 */
function closingQuoteEnd(line: string, quote: string, from: number): number {
  const level = quote.length - 1;
  if (level === 0) {
    const close = closingQuoteIndex(line, quote, from);
    return close === -1 ? line.length : close;
  }
  for (let i = from; i < line.length; i += 1) {
    if (line[i] !== quote[level]) continue;
    let backslashes = 0;
    while (i - backslashes - 1 >= from && line[i - backslashes - 1] === "\\") backslashes += 1;
    if (backslashes <= level) return i - backslashes;
  }
  return line.length;
}

/**
 * Where a quoted span that opens just before `from` ends, with any text the shell joins onto its
 * closing quote (`'Cookie: sid='"$SID"` logs as `'Cookie: sid='value`): the joined text runs to
 * the end of the shell word unless whitespace, a shell `;` or `)`, or punctuation that ends a
 * JSON value (`",`, `"]}`) follows the quote.
 */
function quotedSpanEnd(line: string, quote: string, from: number): number {
  const close = closingQuoteEnd(line, quote, from);
  if (quote.length !== 1 || close >= line.length) return close;
  const rest = line.slice(close + 1, close + 3);
  if (rest === "" || /^(?:[\s;)]|[,\]}](?=[\s"',\])}]|$))/.test(rest)) return close;
  return shellWordEnd(line, close + 1);
}

/** Where the shell word that starts at `start` ends: at whitespace outside quotes. */
function shellWordEnd(line: string, start: number): number {
  let i = start;
  while (i < line.length && !/\s/.test(line[i]!)) {
    const escaped = quoteAt(line, i);
    if (escaped.length > 1) {
      // An escaped quote pair (a command logged inside JSON: `-b \"a=1; b=2\"`).
      const close = closingQuoteEnd(line, escaped, i + escaped.length);
      if (close >= line.length) return line.length;
      i = close + escaped.length;
    } else if (line[i] === "\\") i += 2;
    else if (isQuote(line[i])) {
      const close = closingQuoteIndex(line, line[i]!, i + 1);
      if (close === -1) return line.length;
      i = close + 1;
    } else i += 1;
  }
  return Math.min(i, line.length);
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
  if (openQuote && !closeQuote) return quotedSpanEnd(line, openQuote, start);
  // A quoted key: a JSON scalar ends at `,` `}` `]`; a Set-Cookie value may hold an Expires comma.
  if (openQuote && closeQuote) {
    return isSetCookie ? line.length : searchFrom(line, start, JSON_SCALAR_END_RE);
  }
  // The flag sits just before the header name; a short window keeps many headers linear.
  const from = Math.max(0, match.index - 40);
  const flag = HEADER_FLAG_PREFIX_RE.exec(
    `${from === 0 ? "" : "x"}${line.slice(from, match.index)}`,
  );
  // `'-HCookie: …'` is quoted as a whole from before the flag; `-H Cookie:…` is one shell word.
  if (flag) return flag[1] ? quotedSpanEnd(line, flag[1], start) : shellWordEnd(line, start);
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
      const end = quotedSpanEnd(line, quote, start + quote.length);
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

/** Redacts curl cookie data given as one shell word; null for a cookie file name (no `=`). */
function redactCookieWord(word: string): string | null {
  if (!word.includes("=")) return null;
  const q = quoteAt(word, 0);
  const wrapped = q !== "" && word.length > 2 * q.length && word.endsWith(q);
  return wrapped
    ? `${q}${redactCookieString(word.slice(q.length, -q.length), false)}${q}`
    : redactCookieString(word, false);
}

function redactCurlCookieFlags(line: string): string {
  const curlAt = line.search(CURL_COMMAND_RE);
  let out = "";
  let last = 0;
  for (const match of line.matchAll(CURL_COOKIE_FLAG_RE)) {
    if (match.index < last) continue;
    if (!match[2]!.startsWith("--") && !(curlAt !== -1 && curlAt < match.index)) continue;
    const start = match.index + match[0].length;
    // One shell word, quotes anywhere in it: `'a=1; b=2'` or `first="one; sid=two"`.
    const element = match[1]!;
    const end = isQuote(element) ? quotedSpanEnd(line, element, start) : shellWordEnd(line, start);
    const redacted = redactCookieWord(line.slice(start, end));
    if (redacted === null) continue;
    out += `${line.slice(last, start)}${redacted}`;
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
function redactCurlArgvCookies(line: string): string {
  const curlAt = line.search(CURL_COMMAND_RE);
  let out = "";
  let last = 0;
  for (const match of line.matchAll(CURL_ARGV_COOKIE_RE)) {
    if (match.index < last || curlAt === -1 || curlAt >= match.index) continue;
    const start = match.index + match[0].length;
    // A quoted list element ends at its quote; a shell word may join several quoted parts.
    const listQuote = match[0].includes(",") ? line[start]! : "";
    const end = isQuote(listQuote)
      ? closingQuoteEnd(line, listQuote, start + 1) + 1
      : shellWordEnd(line, start);
    const redacted = redactCookieWord(line.slice(start, Math.min(end, line.length)));
    if (redacted === null) continue;
    out += `${line.slice(last, start)}${redacted}`;
    last = Math.min(end, line.length);
  }
  return out + line.slice(last);
}

// A JSON string literal. One that holds an escape, a quote or a space is decoded and redacted on
// its own: its text may hide a header or a command (JSON inside JSON, `{"cmd": "curl …"}`).
const JSON_STRING_RE = /"((?:[^"\\]|\\.)*)"/g;
const MAX_JSON_DEPTH = 3;

/** Decodes JSON string literals that may hide cookies, redacts their text, and encodes it back. */
function redactEscapedJsonStrings(line: string, depth: number): string {
  if (depth >= MAX_JSON_DEPTH || !line.includes('"')) return line;
  return line.replace(JSON_STRING_RE, (literal, inner: string) => {
    if (!/[\s'\\]/.test(inner)) return literal;
    let decoded: string;
    try {
      decoded = JSON.parse(`"${inner}"`) as string;
    } catch {
      return literal;
    }
    const redacted = redactAtDepth(decoded, depth + 1);
    return redacted === decoded ? literal : JSON.stringify(redacted);
  });
}

function redactAtDepth(line: string, depth: number): string {
  const passes = redactCurlArgvCookies(
    redactCurlCookieFlags(redactCurlCookieArgs(redactCookieRecords(redactCookieHeaders(line)))),
  );
  return redactEscapedJsonStrings(passes, depth);
}

export function redactCookieValues(line: string): string {
  try {
    return redactAtDepth(line, 0);
  } catch {
    // A redaction fault must not show the raw line or break the whole log tail.
    return REDACTED;
  }
}
