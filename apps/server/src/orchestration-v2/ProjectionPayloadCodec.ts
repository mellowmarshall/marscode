import * as NodeZlib from "node:zlib";

import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const SETTLED_PROJECTION_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;

export const COMPRESSIBLE_TURN_ITEM_TYPES = [
  "command_execution",
  "dynamic_tool",
  "reasoning",
  "file_change",
  "file_search",
  "web_search",
  "checkpoint",
  "todo_list",
] as const;

export const MIN_COMPRESSED_PAYLOAD_BYTES = 512;

const ZSTD_COMPRESSION_LEVEL = 3;
const SETTLED_STATUS_SET = new Set<string>(SETTLED_PROJECTION_STATUSES);
const COMPRESSIBLE_TURN_ITEM_TYPE_SET = new Set<string>(COMPRESSIBLE_TURN_ITEM_TYPES);
const HTML_RENDER_MARKER_RE = /htmlRender/i;
const SENT_MESSAGE_MARKER_RE = /sentMessage/i;
const PREVIEW_RECORDING_MARKER_RE = /preview_recording_stop/i;
const MCP_APP_KEY_LOWER = MCP_APP_OUTPUT_KEY.toLowerCase();

export class ProjectionPayloadDecodeError extends Schema.TaggedError<ProjectionPayloadDecodeError>()(
  "ProjectionPayloadDecodeError",
  {
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface StoredPayloadRow {
  readonly payload_json: string;
  readonly payload_zstd?: Uint8Array | null | undefined;
}

export interface EncodedStoredPayload {
  readonly payloadJson: string;
  readonly payloadZstd: Uint8Array | null;
  readonly rawBytes: number;
  readonly storedBytes: number;
  readonly savedBytes: number;
}

export function isSettledProjectionStatus(status: string): boolean {
  return SETTLED_STATUS_SET.has(status);
}

function isCompressibleTurnItemType(type: string): boolean {
  return COMPRESSIBLE_TURN_ITEM_TYPE_SET.has(type);
}

function tryParseObject(payloadJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function buildTurnItemStubJson(input: {
  readonly type: string;
  readonly payloadJson: string;
  readonly rawBytes: number;
  readonly parsed?: Record<string, unknown> | undefined;
}): string {
  const stub: Record<string, unknown> = { rawBytes: input.rawBytes };
  if (input.type === "dynamic_tool") {
    const parsed = input.parsed ?? tryParseObject(input.payloadJson);
    if (typeof parsed?.toolName === "string") {
      stub.toolName = parsed.toolName;
    }
    const markers: string[] = [];
    if (HTML_RENDER_MARKER_RE.test(input.payloadJson)) markers.push("htmlRender");
    if (SENT_MESSAGE_MARKER_RE.test(input.payloadJson)) markers.push("sentMessage");
    if (input.payloadJson.toLowerCase().includes(MCP_APP_KEY_LOWER)) {
      markers.push(MCP_APP_OUTPUT_KEY);
    }
    if (PREVIEW_RECORDING_MARKER_RE.test(input.payloadJson)) {
      markers.push("preview_recording_stop");
    }
    if (markers.length > 0) {
      stub.markers = markers;
    }
  } else if (input.type === "command_execution") {
    const parsed = input.parsed ?? tryParseObject(input.payloadJson);
    if (parsed?.input === "Preparing workspace") {
      stub.input = "Preparing workspace";
    }
  } else if (input.type === "todo_list") {
    const parsed = input.parsed ?? tryParseObject(input.payloadJson);
    if (typeof parsed?.planId === "string") {
      stub.planId = parsed.planId;
    }
  }
  return JSON.stringify(stub);
}

function compressWithStub(payloadJson: string, stubJson: string): EncodedStoredPayload {
  const rawBuffer = Buffer.from(payloadJson, "utf8");
  const rawBytes = rawBuffer.byteLength;
  const compressed = NodeZlib.zstdCompressSync(rawBuffer, {
    params: {
      [NodeZlib.constants.ZSTD_c_compressionLevel]: ZSTD_COMPRESSION_LEVEL,
    },
  });
  const stubBytes = Buffer.byteLength(stubJson, "utf8");
  const storedBytes = stubBytes + compressed.byteLength;
  if (storedBytes >= rawBytes) {
    return {
      payloadJson,
      payloadZstd: null,
      rawBytes,
      storedBytes: rawBytes,
      savedBytes: 0,
    };
  }
  return {
    payloadJson: stubJson,
    payloadZstd: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
    rawBytes,
    storedBytes,
    savedBytes: rawBytes - storedBytes,
  };
}

export function isSettledCompressibleTurnItem(input: {
  readonly type: string;
  readonly status: string;
}): boolean {
  return isSettledProjectionStatus(input.status) && isCompressibleTurnItemType(input.type);
}

export function encodeTurnItemStoragePayload(input: {
  readonly type: string;
  readonly status: string;
  readonly payloadJson: string;
  readonly parsed?: Record<string, unknown> | undefined;
}): EncodedStoredPayload {
  const rawBytes = Buffer.byteLength(input.payloadJson, "utf8");
  if (
    !isSettledProjectionStatus(input.status) ||
    !isCompressibleTurnItemType(input.type) ||
    rawBytes < MIN_COMPRESSED_PAYLOAD_BYTES
  ) {
    return {
      payloadJson: input.payloadJson,
      payloadZstd: null,
      rawBytes,
      storedBytes: rawBytes,
      savedBytes: 0,
    };
  }
  const stubJson = buildTurnItemStubJson({
    type: input.type,
    payloadJson: input.payloadJson,
    rawBytes,
    parsed: input.parsed,
  });
  return compressWithStub(input.payloadJson, stubJson);
}

export function encodeNodeStoragePayload(input: {
  readonly status: string;
  readonly payloadJson: string;
}): EncodedStoredPayload {
  const rawBytes = Buffer.byteLength(input.payloadJson, "utf8");
  if (!isSettledProjectionStatus(input.status) || rawBytes < MIN_COMPRESSED_PAYLOAD_BYTES) {
    return {
      payloadJson: input.payloadJson,
      payloadZstd: null,
      rawBytes,
      storedBytes: rawBytes,
      savedBytes: 0,
    };
  }
  return compressWithStub(input.payloadJson, JSON.stringify({ rawBytes }));
}

export function decodeStoredPayloadJson(row: StoredPayloadRow): string {
  const compressed = row.payload_zstd;
  if (compressed === null || compressed === undefined) {
    return row.payload_json;
  }
  if (!(compressed instanceof Uint8Array) || compressed.byteLength === 0) {
    throw new Error("Invalid compressed projection payload");
  }
  return NodeZlib.zstdDecompressSync(compressed).toString("utf8");
}

export function decodeStoredPayloadJsonEffect(
  row: StoredPayloadRow,
): Effect.Effect<string, ProjectionPayloadDecodeError> {
  if (row.payload_zstd === null || row.payload_zstd === undefined) {
    return Effect.succeed(row.payload_json);
  }
  return Effect.try({
    try: () => decodeStoredPayloadJson(row),
    catch: (cause) => new ProjectionPayloadDecodeError({ cause }),
  });
}

/**
 * Matches SQLite `SUM(octet_length(leaf.value)) FROM json_tree(payload_json, '$.output') WHERE type = 'text'`.
 */
export function transcriptOutputTextBytes(payloadJson: string): number {
  const parsed = tryParseObject(payloadJson);
  if (parsed === null || !("output" in parsed)) return 0;
  const stack: unknown[] = [parsed.output];
  let total = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      total += Buffer.byteLength(current, "utf8");
    } else if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        stack.push(current[index]);
      }
    } else if (current !== null && typeof current === "object") {
      for (const value of Object.values(current as Record<string, unknown>)) {
        stack.push(value);
      }
    }
  }
  return total;
}
