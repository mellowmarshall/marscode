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
