// oxlint-disable-next-line effecttsgo/node-builtin-import -- macOS Keychain lookup runs /usr/bin/security directly without requiring ChildProcessSpawner in readCliKeyringSecret.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** go-keyring stores UTF-8, which it prefixes and encodes on macOS. */
export function decodeGoKeyringSecret(secret: ArrayLike<number>): string {
  // The binding resolves a plain number array at runtime despite its Uint8Array type.
  const text = new TextDecoder().decode(Uint8Array.from(secret));
  if (text.startsWith("go-keyring-base64:")) {
    return Buffer.from(text.slice("go-keyring-base64:".length), "base64").toString("utf8");
  }
  if (text.startsWith("go-keyring-encoded:")) {
    return Buffer.from(text.slice("go-keyring-encoded:".length), "hex").toString("utf8");
  }
  return text;
}

export class AntigravityKeyringError extends Schema.TaggedError<AntigravityKeyringError>()(
  "AntigravityKeyringError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity sign-in from the system keyring.";
  }
}

// A single-executable server resolves packages on disk only through `require`.
const requireExternal = NodeModule.createRequire(import.meta.url);

/**
 * go-keyring's Windows target is `gemini:antigravity`; @napi-rs/keyring reads `antigravity.gemini`,
 * and its `withTarget` overwrites the target with an empty secret before reading.
 */
export function readWindowsCliCredential(
  architecture: NodeJS.Architecture,
): Uint8Array | undefined {
  // CREDENTIALW offsets and the pointers below are 64-bit.
  if (architecture !== "x64" && architecture !== "arm64") {
    throw new Error(`no credential access on ${architecture}`);
  }
  const { DataType, load, open } = requireExternal("ffi-rs") as typeof import("ffi-rs");
  open({ library: "t3-advapi32", path: "advapi32.dll" });
  open({ library: "t3-kernel32", path: "kernel32.dll" });
  const copy = (into: Buffer, from: bigint) =>
    load({
      library: "t3-kernel32",
      funcName: "RtlMoveMemory",
      retType: DataType.Void,
      paramsType: [DataType.U8Array, DataType.BigInt, DataType.BigInt],
      paramsValue: [into, from, BigInt(into.length)],
    });
  const out = Buffer.alloc(8);
  const read = load({
    library: "t3-advapi32",
    funcName: "CredReadW",
    retType: DataType.I32,
    // CRED_TYPE_GENERIC
    paramsType: [DataType.WString, DataType.U32, DataType.U32, DataType.U8Array],
    paramsValue: ["gemini:antigravity", 1, 0, out],
    errno: true as const,
  });
  if (read.value === 0) {
    // ERROR_NOT_FOUND
    if (read.errnoCode === 1168) return undefined;
    throw new Error(`CredReadW failed with Windows error ${read.errnoCode}`);
  }
  const credential = out.readBigUInt64LE();
  try {
    // CredentialBlobSize is a DWORD at 32 and CredentialBlob a pointer at 40.
    const header = Buffer.alloc(48);
    copy(header, credential);
    const size = header.readUInt32LE(32);
    if (size === 0) return undefined;
    const blob = Buffer.alloc(size);
    copy(blob, header.readBigUInt64LE(40));
    return blob;
  } finally {
    load({
      library: "t3-advapi32",
      funcName: "CredFree",
      retType: DataType.Void,
      paramsType: [DataType.BigInt],
      paramsValue: [credential],
    });
  }
}

const MACOS_SECURITY_PATH = "/usr/bin/security";
const MACOS_SECURITY_ARGS = [
  "find-generic-password",
  "-s",
  "gemini",
  "-a",
  "antigravity",
  "-w",
] as const;
const MACOS_SECURITY_TIMEOUT_MS = 5_000;
const MACOS_SECURITY_MAX_BUFFER = 256 * 1024;
const MACOS_ERR_SEC_ITEM_NOT_FOUND = 44;

type MacosSecurityRunner = (
  file: string,
  args: ReadonlyArray<string>,
  options: { readonly encoding: "utf8"; readonly timeout: number; readonly maxBuffer: number },
) => Promise<string>;

const defaultMacosSecurityRunner: MacosSecurityRunner = (file, args, options) =>
  new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(file, args, options, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });

export function decodeMacosSecurityOutput(stdout: string): string | undefined {
  const raw = stdout.replace(/\r?\n$/, "");
  if (raw.length === 0) return undefined;
  if (raw.startsWith("go-keyring-base64:") || raw.startsWith("go-keyring-encoded:")) {
    return decodeGoKeyringSecret(Buffer.from(raw, "utf8"));
  }
  if (/^(?:[0-9a-fA-F]{2})+$/.test(raw)) {
    return decodeGoKeyringSecret(Buffer.from(raw, "hex"));
  }
  return raw;
}

export async function readMacosCliCredential(
  runSecurity: MacosSecurityRunner = defaultMacosSecurityRunner,
): Promise<string | undefined> {
  try {
    const stdout = await runSecurity(MACOS_SECURITY_PATH, MACOS_SECURITY_ARGS, {
      encoding: "utf8",
      timeout: MACOS_SECURITY_TIMEOUT_MS,
      maxBuffer: MACOS_SECURITY_MAX_BUFFER,
    });
    return decodeMacosSecurityOutput(stdout);
  } catch (error) {
    const err =
      typeof error === "object" && error !== null
        ? (error as {
            readonly code?: unknown;
            readonly signal?: unknown;
            readonly killed?: unknown;
          })
        : undefined;
    if (err?.code === MACOS_ERR_SEC_ITEM_NOT_FOUND && !err.killed && err.signal == null) {
      return undefined;
    }
    throw error;
  }
}

const inFlightKeyringReads = new Map<string, Promise<string | undefined>>();

export function readCliKeyringSecretOnce(
  key: string,
  loader: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const existing = inFlightKeyringReads.get(key);
  if (existing) return existing;
  const pending = new Promise<string | undefined>((resolve) => {
    resolve(loader());
  }).finally(() => {
    if (inFlightKeyringReads.get(key) === pending) {
      inFlightKeyringReads.delete(key);
    }
  });
  inFlightKeyringReads.set(key, pending);
  return pending;
}

export const readCliKeyringSecret = (
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
) =>
  Effect.tryPromise({
    try: () =>
      readCliKeyringSecretOnce(`${platform}:${architecture}`, async () => {
        if (platform === "darwin") {
          return await readMacosCliCredential();
        }
        const secret =
          platform === "win32"
            ? readWindowsCliCredential(architecture)
            : await new (
                requireExternal("@napi-rs/keyring") as typeof import("@napi-rs/keyring")
              ).AsyncEntry("gemini", "antigravity").getSecret();
        return secret ? decodeGoKeyringSecret(secret) : undefined;
      }),
    catch: (cause) => new AntigravityKeyringError({ cause }),
  });
