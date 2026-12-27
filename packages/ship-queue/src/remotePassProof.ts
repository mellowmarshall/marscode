import { shellSingleQuote } from "@t3tools/ssh/command";

import { loadCiHostsManifest } from "./ciHosts.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { buildHostProbeScript, parseProbeOutput } from "./hostProbe.ts";
import { stripHostMetaProbeKeys } from "./hostPrefixPolicy.ts";

export const REMOTE_PASS_PROBE_SENTINEL = "---SQ-REMOTE-PASS-PROOF---";
export const REMOTE_PASS_TOOLS_SENTINEL = "---SQ-REMOTE-TOOLS---";

export interface RemotePassProof {
  readonly head: string;
  readonly clean: boolean;
  readonly tools: Readonly<Record<string, string>>;
}

export function needsRemotePassProof(
  decl: ShipDeclaration,
  options: { readonly includeResubmitCi?: boolean | undefined } = {},
): { readonly needsPassRecordProof: boolean; readonly needsResubmitCiProof: boolean } {
  const needsPassRecordProof = options.includeResubmitCi
    ? decl.passStages.includes("ci")
    : decl.passStages.length > 0;
  const needsResubmitCiProof =
    Boolean(options.includeResubmitCi) &&
    !decl.passStages.includes("ci") &&
    decl.ci.trim() !== "" &&
    decl.ci.trim() !== "pre-push";
  return { needsPassRecordProof, needsResubmitCiProof };
}

export function remotePassProbeScriptFor(
  decl: ShipDeclaration,
  options: {
    readonly manifestPath?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly includeResubmitCi?: boolean | undefined;
  } = {},
): string | undefined {
  const { needsPassRecordProof, needsResubmitCiProof } = needsRemotePassProof(decl, options);
  if (!needsPassRecordProof && !needsResubmitCiProof) return undefined;
  if (needsPassRecordProof) {
    const loaded = loadCiHostsManifest({
      overridePath: options.manifestPath,
      env: options.env,
    });
    if (!loaded.ok || !loaded.manifest) return undefined;
    return buildHostProbeScript(loaded.manifest);
  }
  return ":";
}

/** Builds the remote script that verifies pinned HEAD, clean working tree, and probed tool versions. */
export function buildRemotePassProofScript(input: {
  readonly setup: string;
  readonly worktree: string;
  readonly excludes: ReadonlyArray<string>;
  readonly probeScript: string;
}): string {
  const q = shellSingleQuote;
  const specs = [":(top)", ...input.excludes.map((p) => `:(top,exclude,literal)${p}`)];
  const quotedSpecs = specs.map(q).join(" ");
  return [
    input.setup,
    "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX",
    "export GIT_TERMINAL_PROMPT=0",
    `_sq_wt=${q(input.worktree)}`,
    `printf '%s\\n' ${q(REMOTE_PASS_PROBE_SENTINEL)}`,
    '_sq_head=$(git -C "$_sq_wt" rev-parse HEAD 2>/dev/null) || _sq_head=""',
    'printf "__sq_head\\t%s\\n" "$_sq_head"',
    `if _sq_st=$(git -C "$_sq_wt" status --porcelain --untracked-files=all -- ${quotedSpecs} 2>/dev/null) && [ -z "$_sq_st" ]; then printf "__sq_clean\\t1\\n"; else printf "__sq_clean\\t0\\n"; fi`,
    `printf '%s\\n' ${q(REMOTE_PASS_TOOLS_SENTINEL)}`,
    `(\n${input.probeScript}\n)`,
  ].join("\n");
}

/** Parses `buildRemotePassProofScript` stdout; returns `undefined` if no proof sentinel was emitted. */
export function parseRemotePassProof(stdout: string): RemotePassProof | undefined {
  const lines = stdout.split(/\r?\n/);
  const start = lines.indexOf(REMOTE_PASS_PROBE_SENTINEL);
  if (start < 0) return undefined;
  const toolsMarker = lines.indexOf(REMOTE_PASS_TOOLS_SENTINEL, start + 1);
  const metaLines = toolsMarker >= 0 ? lines.slice(start + 1, toolsMarker) : lines.slice(start + 1);
  const toolsLines = toolsMarker >= 0 ? lines.slice(toolsMarker + 1) : [];

  let head = "";
  let clean = false;
  for (const line of metaLines) {
    if (line.startsWith("__sq_head\t")) head = line.slice("__sq_head\t".length).trim();
    else if (line.startsWith("__sq_clean\t"))
      clean = line.slice("__sq_clean\t".length).trim() === "1";
  }

  return {
    head,
    clean,
    tools: stripHostMetaProbeKeys(parseProbeOutput(toolsLines.join("\n"))),
  };
}
