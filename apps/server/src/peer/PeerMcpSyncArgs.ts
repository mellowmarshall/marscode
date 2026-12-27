import { hasPlaintextCredentialUri, PLAIN_ENV_REF } from "./PeerMcpSyncUrl.ts";

export const PLAIN_HEADER_REF =
  /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const AUTH_SCHEME_IN_ARG = /(?:^|:\s*)(?:Bearer|Basic|Token)\s+(\S+)/i;
const JSON_CREDENTIAL_PAIR = /["']([^"'\s]{1,64})["']\s*:\s*["']([^"']+)["']/g;
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SENSITIVE_CREDENTIAL_FLAG =
  /password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|secretkey|credential|cookie|bearer|authorization|basicauth|connstr|connectionstring|(?:^|[_-])(?:key|keys|auth|pass|pwd|cred|creds|session|dsn|sig|signature|jwt|pat)(?:$|[_-])|(?:key|pass|pwd|cred|dsn|jwt|sig)$/i;
const SHELL_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "ash",
  "cmd",
  "powershell",
  "pwsh",
  "osascript",
]);
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X", "--check-hash-based-pycs"]);
const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
]);

function isPlaintextCredentialHeaderSpec(rawHeader: string): boolean {
  const trimmed = rawHeader.trim();
  if (trimmed === "" || PLAIN_HEADER_REF.test(trimmed)) return false;
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex <= 0) return true;
  const headerValue = trimmed.slice(colonIndex + 1).trim();
  return headerValue !== "" && !PLAIN_HEADER_REF.test(headerValue);
}

function isHeaderFlag(flag: string): boolean {
  return flag === "H" || /(?:^|[_-])headers?$/i.test(flag);
}

function isEnvArgFlag(flag: string): boolean {
  const lower = flag.toLowerCase();
  return flag === "e" || lower === "env";
}

function isUserFlag(flag: string): boolean {
  const lower = flag.toLowerCase();
  return flag === "u" || lower === "user";
}

function isSafeEnvArgSpec(rawSpec: string): boolean {
  const eqIndex = rawSpec.indexOf("=");
  if (eqIndex < 0) return ENV_VAR_NAME.test(rawSpec);
  const name = rawSpec.slice(0, eqIndex);
  const value = rawSpec.slice(eqIndex + 1);
  return ENV_VAR_NAME.test(name) && (value === "" || PLAIN_ENV_REF.test(value));
}

function hasPlaintextBasicAuthPair(rawValue: string): boolean {
  if (rawValue.includes("://")) return false;
  const colonIndex = rawValue.indexOf(":");
  if (colonIndex < 0) return false;
  const secretPart = rawValue.slice(colonIndex + 1);
  return secretPart !== "" && !PLAIN_ENV_REF.test(secretPart);
}

function isUnsafeFlagValue(flag: string, value: string): boolean {
  if (isHeaderFlag(flag) && isPlaintextCredentialHeaderSpec(value)) return true;
  if (isEnvArgFlag(flag) && !isSafeEnvArgSpec(value)) return true;
  if (isUserFlag(flag) && hasPlaintextBasicAuthPair(value)) return true;
  return SENSITIVE_CREDENTIAL_FLAG.test(flag) && value !== "" && !PLAIN_HEADER_REF.test(value);
}

function extractExecutableBase(command: string): string {
  const normalized = command.replaceAll("\\", "/");
  const lastSlash = normalized.lastIndexOf("/");
  const base = (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com)$/, "");
}

function leadingInterpreterFlags(
  args: ReadonlyArray<string>,
  valueFlags: ReadonlySet<string>,
  stopFlag?: string,
): ReadonlyArray<string> {
  const result: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--" || !arg.startsWith("-")) break;
    result.push(arg);
    if (stopFlag !== undefined && arg === stopFlag) break;
    if (valueFlags.has(arg)) i += 1;
  }
  return result;
}

export function isShellOrInlineEvalCommand(command: string, args: ReadonlyArray<string>): boolean {
  let execBase = extractExecutableBase(command);
  let execArgs = args;
  if (execBase === "env") {
    let index = 0;
    while (index < execArgs.length) {
      const arg = execArgs[index]!;
      if (arg === "--") {
        index += 1;
        break;
      }
      if (
        arg === "-S" ||
        arg.startsWith("-S") ||
        arg === "--split-string" ||
        arg.startsWith("--split-string=")
      ) {
        return true;
      }
      if (arg.startsWith("-")) {
        index += arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir" ? 2 : 1;
        continue;
      }
      if (arg.includes("=")) {
        index += 1;
        continue;
      }
      break;
    }
    const wrapped = execArgs[index];
    if (wrapped === undefined) return true;
    execBase = extractExecutableBase(wrapped);
    execArgs = execArgs.slice(index + 1);
  }
  if (SHELL_COMMANDS.has(execBase)) return true;
  if (/^(?:python\d*(?:\.\d+)*|py|pypy\d*)$/.test(execBase)) {
    return leadingInterpreterFlags(execArgs, PYTHON_VALUE_FLAGS, "-m").some(
      (arg) => arg === "-c" || (!arg.startsWith("--") && arg.slice(1).includes("c")),
    );
  }
  if (execBase === "node" || execBase === "bun" || execBase === "ruby" || execBase === "perl") {
    if (
      execArgs.some(
        (arg) =>
          arg === "--eval" ||
          arg.startsWith("--eval=") ||
          arg === "--print" ||
          arg.startsWith("--print="),
      )
    ) {
      return true;
    }
    return leadingInterpreterFlags(execArgs, NODE_VALUE_FLAGS).some(
      (arg) => !arg.startsWith("--") && /[epE]/.test(arg.slice(1)),
    );
  }
  if (execBase === "deno") {
    const subcommand = execArgs.find((arg) => !arg.startsWith("-"));
    return subcommand === "eval";
  }
  if (execBase === "php") {
    return leadingInterpreterFlags(execArgs, new Set(["-c", "-d"])).some(
      (arg) => !arg.startsWith("--") && /[rRBEF]/.test(arg.slice(1)),
    );
  }
  if (execBase === "npx") {
    return execArgs.some(
      (arg) =>
        arg === "--call" || arg.startsWith("--call=") || arg === "-c" || arg.startsWith("-c"),
    );
  }
  return false;
}

function splitEmbeddedArgTokens(raw: string): ReadonlyArray<string> {
  const tokens: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&") {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function hasPlaintextJsonCredential(raw: string): boolean {
  for (const match of raw.matchAll(JSON_CREDENTIAL_PAIR)) {
    const key = match[1]!;
    const value = match[2]!.trim();
    if (SENSITIVE_CREDENTIAL_FLAG.test(key) && value !== "" && !PLAIN_HEADER_REF.test(value)) {
      return true;
    }
  }
  return false;
}

export function hasPlaintextCredentialArgs(
  args: ReadonlyArray<string>,
  allowNested = true,
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (hasPlaintextCredentialUri(arg)) return true;
    const authMatch = AUTH_SCHEME_IN_ARG.exec(arg.trim());
    if (authMatch !== null && !PLAIN_ENV_REF.test(authMatch[1]!)) return true;
    if (hasPlaintextJsonCredential(arg)) return true;
    if (
      allowNested &&
      (/[\s;|]/.test(arg) || (!arg.includes("://") && arg.includes("&"))) &&
      hasPlaintextCredentialArgs(splitEmbeddedArgTokens(arg), false)
    ) {
      return true;
    }
    if (!arg.startsWith("-")) {
      const eqIndex = arg.indexOf("=");
      if (eqIndex > 0 && ENV_VAR_NAME.test(arg.slice(0, eqIndex))) {
        const value = arg.slice(eqIndex + 1);
        if (value !== "" && !PLAIN_ENV_REF.test(value)) return true;
      }
      continue;
    }
    if (arg.startsWith("-H") && arg.length > 2) {
      const attached = arg[2] === "=" ? arg.slice(3) : arg.slice(2);
      if (isPlaintextCredentialHeaderSpec(attached)) return true;
      continue;
    }
    if (arg.startsWith("-e") && arg.length > 2) {
      const attached = arg[2] === "=" ? arg.slice(3) : arg.slice(2);
      if (!isSafeEnvArgSpec(attached)) return true;
      continue;
    }
    if (arg.startsWith("-u") && arg.length > 2) {
      const attached = arg[2] === "=" ? arg.slice(3) : arg.slice(2);
      if (hasPlaintextBasicAuthPair(attached)) return true;
      continue;
    }
    if (arg.startsWith("-p") && arg.length > 2) {
      const attached = arg[2] === "=" ? arg.slice(3) : arg.slice(2);
      if (!/^\d+$/.test(attached) && !PLAIN_ENV_REF.test(attached)) return true;
      continue;
    }
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      const flag = arg.slice(0, eqIndex).replace(/^-+/, "");
      const value = arg.slice(eqIndex + 1);
      if (isUnsafeFlagValue(flag, value)) return true;
      continue;
    }
    const flag = arg.replace(/^-+/, "");
    const next = args[i + 1];
    if (next === undefined) continue;
    if (isUnsafeFlagValue(flag, next)) return true;
  }
  return false;
}
