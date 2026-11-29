import { REDACTED, redactCookieString } from "./logCookieValue.ts";
import { closingQuoteIndex } from "./logQuoteScan.ts";

/**
 * Cookie formats that name a cookie without a `Cookie:` header in front of the value: header
 * records, client library reprs, curl's verbose cookie engine lines, and Netscape cookie jars.
 */

// Header records (HAR, Postman, .NET: `{name: "Cookie", value: "…"}`) and cookie objects
// (Playwright, Puppeteer: `{name: "sid", value: "…", domain: …}`), as JSON or as Node / Python
// inspect output: keys quoted or not, fields in any order, nested objects, array values.
const KEY = (names: string) => `(?:(["'])(?:${names})\\1|(?<![\\w$])(?:${names}))\\s*[:=]\\s*`;
const RECORD_VALUE_RE = new RegExp(KEY("value|val"), "gi");
const RECORD_NAME_RE = new RegExp(`${KEY("name|key|header")}(["'])((?:set-)?cookie2?)\\2`, "i");
const COOKIE_NAME_KEY_RE = new RegExp(KEY("name"), "i");
const COOKIE_ATTRIBUTE_KEY_RE = new RegExp(
  KEY("domain|path|httpOnly|expires|expiry|sameSite|secure|partitionKey"),
  "i",
);
// curl -v cookie engine: `* Added cookie sid="…" for domain …`, `* Replaced cookie …`.
const CURL_VERBOSE_RE = /\b((?:Added|Replaced) cookie [^\s="]+=)("?)([^"\s]*)\2/g;
// Python requests / http.cookies reprs: `<Cookie sid=… for example.test/>`, `<SimpleCookie: a=…>`.
const COOKIE_REPR_RE = /<(?:Cookie (?=[^\s=<>]+=)|(?:Simple|Base)Cookie: )([^<>]*)>/g;
// A Netscape cookie jar line: domain, flag, path, secure, expiry, name, value (tab separated).
const NETSCAPE_JAR_RE =
  /^((?:#HttpOnly_)?\S+\t(?:TRUE|FALSE)\t\S*\t(?:TRUE|FALSE)\t\d+\t[^\t]*\t).+$/;

const isQuote = (ch: string | undefined): ch is '"' | "'" => ch === '"' || ch === "'";

/** End index (exclusive) of the quoted string that opens at `at`, or the line length. */
function stringEnd(line: string, at: number): number {
  const close = closingQuoteIndex(line, line[at]!, at + 1);
  return close === -1 ? line.length : close + 1;
}

/**
 * The innermost `{…}` or `(…)` (Python `Cookie(name=…, value=…)`) that encloses each record value key, found in one string-aware pass so a
 * brace inside a string does not count. Maps each key index to its object's [start, end).
 */
function enclosingObjects(
  line: string,
  keys: ReadonlyArray<number>,
): Map<number, [number, number]> {
  const ends = new Map<number, number>();
  const opens: number[] = [];
  for (let i = 0; i < line.length; i += 1) {
    if (isQuote(line[i])) i = stringEnd(line, i) - 1;
    else if (line[i] === "{" || line[i] === "(") opens.push(i);
    else if ((line[i] === "}" || line[i] === ")") && opens.length > 0)
      ends.set(opens.pop()!, i + 1);
  }
  for (const open of opens) ends.set(open, line.length);
  const result = new Map<number, [number, number]>();
  const stack: number[] = [];
  let k = 0;
  for (let i = 0; i < line.length && k < keys.length; i += 1) {
    while (k < keys.length && keys[k] === i) {
      const top = stack.at(-1);
      if (top !== undefined) result.set(i, [top, ends.get(top)!]);
      k += 1;
    }
    if (isQuote(line[i])) {
      const end = stringEnd(line, i);
      while (k < keys.length && keys[k]! < end) k += 1;
      i = end - 1;
    } else if (line[i] === "{" || line[i] === "(") stack.push(i);
    else if (line[i] === "}" || line[i] === ")") stack.pop();
  }
  return result;
}

/** The text of an object without its nested objects, so a child's fields do not count. */
function ownFields(object: string): string {
  let own = object.slice(1);
  for (let pass = 0; pass < 8 && /\{[^{}()]*\}|\([^{}()]*\)/.test(own); pass += 1) {
    own = own.replace(/\{[^{}()]*\}|\([^{}()]*\)/g, "{}");
  }
  return own;
}

/** Redacts every string of a value that opens at `start`: a string, or an array of strings. */
function redactRecordValue(
  line: string,
  start: number,
  redact: (value: string) => string,
): { readonly text: string; readonly end: number } | null {
  if (isQuote(line[start])) {
    const end = stringEnd(line, start);
    const inner = line.slice(start + 1, end - 1);
    return { text: `${line[start]}${redact(inner)}${line[end - 1]}`, end };
  }
  if (line[start] !== "[") return null;
  let out = "[";
  let i = start + 1;
  while (i < line.length && line[i] !== "]") {
    if (isQuote(line[i])) {
      const end = stringEnd(line, i);
      out += `${line[i]}${redact(line.slice(i + 1, end - 1))}${line[end - 1]}`;
      i = end;
    } else {
      out += line[i];
      i += 1;
    }
  }
  return { text: out, end: i };
}

// Cookie records are small: only this much of an object is read, so a huge or unclosed object
// stays linear.
const MAX_RECORD_CHARS = 2048;

type RecordKind = "header" | "set-header" | "cookie" | null;

/** Whether an object is a Cookie / Set-Cookie header record, a cookie object, or neither. */
function recordKind(line: string, bounds: [number, number]): RecordKind {
  const own = ownFields(line.slice(bounds[0], Math.min(bounds[1], bounds[0] + MAX_RECORD_CHARS)));
  const name = RECORD_NAME_RE.exec(own);
  if (name) return /^set/i.test(name[name.length - 1]!) ? "set-header" : "header";
  return COOKIE_NAME_KEY_RE.test(own) && COOKIE_ATTRIBUTE_KEY_RE.test(own) ? "cookie" : null;
}

/**
 * Redacts the value of each header record whose name is Cookie or Set-Cookie (keeping cookie
 * names), and of each cookie object (the whole value).
 */
function redactHeaderRecords(line: string): string {
  const matches = [...line.matchAll(RECORD_VALUE_RE)];
  if (matches.length === 0) return line;
  const objects = enclosingObjects(
    line,
    matches.map((match) => match.index),
  );
  const kinds = new Map<number, RecordKind>();
  let out = "";
  let last = 0;
  for (const match of matches) {
    const bounds = objects.get(match.index);
    if (!bounds || match.index < last) continue;
    if (!kinds.has(bounds[0])) kinds.set(bounds[0], recordKind(line, bounds));
    const kind = kinds.get(bounds[0]);
    if (!kind) continue;
    const redact = (value: string) =>
      kind !== "cookie"
        ? redactCookieString(value, kind === "set-header")
        : value === ""
          ? value
          : REDACTED;
    const start = match.index + match[0].length;
    const value = redactRecordValue(line, start, redact);
    if (!value) continue;
    out += `${line.slice(last, start)}${value.text}`;
    last = value.end;
  }
  return out + line.slice(last);
}

/** Redacts cookie values in header records, client reprs, curl -v lines and cookie jar lines. */
export function redactCookieRecords(line: string): string {
  const jar = NETSCAPE_JAR_RE.exec(line);
  if (jar) return `${jar[1]}${REDACTED}`;
  return redactHeaderRecords(line)
    .replace(
      CURL_VERBOSE_RE,
      (_m, head: string, quote: string) => `${head}${quote}${REDACTED}${quote}`,
    )
    .replace(COOKIE_REPR_RE, (whole: string, body: string) => {
      const open = whole.slice(0, whole.length - body.length - 1);
      // `<Cookie sid=… for example.test/>` keeps its domain; a SimpleCookie body is cookie pairs.
      const forAt = body.search(/ for \S*\/?$/);
      const pairs = forAt === -1 ? body : body.slice(0, forAt);
      const tail = forAt === -1 ? "" : body.slice(forAt);
      return `${open}${redactCookieString(pairs.replace(/\s+(?=\w+=)/g, "; "), false)}${tail}>`;
    });
}
