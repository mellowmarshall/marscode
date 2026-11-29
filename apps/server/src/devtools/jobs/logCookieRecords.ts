import { REDACTED, redactCookieString, redactStructuredValue } from "./logCookieValue.ts";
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
const RECORD_NAME_RE = new RegExp(`${KEY("name|key|header")}(["'])((?:set-)?cookie2?)\\2`, "gi");
const COOKIE_NAME_KEY_RE = new RegExp(KEY("name"), "gi");
const COOKIE_ATTRIBUTE_KEY_RE = new RegExp(
  KEY("domain|path|url|httpOnly|expires|expiry|sameSite|secure|partitionKey"),
  "gi",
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
  // A string never spans a line break (the block pass joins log lines with "\n").
  const newline = line.indexOf("\n", at + 1);
  if (newline !== -1 && (close === -1 || newline < close)) return newline;
  return close === -1 ? line.length : close + 1;
}

/**
 * Maps each position to the start of the innermost `{…}` or `(…)` around it (Python
 * `Cookie(name=…, value=…)` too) in one string-aware pass: a brace inside a string does not
 * count, and a position inside a string is dropped. `positions` is sorted.
 */
function innermostObjects(line: string, positions: ReadonlyArray<number>): Map<number, number> {
  const result = new Map<number, number>();
  const stack: number[] = [];
  let k = 0;
  for (let i = 0; i < line.length && k < positions.length; i += 1) {
    while (k < positions.length && positions[k] === i) {
      const top = stack.at(-1);
      if (top !== undefined) result.set(i, top);
      k += 1;
    }
    if (isQuote(line[i])) {
      const end = stringEnd(line, i);
      while (k < positions.length && positions[k]! < end) k += 1;
      i = end - 1;
    } else if (line[i] === "{" || line[i] === "(") stack.push(i);
    else if (line[i] === "}" || line[i] === ")") stack.pop();
  }
  return result;
}

/** Redacts the contents of the string that opens at `at`, closed or not (unclosed: no quote). */
function redactString(
  line: string,
  at: number,
  redact: (value: string) => string,
): { readonly text: string; readonly end: number } {
  const end = stringEnd(line, at);
  const closed = end - 1 > at && line[end - 1] === line[at];
  const inner = line.slice(at + 1, closed ? end - 1 : end);
  return { text: `${line[at]}${redact(inner)}${closed ? line[at] : ""}`, end };
}

/** Redacts every string of a value that opens at `start`: a string, or an array of strings. */
function redactRecordValue(
  line: string,
  start: number,
  redact: (value: string) => string,
): { readonly text: string; readonly end: number } | null {
  if (isQuote(line[start])) return redactString(line, start, redact);
  if (line[start] !== "[") return null;
  let out = "[";
  let i = start + 1;
  while (i < line.length && line[i] !== "]") {
    if (isQuote(line[i])) {
      const string = redactString(line, i, redact);
      out += string.text;
      i = string.end;
    } else {
      out += line[i];
      i += 1;
    }
  }
  return { text: out, end: i };
}

type RecordKind = "header" | "set-header" | "cookie";

/**
 * Classifies each object from its own keys (a child's keys do not count): a Cookie / Set-Cookie
 * header record, or a cookie object (a `name` key and a cookie attribute key).
 */
function recordKinds(line: string): Map<number, RecordKind> {
  const headers = [...line.matchAll(RECORD_NAME_RE)];
  const names = [...line.matchAll(COOKIE_NAME_KEY_RE)];
  const attributes = [...line.matchAll(COOKIE_ATTRIBUTE_KEY_RE)];
  const positions = [...new Set([...headers, ...names, ...attributes].map((m) => m.index))];
  const objects = innermostObjects(
    line,
    positions.sort((a, b) => a - b),
  );
  const flags = new Map<number, { header?: RecordKind; name?: true; attribute?: true }>();
  const flag = (at: number) => {
    const object = objects.get(at);
    if (object === undefined) return undefined;
    if (!flags.has(object)) flags.set(object, {});
    return flags.get(object)!;
  };
  for (const m of headers) {
    const f = flag(m.index);
    if (f && !f.header) f.header = /^set/i.test(m[m.length - 1]!) ? "set-header" : "header";
  }
  for (const m of names) {
    const f = flag(m.index);
    if (f) f.name = true;
  }
  for (const m of attributes) {
    const f = flag(m.index);
    if (f) f.attribute = true;
  }
  const kinds = new Map<number, RecordKind>();
  for (const [object, f] of flags) {
    const kind = f.header ?? (f.name && f.attribute ? "cookie" : undefined);
    if (kind) kinds.set(object, kind);
  }
  return kinds;
}

/**
 * Redacts the value of each header record whose name is Cookie or Set-Cookie (keeping cookie
 * names), and of each cookie object (the whole value). Linear in the line length.
 */
function redactHeaderRecords(line: string): string {
  const matches = [...line.matchAll(RECORD_VALUE_RE)];
  if (matches.length === 0) return line;
  const kinds = recordKinds(line);
  if (kinds.size === 0) return line;
  const objects = innermostObjects(
    line,
    matches.map((match) => match.index),
  );
  let out = "";
  let last = 0;
  for (const match of matches) {
    const object = objects.get(match.index);
    const kind = object === undefined ? undefined : kinds.get(object);
    if (!kind || match.index < last) continue;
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

// A cookie key whose array value opens at the end of a line (`"set-cookie": [` pretty-printed).
const COOKIE_ARRAY_KEY_RE =
  /(["']?)(?<![\w-])((?:[A-Za-z][A-Za-z0-9]*[-_])*(?:set)?cookies?2?)\1\s*[:=]\s*(?=[[{])/gi;

const NAMED_RECORD_RE = new RegExp(KEY("name|key|header"), "i");
const HEAD_RECORD = '{"name":"Cookie",';

/**
 * Synthetic openers for a tail window that starts inside one or more objects (closers with no
 * opener). The outermost cut object is read as a Cookie record unless its own keys name a record
 * (fail safe: its name line may be cut off); deeper cut objects get a plain `{`.
 */
function headPrefix(text: string): string {
  const depths: number[] = [];
  let depth = 0;
  let min = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (isQuote(text[i])) {
      const end = stringEnd(text, i);
      for (; i < end; i += 1) depths.push(depth);
      i -= 1;
      continue;
    }
    if (text[i] === "{" || text[i] === "(") depth += 1;
    else if (text[i] === "}" || text[i] === ")") depth -= 1;
    min = Math.min(min, depth);
    depths.push(depth);
  }
  if (min === 0) return "";
  let own = "";
  for (let i = 0; i < text.length; i += 1) if (depths[i] === min + 1) own += text[i];
  return `${NAMED_RECORD_RE.test(own) ? "{" : HEAD_RECORD}${"{".repeat(-min - 1)}`;
}

// A Fetch-style header pair spread over lines: `[\n  "Cookie",\n  "sid=…"\n]`.
const COOKIE_PAIR_RE = /\[\s*(["'])((?:set-)?cookie2?)\1\s*,\s*(?=["'])/gi;

/**
 * Redacts cookies in records and cookie arrays that a pretty printer spreads over several log
 * lines (`{\n  "name": "Cookie",\n  "value": "…"\n}`), which no single line shows whole. Runs
 * before per-line redaction; keeps the line count, or returns the lines unchanged.
 */
export function redactCookieBlocks(lines: ReadonlyArray<string>): string[] {
  if (lines.length < 2) return [...lines];
  const joined = lines.join("\n");
  if (!/cookie|\bval/i.test(joined)) return [...lines];
  // A tail window can start inside a record whose name line was cut off (see headPrefix).
  const prefix = headPrefix(joined);
  let text = redactHeaderRecords(prefix + joined).slice(prefix.length);
  let out = "";
  let last = 0;
  for (const match of text.matchAll(COOKIE_PAIR_RE)) {
    if (match.index < last) continue;
    const start = match.index + match[0].length;
    const isSetCookie = /^set/i.test(match[2]!);
    const value = redactString(text, start, (v) => redactCookieString(v, isSetCookie));
    out += `${text.slice(last, start)}${value.text}`;
    last = value.end;
  }
  text = out + text.slice(last);
  out = "";
  last = 0;
  for (const match of text.matchAll(COOKIE_ARRAY_KEY_RE)) {
    if (match.index < last) continue;
    const start = match.index + match[0].length;
    const value = redactStructuredValue(text, start, /set/i.test(match[2]!));
    out += `${text.slice(last, start)}${value.text}`;
    last = value.end;
  }
  text = out + text.slice(last);
  const redacted = text.split("\n");
  return redacted.length === lines.length ? redacted : [...lines];
}
