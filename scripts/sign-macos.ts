// oxlint-disable-next-line effecttsgo/node-builtin-import -- electron-builder custom sign hook runs standalone without an Effect runtime.
import * as NodeChildProcess from "node:child_process";

import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

const CODESIGN_INSPECT_TIMEOUT_MS = 15_000;

export default async function sign(options: SignOptions): Promise<void> {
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
  await signApplication({ ...options, batchCodesignCalls: true });
}
