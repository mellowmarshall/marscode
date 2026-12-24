// oxlint-disable effecttsgo/node-builtin-import -- Standalone `marscode-host-guard` CLI entry point dispatching all host guards.
import * as NodeFS from "node:fs";
import { resolveGuardSocketPath } from "@t3tools/guard-protocol/client";

import { checkArgvSecrets } from "./argvGuard.ts";
import { cloudCliGuardName, decideCloudCli } from "./cloudCliGuard.ts";
import { runGhSubcommand } from "./ghRun.ts";
import { runPreToolUseHook } from "./hook.ts";
import { enforceDirectGuard, REFUSED_EXIT_CODE } from "./hookEnforce.ts";
import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";
import { decideInstallTokens, extractPackageScript } from "./installGuard.ts";
import {
  createOverrideState,
  overrideHint,
  ownerAllowed,
  recordRefusal,
  requestOverrideGrant,
  type OverrideRuntime,
} from "./override.ts";
import { decidePortsCheck, runPortsSessionHook } from "./portsGuard.ts";
import { defaultProcFs, readProcStat, type ProcFsReader } from "./procFs.ts";
import { resolveCallerIdentity } from "./procIdentity.ts";
import { resolveT3ServerPid, resolveT3ThreadId } from "./t3ServerTrust.ts";
import type { GuardVerdict } from "./pushGuard.ts";
import { decideReleaseGuard } from "./releaseGuard.ts";
import { checkShimDepth } from "./shimDepth.ts";
import { decideTreeGuard, type TreeGuardKind } from "./treeGuard.ts";

const HOST_GUARDS_VERSION = "1.0.0";
/** Probed by the hygiene receipt (`text-guard` layer, PLAYBOOK §16.8). */
const CAPABILITIES = ["git-guard", "gh-guard", "gh-attribution", "text-guard"] as const;

export interface CliIo {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin?: string | undefined;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly procFs?: ProcFsReader | undefined;
  /** Programmatic DI for tests only; production `bin.ts` never sets these. */
  readonly configPath?: string | undefined;
  readonly socketPath?: string | undefined;
  readonly allowTestOverride?: boolean | undefined;
  readonly allowEnvThreadId?: boolean | undefined;
  readonly testMode?: boolean | undefined;
  readonly now?: (() => Date) | undefined;
}

function readStdinSync(): string {
  try {
    return NodeFS.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function splitCwdAndRest(
  args: ReadonlyArray<string>,
  fallbackCwd: string,
): {
  readonly cwd: string;
  readonly rest: ReadonlyArray<string>;
} {
  let cwd = fallbackCwd;
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a === "--cwd" && i + 1 < args.length) {
      cwd = args[i + 1]!;
      i += 1;
      continue;
    }
    if (a.startsWith("--cwd=")) {
      cwd = a.slice("--cwd=".length);
      continue;
    }
    out.push(a);
  }
  return { cwd, rest: out };
}

async function enforceVerdict(
  guard: string,
  command: ReadonlyArray<string>,
  cwd: string,
  verdict: GuardVerdict,
  runtime: OverrideRuntime,
): Promise<number> {
  const state = createOverrideState();
  const ok = await requestOverrideGrant(
    {
      guard,
      command,
      cwd,
      refusal: verdict.reason,
      allowBlocking: true,
      repo: verdict.repo,
      target: verdict.target,
      noOwnerModal: verdict.noOwnerModal,
    },
    runtime,
    state,
  );
  if (ok) return 0;
  recordRefusal({ guard, command, cwd, refusal: verdict.reason }, runtime, state);
  runtime.writeErr?.(
    `${verdict.reason}\n${overrideHint(cwd, runtime, state, { noOwnerModal: verdict.noOwnerModal })}`,
  );
  return REFUSED_EXIT_CODE;
}

function runSelfCheck(config: HostGuardsConfig, io: CliIo, jsonMode: boolean): number {
  const procFs = io.procFs ?? defaultProcFs;
  const socketPath =
    io.socketPath !== undefined
      ? io.socketPath || null
      : resolveGuardSocketPath(io.env, { allowTestOverride: io.allowTestOverride === true });
  const serverPid = resolveT3ServerPid({
    procFs,
    socketPath: socketPath ?? undefined,
  });
  const threadId = resolveT3ThreadId(io.env, {
    procFs,
    socketPath: socketPath ?? undefined,
    allowEnvThreadId: io.allowEnvThreadId,
  });
  const identity = resolveCallerIdentity({
    env: io.env,
    testMode: io.testMode,
    procFs,
    t3ServerPid: serverPid,
  });
  const gitOk = NodeFS.existsSync(config.realGit);
  const ghOk = NodeFS.existsSync(config.realGh);
  const depthProbe = checkShimDepth("self-check", config.realGit, io.env);

  const report = {
    ok: gitOk && depthProbe.ok,
    version: HOST_GUARDS_VERSION,
    runtime: "node",
    pythonRequired: false,
    configPath: config.configPath,
    configExists: NodeFS.existsSync(config.configPath),
    orgs: config.orgs,
    sourceRoot: config.sourceRoot,
    dataRoot: config.dataRoot,
    stateDir: config.stateDir,
    realGit: { path: config.realGit, exists: gitOk },
    realGh: { path: config.realGh, exists: ghOk },
    guardSocket: socketPath,
    serverPid,
    threadId: threadId || null,
    caller: identity,
    shimDepthOk: depthProbe.ok,
  };

  if (jsonMode) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    io.out(
      [
        `marscode-host-guard ${HOST_GUARDS_VERSION} (native TypeScript, zero Python runtime)`,
        `  config: ${config.configPath} (${report.configExists ? "loaded" : "defaults"})`,
        `  orgs: ${config.orgs.join(", ") || "(none configured)"}`,
        `  sourceRoot: ${config.sourceRoot}`,
        `  dataRoot: ${config.dataRoot}`,
        `  realGit: ${config.realGit} (${gitOk ? "ok" : "MISSING"})`,
        `  realGh: ${config.realGh} (${ghOk ? "ok" : "missing"})`,
        `  guardSocket: ${socketPath ?? "not active"}`,
        `  serverPid: ${serverPid ?? "none"}`,
      ].join("\n"),
    );
  }
  return report.ok ? 0 : 1;
}

function parseFlagValue(
  args: ReadonlyArray<string>,
  flag: string,
  index: number,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  if (index + 1 >= args.length) return { ok: false, error: `${flag} requires a value` };
  const val = args[index + 1]!;
  if (!val || val.startsWith("--")) {
    return { ok: false, error: `${flag} requires a non-empty value` };
  }
  return { ok: true, value: val };
}

function parseTreeCheckArgs(
  args: ReadonlyArray<string>,
  fallbackCwd: string,
):
  | {
      readonly ok: true;
      readonly kind?: TreeGuardKind | undefined;
      readonly script?: string | undefined;
      readonly cwd: string;
      readonly skipCaller: boolean;
      readonly commandArgs: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly error: string } {
  let kind: TreeGuardKind | undefined;
  let script: string | undefined;
  let cwd = fallbackCwd;
  let skipCaller = false;
  let commandArgs: ReadonlyArray<string> = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      commandArgs = args.slice(i + 1);
      break;
    }
    if (a === "--kind") {
      const parsed = parseFlagValue(args, "--kind", i);
      if (!parsed.ok) return parsed;
      const val = parsed.value;
      if (val !== "test" && val !== "gate" && val !== "auto" && val !== "push") {
        return {
          ok: false,
          error: `invalid --kind '${val}' (expected test, gate, auto, or push)`,
        };
      }
      kind = val;
      i += 1;
      continue;
    }
    if (a === "--script") {
      const parsed = parseFlagValue(args, "--script", i);
      if (!parsed.ok) return parsed;
      script = parsed.value;
      i += 1;
      continue;
    }
    if (a === "--cwd") {
      const parsed = parseFlagValue(args, "--cwd", i);
      if (!parsed.ok) return parsed;
      cwd = parsed.value;
      i += 1;
      continue;
    }
    if (a === "--skip-caller") {
      skipCaller = true;
      continue;
    }
    if (a.startsWith("-")) {
      return { ok: false, error: `unknown flag '${a}'` };
    }
    commandArgs = args.slice(i);
    break;
  }
  if (kind === undefined && script === undefined) {
    return { ok: false, error: "tree-check requires --kind or --script" };
  }
  if (!NodeFS.existsSync(cwd)) {
    return { ok: false, error: `--cwd does not exist: ${cwd}` };
  }
  return { ok: true, kind, script, cwd, skipCaller, commandArgs };
}

function usageText(): string {
  return [
    "usage: marscode-host-guard <command> [args...]",
    "commands:",
    "  git-check [--cwd DIR] [--] <git-args...>",
    "  gh-check [--cwd DIR] [--] <gh-args...>",
    "  gh-run [--cwd DIR] [--real-gh PATH] [--] <gh-args...>",
    "  install-check [--cwd DIR] [--with-tree] [--] <cmd...>",
    "  tree-check [--kind test|gate|auto|push] [--script NAME] [--cwd DIR] [--skip-caller] [--] <args...> (--skip-caller requires direct invocation, not a forked subshell)",
    "  ports-check [--cwd DIR] [--] <cmd...>",
    "  ports-session <claude|grok|codex>",
    "  release-check [--cwd DIR] [--] <eas-args...>",
    "  cloud-check [--cwd DIR] [--] <cmd...>",
    "  argv-check [--cwd DIR] [--] <cmd...>",
    "  hook",
    "  override <guard> <refusal> [--cwd DIR] [--] <cmd...>",
    "  owner-check <action> [--cwd DIR] [--] [cmd...]",
    "  hint [--cwd DIR]",
    "  self-check [--json]",
    "  capabilities",
    "  version",
  ].join("\n");
}

export async function runHostGuardCli(argv: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const [sub, ...args] = argv;
  const entryParentPid =
    io.procFs !== undefined
      ? (readProcStat(io.procFs.selfPid(), io.procFs).ppid ?? process.ppid)
      : process.ppid;
  if (!sub || sub === "--help" || sub === "-h") {
    io.out(usageText());
    return 0;
  }
  if (sub === "version" || sub === "--version" || sub === "-v") {
    io.out(HOST_GUARDS_VERSION);
    return 0;
  }
  if (sub === "capabilities") {
    io.out(CAPABILITIES.join("\n"));
    return 0;
  }

  const config = loadHostConfig({
    configPath: io.configPath,
  });
  const runtime: OverrideRuntime = {
    config,
    env: io.env,
    procFs: io.procFs,
    now: io.now,
    writeErr: io.err,
    socketPath: io.socketPath,
    allowTestOverride: io.allowTestOverride === true,
    allowEnvThreadId: io.allowEnvThreadId === true,
    testMode: io.testMode === true,
  };

  if (sub === "self-check") {
    return runSelfCheck(config, io, args.includes("--json"));
  }

  if (sub === "hint") {
    const { cwd } = splitCwdAndRest(args, io.cwd);
    io.out(overrideHint(cwd, runtime));
    return 0;
  }

  if (sub === "hook") {
    const stdin = io.stdin ?? readStdinSync();
    return runPreToolUseHook(stdin, io.cwd, runtime);
  }

  if (sub === "ports-session") {
    const agent = args[0] ?? "";
    if (!agent || !["claude", "grok", "codex"].includes(agent)) {
      io.err("usage: marscode-host-guard ports-session <claude|grok|codex>");
      return 64;
    }
    const stdin = io.stdin ?? readStdinSync();
    const res = runPortsSessionHook({ agent, stdinText: stdin, cwd: io.cwd, env: io.env });
    if (res.stdout) io.out(res.stdout.replace(/\n$/, ""));
    return res.exitCode;
  }

  if (sub === "git-check" || sub === "git") {
    const { cwd, rest } = splitCwdAndRest(args, io.cwd);
    return enforceDirectGuard("git", rest, cwd, runtime);
  }

  if (sub === "gh-check" || sub === "gh") {
    const { cwd, rest } = splitCwdAndRest(args, io.cwd);
    return enforceDirectGuard("gh", rest, cwd, runtime);
  }

  if (sub === "gh-run") {
    return runGhSubcommand(args, config, runtime, io);
  }

  if (sub === "argv-check") {
    const { cwd, rest } = splitCwdAndRest(args, io.cwd);
    const decision = checkArgvSecrets(rest);
    if (decision.verdict === "allow") return 0;
    return enforceVerdict("argv", rest, cwd, decision, runtime);
  }

  if (sub === "install-check") {
    let withTree = false;
    const filtered: string[] = [];
    for (const a of args) {
      if (a === "--with-tree") {
        withTree = true;
      } else {
        filtered.push(a);
      }
    }
    const { cwd, rest } = splitCwdAndRest(filtered, io.cwd);
    const decision = decideInstallTokens(rest, cwd, config);
    if (decision.verdict === "deny") {
      return enforceVerdict("home-dev-install", rest, cwd, decision, runtime);
    }
    if (withTree && rest.length > 0) {
      const pkg = extractPackageScript(rest[0]!, rest.slice(1), cwd);
      if (pkg.script) {
        const treeVerdict = decideTreeGuard(
          { script: pkg.script, cwd: pkg.directory, runPid: entryParentPid },
          config,
          io.env,
          io.procFs,
        );
        if (treeVerdict.verdict === "deny") {
          return enforceVerdict("tree-guard", rest, pkg.directory, treeVerdict, runtime);
        }
      }
    }
    return 0;
  }

  if (sub === "tree-check") {
    const parsed = parseTreeCheckArgs(args, io.cwd);
    if (!parsed.ok) {
      io.err(`marscode-host-guard: ${parsed.error}`);
      return 64;
    }
    const decision = decideTreeGuard(
      {
        kind: parsed.kind,
        script: parsed.script,
        args: parsed.commandArgs,
        cwd: parsed.cwd,
        skipCaller: parsed.skipCaller,
        runPid: entryParentPid,
      },
      config,
      io.env,
      io.procFs,
    );
    if (decision.verdict === "allow") return 0;
    const cmd =
      parsed.commandArgs.length > 0
        ? parsed.commandArgs
        : [parsed.script || parsed.kind || "tree-check"];
    return enforceVerdict("tree-guard", cmd, parsed.cwd, decision, runtime);
  }

  if (sub === "ports-check") {
    const { cwd, rest } = splitCwdAndRest(args, io.cwd);
    const decision = decidePortsCheck(rest, cwd);
    if (decision.verdict === "allow") return 0;
    return enforceVerdict("ports-guard", rest, cwd, decision, runtime);
  }

  if (sub === "release-check") {
    const { cwd, rest } = splitCwdAndRest(args, io.cwd);
    const decision = decideReleaseGuard(rest, cwd, config, io.procFs);
    if (decision.verdict === "allow") return 0;
    return enforceVerdict("release-guard", ["eas", ...rest], cwd, decision, runtime);
  }

  if (sub === "cloud-check") {
    const { cwd, rest } = splitCwdAndRest(args, io.cwd);
    const argvDecision = checkArgvSecrets(rest);
    if (argvDecision.verdict === "deny") {
      return enforceVerdict("argv", rest, cwd, argvDecision, runtime);
    }
    const decision = decideCloudCli(rest, cwd, config, io.procFs, io.env);
    if (decision.verdict === "allow") return 0;
    return enforceVerdict(cloudCliGuardName(rest[0] ?? ""), rest, cwd, decision, runtime);
  }

  if (sub === "override") {
    const { cwd, rest } = splitCwdAndRest(args, io.cwd);
    const guard = rest[0] ?? "";
    const refusal = rest[1] ?? "";
    const cmd = rest.slice(2);
    if (!guard || !refusal) {
      io.err("usage: marscode-host-guard override <guard> <refusal> [--cwd DIR] [--] <cmd...>");
      return 64;
    }
    const state = createOverrideState();
    const ok = await requestOverrideGrant(
      { guard, command: cmd.length > 0 ? cmd : [guard], cwd, refusal, allowBlocking: true },
      runtime,
      state,
    );
    if (ok) return 0;
    recordRefusal({ guard, command: cmd.length > 0 ? cmd : [guard], cwd, refusal }, runtime, state);
    io.err(overrideHint(cwd, runtime, state));
    return 1;
  }

  if (sub === "owner-check") {
    const { cwd, rest } = splitCwdAndRest(args, io.cwd);
    const action = rest[0] ?? "";
    if (!action) {
      io.err("usage: marscode-host-guard owner-check <action> [--cwd DIR] [--] [cmd...]");
      return 64;
    }
    const cmd = rest.slice(1);
    const ok = await ownerAllowed(action, cwd, runtime, {
      command: cmd.length > 0 ? cmd : [action],
    });
    return ok ? 0 : REFUSED_EXIT_CODE;
  }

  io.err(`marscode-host-guard: unknown subcommand '${sub}'\n${usageText()}`);
  return 64;
}
