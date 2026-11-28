// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Bounded NDJSON line framing and reply writes for GuardGrantBroker sockets.
import type * as NodeNet from "node:net";
import * as NodeStringDecoder from "node:string_decoder";

const MAX_LINE_BYTES = 64 * 1024;
const HEADER_TIMEOUT_MS = 5_000;

export function writeAndCloseSocket(
  socket: NodeNet.Socket,
  payload: Record<string, unknown>,
): void {
  if (socket.destroyed) return;
  const forceDestroy = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, 250);
  forceDestroy.unref();
  socket.once("close", () => clearTimeout(forceDestroy));
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  try {
    socket.end(`${JSON.stringify(payload)}\n`, () => {
      if (!socket.destroyed) socket.destroy();
    });
  } catch {
    socket.destroy();
  }
}

export function attachGuardLineReader(
  socket: NodeNet.Socket,
  activeSockets: Set<NodeNet.Socket>,
  isClosed: () => boolean,
  onLine: (line: string) => Promise<void>,
): void {
  if (isClosed()) {
    socket.destroy();
    return;
  }
  activeSockets.add(socket);
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let buffer = "";
  let rawBytes = 0;
  let handled = false;
  const headerTimeout = setTimeout(() => {
    if (!handled) {
      handled = true;
      writeAndCloseSocket(socket, { ok: false, error: "request timeout" });
    }
  }, HEADER_TIMEOUT_MS);

  socket.on("error", () => clearTimeout(headerTimeout));
  socket.on("close", () => {
    clearTimeout(headerTimeout);
    activeSockets.delete(socket);
  });
  socket.on("data", (chunk: Buffer) => {
    if (handled) return;
    rawBytes += chunk.byteLength;
    if (rawBytes > MAX_LINE_BYTES) {
      handled = true;
      clearTimeout(headerTimeout);
      writeAndCloseSocket(socket, { ok: false, error: "request too large" });
      return;
    }
    buffer += decoder.write(chunk);
    const newlineIdx = buffer.indexOf("\n");
    if (newlineIdx === -1) return;
    handled = true;
    clearTimeout(headerTimeout);
    const line = buffer.slice(0, newlineIdx).trim();
    void onLine(line).catch(() => {
      writeAndCloseSocket(socket, { ok: false, error: "internal broker error" });
    });
  });
}
