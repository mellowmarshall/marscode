// @effect-diagnostics nodeBuiltinImport:off - Direct guard enforcement and refusal/override dispatch shared by CLI shims and PreToolUse hooks.
import { resolveGuardSocketPath } from "@t3tools/guard-protocol/client";
import { decideGhText } from "./ghTextGuard.ts";
import { decideGit } from "./gitGuard.ts";
import { decideGh } from "./mergeGuard.ts";
import {
  createOverrideState,
  overrideHint,
  parseOverrideReason,
  peekPreapprovedGrant,
  recordRefusal,
  requestOverrideGrant,
  type OverrideRuntime,
  type OverrideState,
} from "./override.ts";
import { defaultProcFs } from "./procFs.ts";
import { resolveCallerIdentity } from "./procIdentity.ts";
import type { GuardVerdict } from "./pushGuard.ts";
import { isQueueWorkerInAncestry, resolveT3ServerPid, resolveT3ThreadId } from "./t3ServerTrust.ts";

export const REFUSED_EXIT_CODE = 2;

export async function handleRefusal(
  input: {
    readonly guard: string;
    readonly command: ReadonlyArray<string>;
    readonly cwd: string;
    readonly reason: string;
    readonly allowBlocking: boolean;
    readonly deferToPathShim?: boolean | undefined;
    readonly repo?: string | undefined;
    readonly target?: string | undefined;
    readonly noOwnerModal?: boolean | undefined;
  },
  runtime: OverrideRuntime,
  state: OverrideState,
): Promise<boolean> {
  const env = runtime.env ?? process.env;
  const procFs = runtime.procFs ?? defaultProcFs;
  const writeErr = runtime.writeErr ?? ((s: string) => process.stderr.write(`${s}\n`));

  if (input.deferToPathShim && !input.noOwnerModal) {
    const preapproved = await peekPreapprovedGrant(
      {
        guard: input.guard,
        command: input.command,
        cwd: input.cwd,
        repo: input.repo,
        target: input.target,
      },
      runtime,
    );
    if (preapproved) return true;
    const sock =
      runtime.socketPath !== undefined
        ? runtime.socketPath || null
        : resolveGuardSocketPath(env, { allowTestOverride: runtime.allowTestOverride === true });
    const identity = resolveCallerIdentity({
      env,
      testMode: runtime.testMode,
      procFs,
      t3ServerPid: resolveT3ServerPid({ procFs, socketPath: sock ?? undefined }),
    });
    if (!identity.isAgent && parseOverrideReason(env) !== null) {
      return true;
    }
    if (parseOverrideReason(env) !== null && sock !== null) {
      const threadId = resolveT3ThreadId(env, {
        procFs,
        socketPath: sock,
        allowEnvThreadId: runtime.allowEnvThreadId,
      });
      if (!threadId) return true;
    }
  }

  const granted = await requestOverrideGrant(
    {
      guard: input.guard,
      command: input.command,
      cwd: input.cwd,
      refusal: input.reason,
      allowBlocking: input.allowBlocking,
      repo: input.repo,
      target: input.target,
      noOwnerModal: input.noOwnerModal,
    },
    runtime,
    state,
  );
  if (granted) return true;

  recordRefusal(
    { guard: input.guard, command: input.command, cwd: input.cwd, refusal: input.reason },
    runtime,
    state,
  );
  writeErr(
    `${input.reason}\n${overrideHint(input.cwd, runtime, state, { noOwnerModal: input.noOwnerModal })}`,
  );
  return false;
}

export async function enforceDirectGuard(
  tool: "git" | "gh",
  args: ReadonlyArray<string>,
  cwd: string,
  runtime: OverrideRuntime,
  options?: {
    readonly fromHook?: boolean | undefined;
    readonly bypassesPathShim?: boolean | undefined;
    readonly readStdin?: (() => string) | undefined;
  },
): Promise<number> {
  const env = runtime.env ?? process.env;
  const procFs = runtime.procFs ?? defaultProcFs;
  const fromHook = options?.fromHook === true;

  if (
    tool === "git" &&
    !fromHook &&
    isQueueWorkerInAncestry(runtime.config.queueRoot, undefined, procFs)
  ) {
    return 0;
  }

  const ruleVerdict: GuardVerdict =
    tool === "git"
      ? decideGit(args, env, cwd, runtime.config, { procFs })
      : decideGh(args, cwd, runtime.config, { procFs, env });
  const verdict =
    tool === "gh" && ruleVerdict.verdict === "allow"
      ? decideGhText(args, cwd, runtime.config, {
          env,
          readStdin: options?.readStdin,
          testMode: runtime.testMode,
        })
      : ruleVerdict;
  if (verdict.verdict === "allow") return 0;

  const state = createOverrideState();
  const ok = await handleRefusal(
    {
      guard: tool,
      command: [tool, ...args],
      cwd,
      reason: verdict.reason,
      allowBlocking: !fromHook,
      deferToPathShim: fromHook && !options?.bypassesPathShim,
      repo: verdict.repo,
      target: verdict.target,
      noOwnerModal: verdict.noOwnerModal,
    },
    runtime,
    state,
  );
  return ok ? 0 : REFUSED_EXIT_CODE;
}
