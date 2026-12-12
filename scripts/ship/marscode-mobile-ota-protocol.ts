// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone Expo Updates v1 code-signing and envelope protocol runs without Effect/node_modules.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const OTA_RUNTIMES_DIR = "runtimes";
export const OTA_ASSETS_DIR = "assets";
export const OTA_CURRENT_FILENAME = "current.json";
export const OTA_SIGNATURE_ALGORITHM = "rsa-v1_5-sha256";
export const OTA_CODE_SIGNING_EKU_OID = "1.3.6.1.5.5.7.3.3";
export const OTA_FINGERPRINT_PATTERN = /^[a-f0-9]{16,128}$/i;
export const OTA_ASSET_FILENAME_PATTERN = /^[a-f0-9]{64}(?:\.[a-z0-9]{1,16})?$/i;

const SAFE_KEY_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const OID_KEY_USAGE_DER = Buffer.from([0x55, 0x1d, 0x0f]);

const ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".bundle": "application/javascript",
  ".gif": "image/gif",
  ".hbc": "application/javascript",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript",
  ".json": "application/json",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".wav": "audio/wav",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
};

export interface PublishedOtaEnvelope {
  readonly id: string;
  readonly createdAt: string;
  readonly runtimeVersion: string;
  readonly channel: string;
  readonly sha: string;
  readonly version: string;
  readonly signatureHeader: string;
  readonly manifestBody: string;
  readonly assetFiles: ReadonlyArray<string>;
}

interface DerElement {
  readonly tag: number;
  readonly content: Buffer;
  readonly nextOffset: number;
}

function readDerElement(buf: Buffer, offset: number): DerElement | null {
  if (offset + 2 > buf.length) return null;
  const tag = buf[offset]!;
  const lenByte = buf[offset + 1]!;
  let len = 0;
  let contentStart = offset + 2;
  if ((lenByte & 0x80) === 0) {
    len = lenByte;
  } else {
    const numBytes = lenByte & 0x7f;
    if (numBytes < 1 || numBytes > 4 || contentStart + numBytes > buf.length) return null;
    for (let i = 0; i < numBytes; i += 1) {
      len = (len << 8) | buf[contentStart + i]!;
    }
    contentStart += numBytes;
  }
  const nextOffset = contentStart + len;
  if (len < 0 || nextOffset > buf.length) return null;
  return { tag, content: buf.subarray(contentStart, nextOffset), nextOffset };
}

export function certificateHasDigitalSignatureKeyUsage(certDer: Buffer): boolean {
  const outer = readDerElement(certDer, 0);
  if (!outer || outer.tag !== 0x30) return false;
  const tbs = readDerElement(outer.content, 0);
  if (!tbs || tbs.tag !== 0x30) return false;

  let offset = 0;
  let extensionsWrapper: DerElement | null = null;
  while (offset < tbs.content.length) {
    const field = readDerElement(tbs.content, offset);
    if (!field) return false;
    if (field.tag === 0xa3) {
      extensionsWrapper = field;
      break;
    }
    offset = field.nextOffset;
  }
  if (!extensionsWrapper) return false;

  const extSeq = readDerElement(extensionsWrapper.content, 0);
  if (!extSeq || extSeq.tag !== 0x30) return false;

  let extOffset = 0;
  while (extOffset < extSeq.content.length) {
    const ext = readDerElement(extSeq.content, extOffset);
    if (!ext || ext.tag !== 0x30) return false;
    const oid = readDerElement(ext.content, 0);
    if (oid && oid.tag === 0x06 && oid.content.equals(OID_KEY_USAGE_DER)) {
      let innerOffset = oid.nextOffset;
      let val = readDerElement(ext.content, innerOffset);
      if (val && val.tag === 0x01) {
        innerOffset = val.nextOffset;
        val = readDerElement(ext.content, innerOffset);
      }
      if (!val || val.tag !== 0x04) return false;
      const bitString = readDerElement(val.content, 0);
      if (!bitString || bitString.tag !== 0x03 || bitString.content.length < 2) return false;
      const unusedBits = bitString.content[0]!;
      if (unusedBits > 7) return false;
      return (bitString.content[1]! & 0x80) !== 0;
    }
    extOffset = ext.nextOffset;
  }
  return false;
}

export function guessAssetContentType(fileExtensionOrPath: string): string {
  const ext = fileExtensionOrPath.startsWith(".")
    ? fileExtensionOrPath.toLowerCase()
    : NodePath.extname(fileExtensionOrPath).toLowerCase();
  return ASSET_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

export function computeBase64UrlSha256(bytes: Buffer): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("base64url");
}

export function computeHexSha256(bytes: Buffer): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

export function formatExpoSignatureHeader(signatureBase64: string, keyId: string): string {
  if (!SAFE_KEY_ID_PATTERN.test(keyId)) {
    throw new Error(`marscode-sync: invalid code signing keyId: ${JSON.stringify(keyId)}`);
  }
  return `sig="${signatureBase64}", keyid="${keyId}", alg="${OTA_SIGNATURE_ALGORITHM}"`;
}

export function signExpoManifestBytes(
  manifestBytes: Buffer,
  privateKeyPem: string,
  keyId: string,
): { readonly signature: string; readonly signatureHeader: string } {
  const signature = NodeCrypto.sign("RSA-SHA256", manifestBytes, privateKeyPem).toString("base64");
  return {
    signature,
    signatureHeader: formatExpoSignatureHeader(signature, keyId),
  };
}

export function parseExpoSignatureHeader(header: string): {
  readonly sig: string;
  readonly keyid: string;
  readonly alg: string;
} {
  const entries = new Map<string, string>();
  const matcher = /([a-z0-9_-]+)="([^"]*)"/gi;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(header)) !== null) {
    if (match[1] && match[2] !== undefined) {
      entries.set(match[1].toLowerCase(), match[2]);
    }
  }
  const sig = entries.get("sig");
  const keyid = entries.get("keyid");
  const alg = entries.get("alg");
  if (!sig || !keyid || !alg) {
    throw new Error(`marscode-sync: malformed expo-signature header: ${JSON.stringify(header)}`);
  }
  return { sig, keyid, alg };
}

export function verifyCodeSigningCertificate(
  certificatePem: string,
  nowMs = Date.now(),
): NodeCrypto.X509Certificate {
  const certificate = new NodeCrypto.X509Certificate(certificatePem);
  const validFromMs = certificate.validFromDate.getTime();
  const validToMs = certificate.validToDate.getTime();
  if (
    !Number.isFinite(validFromMs) ||
    !Number.isFinite(validToMs) ||
    nowMs < validFromMs ||
    nowMs > validToMs
  ) {
    throw new Error(
      `marscode-sync: codeSigningCertificate is outside its validity window (${certificate.validFrom} .. ${certificate.validTo})`,
    );
  }
  if (certificate.publicKey.asymmetricKeyType !== "rsa") {
    throw new Error(
      `marscode-sync: codeSigningCertificate must use an RSA key (got ${certificate.publicKey.asymmetricKeyType ?? "unknown"})`,
    );
  }
  if (certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey)) {
    throw new Error("marscode-sync: codeSigningCertificate must be self-signed");
  }
  if (!certificateHasDigitalSignatureKeyUsage(certificate.raw)) {
    throw new Error(
      "marscode-sync: codeSigningCertificate is missing X.509v3 Key Usage: Digital Signature",
    );
  }
  if (!certificate.keyUsage?.includes(OTA_CODE_SIGNING_EKU_OID)) {
    throw new Error(
      "marscode-sync: codeSigningCertificate is missing X.509v3 Extended Key Usage: Code Signing",
    );
  }
  return certificate;
}

export function verifyExpoManifestSignature(
  manifestBytes: Buffer,
  signatureHeader: string,
  certificatePem: string,
  expectedKeyId: string,
  nowMs = Date.now(),
): void {
  const parsed = parseExpoSignatureHeader(signatureHeader);
  if (parsed.keyid !== expectedKeyId) {
    throw new Error(
      `marscode-sync: expo-signature keyid mismatch (expected ${expectedKeyId}, got ${parsed.keyid})`,
    );
  }
  if (parsed.alg !== OTA_SIGNATURE_ALGORITHM) {
    throw new Error(
      `marscode-sync: expo-signature algorithm mismatch (expected ${OTA_SIGNATURE_ALGORITHM}, got ${parsed.alg})`,
    );
  }
  const certificate = verifyCodeSigningCertificate(certificatePem, nowMs);
  const valid = NodeCrypto.verify(
    "RSA-SHA256",
    manifestBytes,
    certificate.publicKey,
    Buffer.from(parsed.sig, "base64"),
  );
  if (!valid) {
    throw new Error(
      "marscode-sync: expo-signature verification failed against configured codeSigningCertificate",
    );
  }
}

export function readPublishedOtaEnvelope(filePath: string): PublishedOtaEnvelope | undefined {
  if (!NodeFS.existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(
      NodeFS.readFileSync(filePath, "utf8"),
    ) as Partial<PublishedOtaEnvelope> | null;
    if (
      parsed &&
      typeof parsed.id === "string" &&
      typeof parsed.createdAt === "string" &&
      typeof parsed.runtimeVersion === "string" &&
      typeof parsed.channel === "string" &&
      typeof parsed.sha === "string" &&
      typeof parsed.version === "string" &&
      typeof parsed.signatureHeader === "string" &&
      typeof parsed.manifestBody === "string" &&
      Array.isArray(parsed.assetFiles) &&
      parsed.assetFiles.every((entry) => typeof entry === "string")
    ) {
      return parsed as PublishedOtaEnvelope;
    }
  } catch {}
  return undefined;
}
