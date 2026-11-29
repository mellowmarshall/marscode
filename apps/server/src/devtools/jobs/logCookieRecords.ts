import { REDACTED, redactCookieString } from "./logCookieValue.ts";
import { closingQuoteIndex } from "./logQuoteScan.ts";

/**
 * Cookie formats that name a cookie without a `Cookie:` header in front of the value: header
 * records, client library reprs, curl's verbose cookie engine lines, and Netscape cookie jars.
 */

// A header record (HAR, Postman, .NET): `{"name": "Cookie", "value": "…"}`, fields in any order.
const JSON_OBJECT_RE = /\{[^{}]*\}/g;
const RECORD_NAME_RE = /(["'])(?:name|key|header)\1\s*:\s*(["'])((?:set-)?cookie2?)\2/i;
const RECORD_VALUE_RE = /(["'])(?:value|val)\1\s*:\s*(["'])/gi;
// A cookie object (Playwright, Puppeteer, Selenium): `{"name": "sid", "value": "…", "domain": …}`.
const COOKIE_OBJECT_KEY_RE = /(["'])(?:domain|path|httpOnly|expires|expiry|sameSite)\1\s*:/i;
// curl -v cookie engine: `* Added cookie sid="…" for domain …`, `* Replaced cookie …`.
const CURL_VERBOSE_RE = /\b((?:Added|Replaced) cookie [^\s="]+=)("?)([^"\s]*)\2/g;
// Python requests / http.cookies reprs: `<Cookie sid=… for example.test/>`, `<SimpleCookie: a=…>`.
const COOKIE_REPR_RE = /<(?:Cookie (?=[^\s=<>]+=)|(?:Simple|Base)Cookie: )([^<>]*)>/g;
// A Netscape cookie jar line: domain, flag, path, secure, expiry, name, value (tab separated).
const NETSCAPE_JAR_RE =
  /^((?:#HttpOnly_)?\S+\t(?:TRUE|FALSE)\t\S*\t(?:TRUE|FALSE)\t\d+\t[^\t]*\t).+$/;

/**
 * Redacts the value field of each header record whose name is Cookie or Set-Cookie (keeping
 * cookie names), and of each cookie object (the whole value).
 */
function redactHeaderRecords(line: string): string {
  return line.replace(JSON_OBJECT_RE, (object) => {
    const name = RECORD_NAME_RE.exec(object);
    const cookieObject =
      !name && /(["'])name\1\s*:/i.test(object) && COOKIE_OBJECT_KEY_RE.test(object);
    if (!name && !cookieObject) return object;
    const isSetCookie = name !== null && /^set/i.test(name[3]!);
    const redact = (value: string) =>
      cookieObject ? (value === "" ? value : REDACTED) : redactCookieString(value, isSetCookie);
    let out = "";
    let last = 0;
    for (const value of object.matchAll(RECORD_VALUE_RE)) {
      if (value.index < last) continue;
      const start = value.index + value[0].length;
      const close = closingQuoteIndex(object, value[2]!, start);
      const end = close === -1 ? object.length : close;
      out += `${object.slice(last, start)}${redact(object.slice(start, end))}`;
      last = end;
    }
    return out + object.slice(last);
  });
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
