import { closingQuoteIndex } from "./logQuoteScan.ts";

export const REDACTED = "[REDACTED]";

// A comma that starts another cookie of a folded Set-Cookie line (not the comma of an Expires date).
const SET_COOKIE_SPLIT_RE = /,(?=\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+\s*=)/;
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

/**
 * `name=value` becomes `name=[REDACTED]`; a nameless value becomes `[REDACTED]`. An empty value
 * is redacted whole too: `abc=` may be an opaque value with Base64 padding, not an empty cookie.
 */
function redactCookiePair(segment: string): string {
  if (segment.trim() === "") return segment;
  const lead = /^\s*/.exec(segment)![0];
  const trail = /\s*$/.exec(segment.slice(lead.length))![0];
  const body = segment.slice(lead.length, segment.length - trail.length);
  const eq = body.indexOf("=");
  // A cookie name has no whitespace: `SECRET trace=1` is a value that runs into other text.
  // An empty or `=`-only value is Base64 padding of an opaque value (`YQ==`), not a name.
  const whole = eq === -1 || /\s/.test(body.slice(0, eq)) || /^[\s=]*$/.test(body.slice(eq + 1));
  if (whole) return `${lead}${REDACTED}${trail}`;
  return `${lead}${body.slice(0, eq + 1)}${REDACTED}${trail}`;
}

function redactSetCookieAttribute(segment: string): string {
  const name = segment.split("=", 1)[0]!.trim().toLowerCase();
  return SET_COOKIE_ATTRIBUTES.has(name) ? segment : redactCookiePair(segment);
}

/** Redacts every cookie value of a header value, keeping names and Set-Cookie attributes. */
export function redactCookieString(value: string, isSetCookie: boolean): string {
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

/**
 * Redacts a JSON-like array or object value that opens at `start`: array strings are cookie
 * strings (`["a=1; Path=/", "b=2"]`), object values are cookie values (`{"sid": "abc"}`), and keys
 * stay. Returns the redacted text and the index just past the closing bracket.
 */
export function redactStructuredValue(
  line: string,
  start: number,
  isSetCookie: boolean,
): { readonly text: string; readonly end: number } {
  const stack: string[] = [];
  let out = "";
  let i = start;
  const isKeyAt = (from: number) => /^\s*:/.test(line.slice(from));
  const multiline = line.includes("\n");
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
    } else if (ch === '"' || ch === "'") {
      // A string never spans a line break (the block pass joins log lines with "\n").
      const found = closingQuoteIndex(line, ch, i + 1);
      const newline = multiline ? line.indexOf("\n", i + 1) : -1;
      const close = newline !== -1 && (found === -1 || newline < found) ? -1 : found;
      const end = close !== -1 ? close : newline !== -1 ? newline : line.length;
      const inner = line.slice(i + 1, end);
      const after = close === -1 ? end : close + 1;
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
