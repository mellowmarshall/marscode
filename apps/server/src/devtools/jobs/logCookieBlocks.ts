import { KEY, isQuote, redactHeaderRecords, redactString, stringEnd } from "./logCookieRecords.ts";
import { redactCurlArgvCookies } from "./logCookieRedaction.ts";
import { redactCookieString, redactStructuredValue } from "./logCookieValue.ts";

// A cookie key whose array value opens at the end of a line (`"set-cookie": [` pretty-printed).
const COOKIE_ARRAY_KEY_RE =
  /(["']?)(?<![\w-])((?:[A-Za-z][A-Za-z0-9]*[-_])*(?:set)?cookies?2?)\1\s*[:=]\s*(?=[[{])/gi;

const NAMED_RECORD_RE = new RegExp(KEY("name|key|header"), "i");
const HEAD_RECORD = '{"name":"Cookie",';
const HEAD_ARRAY = '"set-cookie":[';
const HEAD_MAP = '"cookies":{';
const VALUE_KEY_RE = new RegExp(KEY("value|val"), "i");

/**
 * Synthetic openers for a tail window that starts inside objects or arrays its closers cut open.
 * Fail safe, since the name line may be cut off: a cut object is a Cookie record unless it names
 * one, a cut array a Set-Cookie array, an innermost cut object without a value field a cookies map.
 */
function headPrefixes(text: string): { readonly records: string; readonly arrays: string } {
  const own = new Map<number, string>();
  const closers = new Map<number, string>();
  let depth = 0;
  let floor = 0;
  const add = (chunk: string) => {
    if (depth === floor) own.set(floor, (own.get(floor) ?? "") + chunk);
  };
  for (let i = 0; i < text.length; i += 1) {
    if (isQuote(text[i])) {
      const end = stringEnd(text, i);
      add(text.slice(i, end));
      i = end - 1;
      continue;
    }
    if ("{([".includes(text[i]!)) depth += 1;
    else if ("})]".includes(text[i]!)) depth -= 1;
    if (depth < floor) {
      floor = depth;
      closers.set(floor + 1, text[i]!);
    }
    add(text[i]!);
  }
  // Two prefixes, so no pass sees a synthetic string it could redact: the record pass gets the
  // object openers, and the array pass gets plain openers plus a Set-Cookie key for an array cut
  // at the innermost level (its elements open the window; a Set-Cookie array holds strings).
  let records = "";
  let arrays = "";
  for (let level = floor + 1; level <= 0; level += 1) {
    if (closers.get(level) === "]") {
      records += "[";
      arrays += level === 0 ? HEAD_ARRAY : "[";
    } else {
      const ownKeys = own.get(level) ?? "";
      const named = NAMED_RECORD_RE.test(ownKeys);
      records += named ? "{" : HEAD_RECORD;
      // An innermost cut object with no record name and no value field may be a cookies map
      // (`"sid": "…"` members): its values are redacted and its keys kept (fail safe).
      arrays += level === 0 && !named && !VALUE_KEY_RE.test(ownKeys) ? HEAD_MAP : "{";
    }
  }
  return { records, arrays };
}

// A Fetch-style header pair spread over lines: `[\n  "Cookie",\n  "sid=…"\n]`.
const COOKIE_PAIR_RE = /\[\s*(["'])((?:set-)?cookie2?)\1\s*,\s*(?=["'])/gi;

/**
 * Redacts cookies in records, header pairs, cookie arrays and curl argv lists that a pretty
 * printer spreads over several log lines (`{\n  "name": "Cookie",\n  "value": "…"\n}`), which
 * no single line shows whole. Runs before per-line redaction; keeps the line count, or returns
 * the lines unchanged.
 */
export function redactCookieBlocks(lines: ReadonlyArray<string>): string[] {
  if (lines.length < 2) return [...lines];
  const joined = lines.join("\n");
  // A tail window can start inside a record whose name line was cut off (see headPrefixes).
  const prefixes = headPrefixes(joined);
  const records = redactHeaderRecords(prefixes.records + joined);
  // The passes leave each synthetic prefix as it was; if not, keep the lines as they came.
  if (!records.startsWith(prefixes.records)) return [...lines];
  let text = prefixes.arrays + records.slice(prefixes.records.length);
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
  if (!text.startsWith(prefixes.arrays)) return [...lines];
  text = redactCurlArgvCookies(text.slice(prefixes.arrays.length));
  const redacted = text.split("\n");
  return redacted.length === lines.length ? redacted : [...lines];
}
