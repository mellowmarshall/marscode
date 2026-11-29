import {
  isQuote,
  opensString,
  redactHeaderRecords,
  redactString,
  stringEnd,
} from "./logCookieRecords.ts";
import { redactCurlArgvCookies } from "./logCookieRedaction.ts";
import { redactCurlCookieArgs } from "./logCurlCookieArgs.ts";
import { redactUrlCredentials } from "./logUrlCredentials.ts";
import { redactCookieString, redactStructuredValue } from "./logCookieValue.ts";

// A cookie key whose array value opens at the end of a line (`"set-cookie": [` pretty-printed).
const COOKIE_ARRAY_KEY_RE =
  /(["']?)(?<![\w-])((?:[A-Za-z][A-Za-z0-9]*[-_])*(?:set)?cookies?2?)\1\s*[:=]\s*(?=[[{"'])/gi;

const HEAD_RECORD = '{"name":"Cookie",';
const HEAD_ARRAY = '"set-cookie":[';
const HEAD_MAP = '"cookies":{';

/**
 * Synthetic openers for a tail window that starts inside objects or arrays its closers cut open,
 * whose classifying context may be cut off (fail safe). Every string value of the innermost cut
 * object or array is redacted (keys kept); the value field of each outer cut object is redacted.
 */
function headPrefixes(text: string): { readonly records: string; readonly arrays: string } {
  const closers = new Map<number, string>();
  let depth = 0;
  let floor = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (opensString(text, i)) {
      i = stringEnd(text, i) - 1;
      continue;
    }
    if ("{([".includes(text[i]!)) depth += 1;
    else if ("})]".includes(text[i]!)) depth -= 1;
    if (depth < floor) {
      floor = depth;
      closers.set(floor + 1, text[i]!);
    }
  }
  // Two prefixes, so no pass sees a synthetic string inside the region it redacts: the record
  // pass gets Cookie record openers, the array pass a cookie key before the innermost level.
  let records = "";
  let arrays = "";
  for (let level = floor + 1; level <= 0; level += 1) {
    const array = closers.get(level) === "]";
    records += array ? "[" : HEAD_RECORD;
    arrays += level === 0 ? (array ? HEAD_ARRAY : HEAD_MAP) : array ? "[" : "{";
  }
  return { records, arrays };
}

// A header name followed by its value in an array spread over lines: a Fetch pair
// (`[\n  "Cookie",\n  "sid=…"\n]`), a Python tuple, or a flat Node rawHeaders list.
const COOKIE_PAIR_RE = /[[,(]\s*(["'])((?:set-)?cookie2?)\1\s*,\s*(?=["'])/gi;

const lineCount = (text: string) => text.split("\n").length;

/** `next` when it has as many lines as `prev`, else `prev` (a pass must not move lines). */
function keepLines(prev: string, next: string): string {
  return lineCount(next) === lineCount(prev) ? next : prev;
}

/**
 * Redacts cookies in records, header pairs, cookie arrays and curl argv lists that a pretty
 * printer spreads over several log lines (`{\n  "name": "Cookie",\n  "value": "…"\n}`), which
 * no single line shows whole. Runs before per-line redaction; keeps the line count, or returns
 * the lines unchanged.
 */
export function redactCookieBlocks(lines: ReadonlyArray<string>): string[] {
  if (lines.length < 2) return [...lines];
  // URL credentials first, as in redactLogLine: a later pass could consume a password's `@`.
  const joined = redactUrlCredentials(lines.join("\n"));
  // A tail window can start inside a record whose name line was cut off (see headPrefixes).
  const prefixes = headPrefixes(joined);
  let text = joined;
  // Each pass is kept only if it leaves its synthetic prefix and the line count as they were, so
  // one pass that goes wrong cannot undo the others.
  const records = redactHeaderRecords(prefixes.records + text, "header");
  if (records.startsWith(prefixes.records)) {
    text = keepLines(text, records.slice(prefixes.records.length));
  }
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
  text = keepLines(text, out + text.slice(last));
  const arrays = prefixes.arrays + text;
  out = "";
  last = 0;
  for (const match of arrays.matchAll(COOKIE_ARRAY_KEY_RE)) {
    if (match.index < last) continue;
    const start = match.index + match[0].length;
    const isSetCookie = /set/i.test(match[2]!);
    // A string value (`"Cookie":\n  "sid=…"`) is a cookie string; an array or object is structured.
    const value = isQuote(arrays[start])
      ? redactString(arrays, start, (v) => redactCookieString(v, isSetCookie))
      : redactStructuredValue(arrays, start, isSetCookie);
    out += `${arrays.slice(last, start)}${value.text}`;
    last = value.end;
  }
  out += arrays.slice(last);
  if (out.startsWith(prefixes.arrays)) text = keepLines(text, out.slice(prefixes.arrays.length));
  text = keepLines(text, redactCurlArgvCookies(text));
  // Shell words across lines: a `\`-newline continuation joins `-b` to its data on the next line.
  text = keepLines(text, redactCurlCookieArgs(text));
  const redacted = text.split("\n");
  return redacted.length === lines.length ? redacted : [...lines];
}
