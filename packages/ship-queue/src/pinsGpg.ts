// oxlint-disable effecttsgo/node-builtin-import -- Isolated GPG signature verification against pinned vendor key fingerprints for sq_pins.json.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { PinKeySet } from "./pins.ts";

const BAD_GPG_STATUSES = new Set([
  "BADSIG",
  "ERRSIG",
  "NO_PUBKEY",
  "EXPSIG",
  "EXPKEYSIG",
  "REVKEYSIG",
]);

function runGpg(
  home: string,
  args: ReadonlyArray<string>,
): NodeChildProcess.SpawnSyncReturns<string> {
  const res = NodeChildProcess.spawnSync(
    "gpg",
    ["--homedir", home, "--batch", "--no-autostart", "--no-tty", ...args],
    { encoding: "utf8", timeout: 120_000 },
  );
  if (res.error) {
    throw new Error(`gpg is required to check vendor signatures: ${res.error.message}`);
  }
  return res;
}

function primaryKeyFingerprints(home: string, keyFile: string): ReadonlyArray<string> {
  const shown = runGpg(home, ["--with-colons", "--show-keys", keyFile]);
  const out: string[] = [];
  let primary = false;
  for (const line of shown.stdout.split(/\r?\n/)) {
    const fields = line.split(":");
    if (fields[0] === "pub") primary = true;
    else if (fields[0] === "sub") primary = false;
    else if (fields[0] === "fpr" && primary && fields[9]) {
      out.push(fields[9].toUpperCase());
      primary = false;
    }
  }
  return out;
}

/** Verifies a detached vendor GPG signature in an isolated temporary GNUPGHOME against pinned primary fingerprints. */
export async function verifyGpgSignature(input: {
  readonly keyset: PinKeySet;
  readonly dataPath: string;
  readonly sigBytes: Buffer;
  readonly what: string;
  readonly fetchBytes: (url: string) => Promise<Buffer>;
}): Promise<string> {
  const { keyset, dataPath, sigBytes, what, fetchBytes } = input;
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-pins-gpg-"));
  try {
    NodeFS.chmodSync(home, 0o700);
    NodeFS.writeFileSync(NodePath.join(home, "common.conf"), "");
    for (const fpr of keyset.fingerprints) {
      const url = keyset.url.replaceAll("{fpr}", fpr);
      const keyFile = NodePath.join(home, `key-${fpr}.asc`);
      NodeFS.writeFileSync(keyFile, await fetchBytes(url));
      const found = primaryKeyFingerprints(home, keyFile);
      if (found.length !== 1 || found[0] !== fpr.toUpperCase()) {
        throw new Error(
          `${url} holds the key(s) ${found.join(",") || "none"}, not the pinned ${fpr}`,
        );
      }
      const imported = runGpg(home, ["--import", keyFile]);
      if (imported.status !== 0) {
        throw new Error(
          `gpg cannot import the pinned key ${fpr}: ${imported.stderr.trim().slice(0, 300)}`,
        );
      }
    }
    const sigPath = NodePath.join(home, "data.sig");
    NodeFS.writeFileSync(sigPath, sigBytes);
    const result = runGpg(home, ["--status-fd", "1", "--verify", sigPath, dataPath]);
    const lines = result.stdout.split(/\r?\n/);
    const signers = lines
      .filter((l) => l.startsWith("[GNUPG:] VALIDSIG "))
      .map((l) => l.trim().split(/\s+/).at(-1)?.toUpperCase() ?? "")
      .filter(Boolean);
    const bad = lines.filter((l) => {
      const parts = l.trim().split(/\s+/);
      return parts[1] !== undefined && BAD_GPG_STATUSES.has(parts[1]);
    });
    const pinned = new Set(keyset.fingerprints.map((f) => f.toUpperCase()));
    const allPinned = signers.length > 0 && signers.every((s) => pinned.has(s));
    if (result.status !== 0 || bad.length > 0 || !allPinned) {
      const why =
        bad.join("; ") ||
        (signers.length > 0
          ? `signed by ${signers.join(",")}, not a pinned key`
          : "no good signature");
      throw new Error(`${what}: the vendor's signature does not verify (${why})`);
    }
    return signers[0]!;
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}
