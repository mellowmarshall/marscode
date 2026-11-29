// URL credentials anchor on `://` alone, whatever precedes it (`-xhttp://user:pass@proxy`), so a
// match starts only at `://` and stays linear; each userinfo scan stops at the next `/`, space,
// quote or `@`.
const URL_CREDENTIALS_RE = /(:\/\/[^/\s:@'"]+:)[^/\s@'"]+(@)/g;

/**
 * Masks the password of every `scheme://user:password@host` URL. Runs before any other log
 * redaction pass, since a later pass could consume the `@` that ends the password.
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(URL_CREDENTIALS_RE, "$1[REDACTED]$2");
}
