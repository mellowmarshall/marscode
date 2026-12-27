// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- HTTPS-only vendor checksum, derived-value, and GPG signature verifier for sq_pins.json.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { PinKeySet, PinSpecEntry } from "./pins.ts";
import { verifyGpgSignature } from "./pinsGpg.ts";

const FETCH_TIMEOUT_MS = 60_000;
const ASSET_FETCH_TIMEOUT_MS = 300_000;
const FETCH_MAX_BYTES = 8 * 1024 * 1024;
const ASSET_MAX_BYTES = 512 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const CHECKSUM_LINE_RE = /^([0-9a-fA-F]{64})\s+\*?(?:\.\/)?(\S+)\s*$/;

export interface PinReleaseData {
  readonly values: Readonly<Record<string, string>>;
  readonly urls: Readonly<Record<string, string>>;
  readonly sums: Readonly<Record<string, string>>;
  readonly hashed: Readonly<Record<string, string>>;
}

export interface PinVendorOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchBytes?: ((url: string) => Promise<Buffer>) | undefined;
  readonly hashDownload?: ((url: string, destPath?: string) => Promise<string>) | undefined;
}

function resolveSandboxMirror(env: Readonly<Record<string, string | undefined>>): string | null {
  const raw = env.SHIP_QUEUE_CI_MIRROR?.trim() ?? "";
  if (!raw) return null;
  let homeReal = "";
  let acctReal = "";
  try {
    homeReal = NodeFS.realpathSync(env.HOME ?? "");
  } catch {
    homeReal = env.HOME ?? "";
  }
  try {
    acctReal = NodeFS.realpathSync(NodeOS.userInfo().homedir);
  } catch {
    acctReal = NodeOS.userInfo().homedir;
  }
  if (env.DEVTOOLS_INSTALL_SANDBOX !== "1" || !homeReal || homeReal === acctReal) {
    throw new Error(
      "SHIP_QUEUE_CI_MIRROR is a test's: it needs DEVTOOLS_INSTALL_SANDBOX=1 and a HOME of its own",
    );
  }
  return raw.replace(/\/+$/, "");
}

function rewriteMirrorUrl(url: string, mirror: string | null): string {
  if (!url.startsWith("https://")) {
    throw new Error(`${url} is not an HTTPS URL`);
  }
  if (!mirror) return url;
  return `${mirror}/${url.slice("https://".length).replaceAll("?", "/")}`;
}

function resolveGitHubToken(env: Readonly<Record<string, string | undefined>>): string | null {
  const fromEnv = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || env.RENOVATE_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const res = NodeChildProcess.spawnSync("gh", ["auth", "token"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  } catch {
    // optional
  }
  return null;
}

async function openHttpsResponse(
  url: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<Response> {
  const mirror = resolveSandboxMirror(env);
  let current = rewriteMirrorUrl(url, mirror);
  const ghToken =
    !mirror && url.startsWith("https://api.github.com/") ? resolveGitHubToken(env) : null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const headers: Record<string, string> = { "User-Agent": "ship-queue-ci-pins" };
    if (ghToken && current.startsWith("https://api.github.com/")) {
      headers.Authorization = `Bearer ${ghToken}`;
    }
    const resp = await fetch(current, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => undefined);
      const loc = resp.headers.get("location");
      if (!loc) throw new Error(`${url}: HTTP ${resp.status} without Location`);
      let next = new URL(loc, current).toString();
      if (mirror !== null) {
        if (next.startsWith("https://")) next = rewriteMirrorUrl(next, mirror);
        if (!next.startsWith(`${mirror}/`)) {
          throw new Error(`${url} redirects outside sandbox mirror to ${next}`);
        }
      } else if (!next.startsWith("https://")) {
        throw new Error(`${url} redirects to ${next}, not HTTPS`);
      }
      current = next;
      continue;
    }
    if (!resp.ok) {
      throw new Error(`${url}: HTTP ${resp.status}`);
    }
    return resp;
  }
  throw new Error(`${url}: too many redirects`);
}

async function defaultFetchBytes(
  url: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Buffer> {
  const resp = await openHttpsResponse(url, env);
  const chunks: Buffer[] = [];
  let total = 0;
  if (!resp.body) return Buffer.alloc(0);
  const reader = resp.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > FETCH_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${url}: larger than ${FETCH_MAX_BYTES} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

async function defaultHashDownload(
  url: string,
  env: Readonly<Record<string, string | undefined>>,
  destPath?: string,
): Promise<string> {
  const resp = await openHttpsResponse(url, env, ASSET_FETCH_TIMEOUT_MS);
  const hash = NodeCrypto.createHash("sha256");
  const fd = destPath ? NodeFS.openSync(destPath, "w", 0o600) : -1;
  try {
    if (resp.body) {
      let total = 0;
      const reader = resp.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > ASSET_MAX_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`${url}: asset larger than ${ASSET_MAX_BYTES} bytes`);
        }
        const buf = Buffer.from(value);
        hash.update(buf);
        if (fd >= 0) NodeFS.writeSync(fd, buf);
      }
    }
    return hash.digest("hex");
  } finally {
    if (fd >= 0) NodeFS.closeSync(fd);
  }
}

export function renderPinTemplate(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{([a-z]+(?:\|[a-z]+)?)\}/g, (_full, expr: string) => {
    const [name, form] = expr.split("|");
    const val = name ? values[name] : undefined;
    if (val === undefined) throw new Error(`${template}: no value ${name ?? ""}`);
    if (form === "url") return encodeURIComponent(val);
    if (form === "us") return val.replaceAll("+", "_");
    return val;
  });
}

function assetNameOf(url: string): string {
  const last = url.slice(url.lastIndexOf("/") + 1);
  return decodeURIComponent(last);
}

export function parseChecksumList(data: Buffer, url: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of data.toString("utf8").split(/\r?\n/)) {
    const m = CHECKSUM_LINE_RE.exec(line);
    if (m?.[1] && m[2]) {
      out[m[2]] = m[1].toLowerCase();
    }
  }
  if (Object.keys(out).length === 0) {
    throw new Error(`${url}: no checksum lines`);
  }
  return out;
}

async function resolveDerivedValue(
  pin: PinSpecEntry,
  d: Record<string, unknown>,
  values: Readonly<Record<string, string>>,
  listing: Readonly<Record<string, string>> | null,
  held: Readonly<Record<string, string>>,
  fetchBytes: (url: string) => Promise<Buffer>,
): Promise<string> {
  const name = String(d.name);
  const src = d.source as Record<string, unknown>;
  const kind = String(src.kind);
  if (kind === "file") {
    if (!(name in held)) throw new Error(`${pin.name}: no ${name} in its lines`);
    return held[name]!;
  }
  if (kind === "value") {
    const m = new RegExp(`^(?:${String(src.pattern)})$`).exec(values.v ?? "");
    if (!m?.[1]) throw new Error(`${pin.name}: ${values.v ?? ""} does not give its ${name}`);
    return m[1];
  }
  if (kind === "sums-name") {
    const escaped: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) {
      escaped[k] = v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    const rx = new RegExp(`^(?:${renderPinTemplate(String(src.pattern), escaped)})$`);
    const found = new Set<string>();
    for (const assetName of Object.keys(listing ?? {})) {
      const m = rx.exec(assetName);
      if (m?.[1]) found.add(m[1]);
    }
    const list = [...found].toSorted();
    if (list.length === 0 && typeof src.missing === "string") {
      throw new Error(`${pin.name}: ${renderPinTemplate(src.missing, values)}`);
    }
    if (list.length !== 1) {
      throw new Error(
        `${pin.name}: the release's checksum list names ${list.join(",") || "no"} ${name}, not one`,
      );
    }
    return list[0]!;
  }
  const url = renderPinTemplate(String(src.url), values);
  let cur: unknown = JSON.parse((await fetchBytes(url)).toString("utf8"));
  const pathKeys = src.path as ReadonlyArray<string>;
  for (const key of pathKeys) {
    if (!cur || typeof cur !== "object" || !(key in (cur as Record<string, unknown>))) {
      throw new Error(`${url}: no ${pathKeys.join(".")}`);
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  if (typeof cur !== "string" || !new RegExp(`^(?:${String(src.form)})$`).test(cur)) {
    throw new Error(
      `${url}: ${pathKeys.join(".")} is ${JSON.stringify(cur)}, not ${String(src.form)}`,
    );
  }
  const parts = typeof src.parts === "number" ? src.parts : 0;
  return parts > 0 ? cur.split(".").slice(0, parts).join(".") : cur;
}

/** Fetches vendor checksums, derived values, and verifies vendor GPG signatures for one pin release. */
export async function fetchPinRelease(
  pin: PinSpecEntry,
  value: string,
  held: Readonly<Record<string, string>> = {},
  keys?: Readonly<Record<string, PinKeySet>> | undefined,
  options: PinVendorOptions = {},
): Promise<PinReleaseData> {
  const env = options.env ?? process.env;
  const fetchBytes = options.fetchBytes ?? ((url: string) => defaultFetchBytes(url, env));
  const hashDownload =
    options.hashDownload ??
    ((url: string, destPath?: string) => defaultHashDownload(url, env, destPath));
  const values: Record<string, string> = { v: value };
  const kind = String(pin.sums.kind);

  if (kind === "npm") {
    const encoded = pin.depName.startsWith("@")
      ? `@${encodeURIComponent(pin.depName.slice(1))}`
      : encodeURIComponent(pin.depName);
    const data = JSON.parse(
      (
        await fetchBytes(`https://registry.npmjs.org/${encoded}/${encodeURIComponent(value)}`)
      ).toString("utf8"),
    ) as { version?: unknown; dist?: { integrity?: unknown } };
    if (data.version !== value || !data.dist?.integrity) {
      throw new Error(`${pin.name}: npm has no ${pin.depName}@${value} with an integrity`);
    }
    return { values, urls: {}, sums: {}, hashed: {} };
  }
  if (kind === "rustup") {
    return { values, urls: {}, sums: {}, hashed: {} };
  }
  if (kind === "crate") {
    const data = JSON.parse(
      (
        await fetchBytes(
          `https://crates.io/api/v1/crates/${encodeURIComponent(pin.depName)}/${encodeURIComponent(value)}`,
        )
      ).toString("utf8"),
    ) as { version?: { num?: unknown; yanked?: unknown } };
    if (data.version?.num !== value || data.version?.yanked === true) {
      throw new Error(`${pin.name}: crates.io has no unyanked ${pin.depName}@${value}`);
    }
    return { values, urls: {}, sums: {}, hashed: {} };
  }
  if (kind === "pypi") {
    const data = JSON.parse(
      (
        await fetchBytes(
          `https://pypi.org/pypi/${encodeURIComponent(pin.depName)}/${encodeURIComponent(value)}/json`,
        )
      ).toString("utf8"),
    ) as { info?: { version?: unknown }; urls?: ReadonlyArray<unknown> };
    if (data.info?.version !== value || !Array.isArray(data.urls) || data.urls.length === 0) {
      throw new Error(`${pin.name}: PyPI has no ${pin.depName}==${value} with release files`);
    }
    return { values, urls: {}, sums: {}, hashed: {} };
  }

  const signature = pin.signature;
  if (signature && !keys?.[signature.keys]) {
    throw new Error(`${pin.name}: its signature needs key set ${signature.keys}`);
  }

  let listing: Record<string, string> | null = null;
  if (kind === "list") {
    const listUrl = renderPinTemplate(String(pin.sums.url), values);
    const raw = await fetchBytes(listUrl);
    if (signature && signature.over === "list") {
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-pins-list-"));
      try {
        const listPath = NodePath.join(tmp, "list");
        NodeFS.writeFileSync(listPath, raw);
        const sigBytes = await fetchBytes(`${listUrl}${signature.suffix}`);
        await verifyGpgSignature({
          keyset: keys![signature.keys]!,
          dataPath: listPath,
          sigBytes,
          what: `${pin.name}: ${assetNameOf(listUrl)}`,
          fetchBytes,
        });
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    }
    listing = parseChecksumList(raw, listUrl);
  }

  for (const d of pin.derived ?? []) {
    values[String(d.name)] = await resolveDerivedValue(pin, d, values, listing, held, fetchBytes);
  }

  const urls: Record<string, string> = {};
  for (const [platform, tpl] of Object.entries(pin.assets)) {
    urls[platform] = renderPinTemplate(tpl, values);
  }

  if (kind === "github-digest") {
    const tag = renderPinTemplate(String(pin.sums.tag), values);
    const apiUrl = `https://api.github.com/repos/${String(pin.sums.release)}/releases/tags/${encodeURIComponent(tag)}`;
    const rel = JSON.parse((await fetchBytes(apiUrl)).toString("utf8")) as {
      assets?: ReadonlyArray<{ name?: string; digest?: string | null }>;
    };
    listing = {};
    for (const asset of rel.assets ?? []) {
      const digest = asset.digest ?? "";
      if (asset.name && digest.startsWith("sha256:")) {
        listing[asset.name] = digest.slice("sha256:".length).toLowerCase();
      }
    }
  }

  const sums: Record<string, string> = {};
  for (const [platform, url] of Object.entries(urls)) {
    let got = "";
    if (kind === "sidecar") {
      const sidecarUrl = `${url}${String(pin.sums.suffix)}`;
      const words = (await fetchBytes(sidecarUrl)).toString("utf8").trim().split(/\s+/);
      got = (words[0] ?? "").toLowerCase();
      const named = words[1] ? assetNameOf(words[1].replace(/^\*/, "")) : null;
      if (named && named !== assetNameOf(url)) {
        throw new Error(`${sidecarUrl} names ${named}, not ${assetNameOf(url)}`);
      }
    } else {
      got = listing?.[assetNameOf(url)] ?? "";
    }
    if (!HEX_SHA256_RE.test(got)) {
      throw new Error(`${pin.name}: no published sha256 for ${platform} (${assetNameOf(url)})`);
    }
    sums[platform] = got;
  }

  const hashed: Record<string, string> = {};
  if (signature && signature.over === "asset") {
    for (const [platform, url] of Object.entries(urls)) {
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-pins-asset-"));
      try {
        const assetPath = NodePath.join(tmp, "asset");
        const digest = await hashDownload(url, assetPath);
        hashed[platform] = digest;
        const sigBytes = await fetchBytes(`${url}${signature.suffix}`);
        await verifyGpgSignature({
          keyset: keys![signature.keys]!,
          dataPath: assetPath,
          sigBytes,
          what: `${pin.name}: ${assetNameOf(url)}`,
          fetchBytes,
        });
        if (digest !== sums[platform]) {
          throw new Error(
            `${pin.name}: ${url} hashes to ${digest}, not the published ${sums[platform]}`,
          );
        }
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }

  return { values, urls, sums, hashed };
}
