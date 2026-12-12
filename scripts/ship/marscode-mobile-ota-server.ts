#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Standalone read-only Expo Updates v1 manifest and asset server runs without Effect/node_modules.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  guessAssetContentType,
  OTA_ASSET_FILENAME_PATTERN,
  OTA_ASSETS_DIR,
  OTA_CURRENT_FILENAME,
  OTA_FINGERPRINT_PATTERN,
  OTA_RUNTIMES_DIR,
  readPublishedOtaEnvelope,
} from "./marscode-mobile-ota-protocol.ts";

export interface MobileOtaServerOptions {
  readonly otaDir: string;
  readonly host: string;
  readonly port: number;
  readonly mountPath: string;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8445;
const OPEN_NOFOLLOW_FLAGS = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);

function readSingleHeader(headers: NodeHttp.IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    const trimmed = value[0].trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function normalizeMountPath(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function stripMountPath(pathname: string, mountPath: string): string {
  if (!mountPath) return pathname;
  if (pathname === mountPath) return "/";
  if (pathname.startsWith(`${mountPath}/`)) {
    return pathname.slice(mountPath.length);
  }
  return pathname;
}

function sendNoUpdate(res: NodeHttp.ServerResponse): void {
  res.writeHead(204, {
    "cache-control": "private, max-age=0",
    "expo-protocol-version": "1",
    "expo-sfv-version": "0",
  });
  res.end();
}

function sendJson(
  res: NodeHttp.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: NodeHttp.OutgoingHttpHeaders,
): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  res.writeHead(status, {
    "cache-control": "no-store",
    "content-length": String(body.byteLength),
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(body);
}

function serveImmutableAsset(
  resolvedOtaDir: string,
  fileName: string,
  method: "GET" | "HEAD",
  res: NodeHttp.ServerResponse,
): void {
  if (!OTA_ASSET_FILENAME_PATTERN.test(fileName)) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const assetPath = NodePath.join(resolvedOtaDir, OTA_ASSETS_DIR, fileName);
  let fd: number | undefined;
  let stat: NodeFS.Stats;
  try {
    fd = NodeFS.openSync(assetPath, OPEN_NOFOLLOW_FLAGS);
    stat = NodeFS.fstatSync(fd);
    if (!stat.isFile()) {
      NodeFS.closeSync(fd);
      sendJson(res, 404, { error: "not found" });
      return;
    }
  } catch {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {}
    }
    sendJson(res, 404, { error: "not found" });
    return;
  }

  const headers: NodeHttp.OutgoingHttpHeaders = {
    "cache-control": "public, max-age=31536000, immutable",
    "content-length": String(stat.size),
    "content-type": guessAssetContentType(fileName),
    etag: `"${fileName}"`,
  };
  if (method === "HEAD") {
    try {
      NodeFS.closeSync(fd);
    } catch {}
    res.writeHead(200, headers);
    res.end();
    return;
  }

  let stream: NodeFS.ReadStream;
  try {
    stream = NodeFS.createReadStream("", { fd, autoClose: true });
  } catch {
    try {
      NodeFS.closeSync(fd);
    } catch {}
    sendJson(res, 500, { error: "asset read error" });
    return;
  }

  res.writeHead(200, headers);
  res.on("close", () => {
    if (!res.writableEnded) {
      stream.destroy();
    }
  });
  stream.on("error", () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: "asset read error" });
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

export function createMobileOtaHandler(
  otaDir: string,
  options: { readonly mountPath?: string | undefined } = {},
): NodeHttp.RequestListener {
  const resolvedOtaDir = NodePath.resolve(otaDir);
  const mountPath = normalizeMountPath(options.mountPath ?? "");

  return (req, res) => {
    const method = req.method?.toUpperCase() ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "method not allowed" }, { allow: "GET, HEAD" });
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      sendJson(res, 400, { error: "invalid request url" });
      return;
    }

    const routePath = stripMountPath(pathname, mountPath);

    if (routePath === "/healthz") {
      if (method === "HEAD") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end();
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (routePath.startsWith(`/${OTA_ASSETS_DIR}/`)) {
      const fileName = routePath.slice(OTA_ASSETS_DIR.length + 2);
      serveImmutableAsset(resolvedOtaDir, fileName, method, res);
      return;
    }

    if (routePath === "/" || routePath === "" || routePath === "/manifest") {
      const platform = readSingleHeader(req.headers, "expo-platform")?.toLowerCase();
      if (!platform) {
        sendJson(res, 400, { error: "missing expo-platform header" });
        return;
      }
      if (platform !== "android") {
        sendNoUpdate(res);
        return;
      }
      const runtimeVersion = readSingleHeader(req.headers, "expo-runtime-version");
      if (!runtimeVersion || !OTA_FINGERPRINT_PATTERN.test(runtimeVersion)) {
        sendNoUpdate(res);
        return;
      }
      const envelopePath = NodePath.join(
        resolvedOtaDir,
        OTA_RUNTIMES_DIR,
        runtimeVersion,
        OTA_CURRENT_FILENAME,
      );
      const envelope = readPublishedOtaEnvelope(envelopePath);
      if (!envelope || envelope.runtimeVersion !== runtimeVersion) {
        sendNoUpdate(res);
        return;
      }
      const requestedChannel = readSingleHeader(req.headers, "expo-channel-name");
      if (requestedChannel && requestedChannel !== envelope.channel) {
        sendNoUpdate(res);
        return;
      }
      const currentUpdateId = readSingleHeader(req.headers, "expo-current-update-id");
      if (currentUpdateId && currentUpdateId.toLowerCase() === envelope.id.toLowerCase()) {
        sendNoUpdate(res);
        return;
      }

      const bodyBytes = Buffer.from(envelope.manifestBody, "utf8");
      res.writeHead(200, {
        "cache-control": "private, max-age=0",
        "content-length": String(bodyBytes.byteLength),
        "content-type": "application/expo+json; charset=utf-8",
        "expo-protocol-version": "1",
        "expo-sfv-version": "0",
        "expo-signature": envelope.signatureHeader,
      });
      if (method === "HEAD") {
        res.end();
        return;
      }
      res.end(bodyBytes);
      return;
    }

    sendJson(res, 404, { error: "not found" });
  };
}

function parseStrictPort(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`marscode-mobile-ota-server: invalid port ${JSON.stringify(raw)}`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`marscode-mobile-ota-server: invalid port ${JSON.stringify(raw)}`);
  }
  return parsed;
}

export function parseOtaServerArgs(argv: ReadonlyArray<string>): MobileOtaServerOptions {
  let otaDir = process.env.MARSCODE_MOBILE_OTA_DIR?.trim() ?? "";
  let host = process.env.MARSCODE_MOBILE_OTA_HOST?.trim() || DEFAULT_HOST;
  let rawPort = process.env.MARSCODE_MOBILE_OTA_PORT?.trim() || String(DEFAULT_PORT);
  let mountPath = process.env.MARSCODE_MOBILE_OTA_MOUNT_PATH?.trim() ?? "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: node scripts/ship/marscode-mobile-ota-server.ts --dir <otaDir> [--host 127.0.0.1] [--port 8445] [--mount-path /mobile/ota]\n",
      );
      process.exit(0);
    } else if (arg === "--dir" && i + 1 < argv.length) {
      otaDir = argv[i + 1]!;
      i += 1;
    } else if (arg === "--host" && i + 1 < argv.length) {
      host = argv[i + 1]!;
      i += 1;
    } else if (arg === "--port" && i + 1 < argv.length) {
      rawPort = argv[i + 1]!;
      i += 1;
    } else if (arg === "--mount-path" && i + 1 < argv.length) {
      mountPath = argv[i + 1]!;
      i += 1;
    } else {
      throw new Error(`marscode-mobile-ota-server: unknown argument ${JSON.stringify(arg)}`);
    }
  }

  if (!otaDir.trim()) {
    throw new Error("marscode-mobile-ota-server: --dir or MARSCODE_MOBILE_OTA_DIR is required");
  }
  return {
    otaDir: NodePath.resolve(otaDir),
    host,
    port: parseStrictPort(rawPort),
    mountPath: normalizeMountPath(mountPath),
  };
}

export function startMobileOtaServer(options: MobileOtaServerOptions): NodeHttp.Server {
  const server = NodeHttp.createServer(
    createMobileOtaHandler(options.otaDir, { mountPath: options.mountPath }),
  );
  server.listen(options.port, options.host, () => {
    const address = server.address();
    const boundPort = address && typeof address !== "string" ? address.port : options.port;
    process.stdout.write(
      `marscode-mobile-ota-server: listening on http://${options.host}:${boundPort}${options.mountPath} serving ${options.otaDir}\n`,
    );
  });
  return server;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isEntrypoint) {
  try {
    startMobileOtaServer(parseOtaServerArgs(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
