// oxlint-disable effecttsgo/node-builtin-import -- electron-builder custom sign hook runs standalone and osx-sign calls `ignore` synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

const CODESIGN_INSPECT_TIMEOUT_MS = 15_000;

const DATA_DIRECTORIES = [
  "/Contents/Resources/server-compile-cache/",
  "/Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets/",
];

// Thin and universal Mach-O magic numbers in either byte order.
const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachO(file: string): boolean {
  const descriptor = NodeFS.openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    return (
      NodeFS.readSync(descriptor, magic, 0, 4, 0) === 4 && MACH_O_MAGICS.has(magic.readUInt32BE())
    );
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

// osx-sign gives every binary-looking file its own timestamped signature. The app's signature
// already seals its resources, so hundreds of data files only cost about 35s per build.
function isSealedDataFile(file: string): boolean {
  return DATA_DIRECTORIES.some((directory) => file.includes(directory)) && !isMachO(file);
}

function buildIgnore(ignore: SignOptions["ignore"]): (file: string) => boolean {
  return (file) =>
    isSealedDataFile(file) ||
    (typeof ignore === "function"
      ? ignore(file)
      : [ignore ?? []].flat().some((pattern) => file.match(pattern) !== null));
}

export default async function sign(options: SignOptions): Promise<void> {
  const ignore = buildIgnore(options.ignore);
  const localIdentity = process.env.T3CODE_DESKTOP_MAC_LOCAL_SIGN_IDENTITY?.trim();
  if (localIdentity && options.identity === "-") {
    const localKeychain = process.env.T3CODE_DESKTOP_MAC_LOCAL_SIGN_KEYCHAIN?.trim();
    await signApplication({
      ...options,
      identity: localIdentity,
      identityValidation: false,
      ...(localKeychain ? { keychain: localKeychain } : {}),
      preAutoEntitlements: false,
      optionsForFile: () => ({
        hardenedRuntime: false,
        timestamp: "none",
      }),
      batchCodesignCalls: true,
      ignore,
    });
    const inspect = NodeChildProcess.spawnSync("codesign", ["-dv", "--verbose=2", options.app], {
      encoding: "utf8",
      timeout: CODESIGN_INSPECT_TIMEOUT_MS,
    });
    const details = `${inspect.stdout ?? ""}\n${inspect.stderr ?? ""}`;
    if (inspect.status !== 0 || /^Signature=adhoc$/m.test(details)) {
      throw new Error(`Local macOS signing verification failed for ${options.app}:\n${details}`);
    }
    return;
  }
  await signApplication({
    ...options,
    batchCodesignCalls: true,
    ignore,
  });
}
