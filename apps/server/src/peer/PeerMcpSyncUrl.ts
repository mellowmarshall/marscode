import { normalizeHostname } from "@t3tools/shared/hostClassification";

export const PLAIN_ENV_REF = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;
export const NON_EMPTY_ENV_FALLBACK_REF = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*:-([^}]+)\}/;

export const SENSITIVE_CREDENTIAL_KEY =
  /(?:^|[_-])(?:key|keys|token|tokens|secret|secrets|password|passwords|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth|authorization|credential|credentials|cookie|cookies|session|dsn|connection[_-]?string|sig|signature|jwt|pat|bearer)(?:$|[_-])|(?:api|access|private|auth)Key|(?:access|refresh|auth|bearer|client)Token|clientSecret/i;

const INLINE_CREDENTIAL_URI = /[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i;
const URI_CANDIDATE_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s,'"]+/gi;

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isHostLocalIpv4(octets: readonly [number, number, number, number]): boolean {
  return octets[0] === 0 || octets[0] === 127 || (octets[0] === 169 && octets[1] === 254);
}

function parseIpv6Hextets(host: string): readonly number[] | null {
  if (!host.includes(":")) return null;
  let normalized = host;
  const lastColon = normalized.lastIndexOf(":");
  const tailPart = normalized.slice(lastColon + 1);
  if (tailPart.includes(".")) {
    const ipv4 = parseIpv4Octets(tailPart);
    if (ipv4 === null) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves[1] ? halves[1].split(":") : [];
  if ([...head, ...tail].some((part) => !/^[\da-f]{1,4}$/.test(part))) return null;
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  return [...head, ...Array.from({ length: missing }, () => "0"), ...tail].map((part) =>
    Number.parseInt(part, 16),
  );
}

function isHostLocalIpv6(hextets: readonly number[]): boolean {
  const leadingFiveZero = hextets.slice(0, 5).every((part) => part === 0);
  if (leadingFiveZero && hextets[5] === 0) {
    if (hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) return true;
    const compatIpv4: readonly [number, number, number, number] = [
      hextets[6]! >>> 8,
      hextets[6]! & 0xff,
      hextets[7]! >>> 8,
      hextets[7]! & 0xff,
    ];
    return isHostLocalIpv4(compatIpv4);
  }
  if (leadingFiveZero && hextets[5] === 0xffff) {
    const mappedIpv4: readonly [number, number, number, number] = [
      hextets[6]! >>> 8,
      hextets[6]! & 0xff,
      hextets[7]! >>> 8,
      hextets[7]! & 0xff,
    ];
    return isHostLocalIpv4(mappedIpv4);
  }
  return (hextets[0]! & 0xffc0) === 0xfe80;
}

function hasLiteralParams(params: URLSearchParams): boolean {
  for (const [, paramValue] of params) {
    if (paramValue !== "" && !PLAIN_ENV_REF.test(paramValue)) {
      return true;
    }
  }
  return false;
}

function hasLiteralUrlParamsOrHash(parsed: URL): boolean {
  if (hasLiteralParams(parsed.searchParams)) return true;
  if (parsed.hash.length > 1 && parsed.hash.includes("=")) {
    return hasLiteralParams(new URLSearchParams(parsed.hash.slice(1)));
  }
  return false;
}

export function hasPlaintextCredentialUri(raw: string): boolean {
  if (INLINE_CREDENTIAL_URI.test(raw)) return true;
  if (!raw.includes("://")) return false;
  for (const match of raw.matchAll(URI_CANDIDATE_PATTERN)) {
    try {
      const parsed = new URL(match[0]);
      if (parsed.username !== "" || parsed.password !== "") return true;
      if (hasLiteralUrlParamsOrHash(parsed)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function isSyncableHttpUrl(rawUrl: string): boolean {
  if (NON_EMPTY_ENV_FALLBACK_REF.test(rawUrl)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (hasLiteralUrlParamsOrHash(parsed)) return false;
  const host = normalizeHostname(parsed.hostname);
  if (host.length === 0 || host === "localhost" || host.endsWith(".localhost")) return false;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4 !== null) return !isHostLocalIpv4(ipv4);
  if (host.includes(":")) {
    const ipv6 = parseIpv6Hextets(host);
    return ipv6 !== null && !isHostLocalIpv6(ipv6);
  }
  return true;
}
