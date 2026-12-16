// oxlint-disable effecttsgo/node-builtin-import -- Fly CLI flag/subcommand classification and fly.toml app extraction.
import * as NodeFS from "node:fs";

import { safeRealpath } from "./hostConfig.ts";

export const FLY_BINARIES: ReadonlySet<string> = new Set(["fly", "flyctl"]);
export const FLY_SECRET_MUTATIONS: ReadonlySet<string> = new Set([
  "set",
  "unset",
  "import",
  "deploy",
  "sync",
]);
export const FLY_WRITE_SUBS: ReadonlySet<string> = new Set([
  "apps",
  "certs",
  "config",
  "deploy",
  "destroy",
  "ips",
  "m",
  "machine",
  "machines",
  "scale",
  "vol",
  "volumes",
]);
export const FLY_SUB_WRITE_VERBS: ReadonlySet<string> = new Set([
  "start",
  "stop",
  "destroy",
  "delete",
  "del",
  "release",
  "extend",
  "allocate-v4",
  "allocate-v6",
  "move",
  "resume",
  "update",
  "restart",
  "count",
  "memory",
  "vm",
  "set",
  "unset",
  "import",
  "deploy",
  "sync",
  "save",
  "run",
  "create",
  "remove",
  "rm",
  "clone",
  "kill",
  "suspend",
  "cordon",
  "uncordon",
  "exec",
]);
export const FLY_READONLY_SUBS: Readonly<Record<string, ReadonlySet<string>>> = {
  apps: new Set(["list", "ls"]),
  certs: new Set(["list", "ls", "show", "check"]),
  config: new Set(["display", "show", "validate"]),
  ips: new Set(["list", "ls"]),
  m: new Set(["list", "ls", "status"]),
  machine: new Set(["list", "ls", "status"]),
  machines: new Set(["list", "ls", "status"]),
  scale: new Set(["show"]),
  secrets: new Set(["list", "ls"]),
  vol: new Set(["list", "ls", "show"]),
  volumes: new Set(["list", "ls", "show"]),
};

const FLY_BOOL_FLAGS = new Set([
  "-h",
  "--help",
  "-j",
  "--json",
  "-q",
  "--quiet",
  "-y",
  "--yes",
  "-v",
  "--verbose",
  "--debug",
  "--all",
  "--select",
  "--no-color",
]);
const FLY_VALUE_FLAGS = new Set([
  "-a",
  "--app",
  "-c",
  "--config",
  "-t",
  "--access-token",
  "-o",
  "--org",
  "-e",
  "--env",
  "-i",
  "--image",
  "--dockerfile",
  "--strategy",
  "--region",
  "--primary-region",
]);

export function readFlyTomlAppName(filePath: string): {
  readonly app: string | null;
  readonly unsafe: boolean;
  readonly unreadable: boolean;
} {
  try {
    const lstat = NodeFS.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      const target = safeRealpath(filePath);
      if (target.startsWith("/proc/") || target.startsWith("/dev/")) {
        return { app: null, unsafe: true, unreadable: false };
      }
    }
    const text = NodeFS.readFileSync(filePath, "utf8");
    const match = /^\s*app\s*=\s*["']([^"']+)["']/m.exec(text);
    return { app: match?.[1]?.trim().toLowerCase() ?? null, unsafe: false, unreadable: false };
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return {
      app: null,
      unsafe: false,
      unreadable: code !== "ENOENT" && code !== "ENOTDIR",
    };
  }
}

export function parseFlyArgs(args: ReadonlyArray<string>): {
  readonly subcommands: ReadonlyArray<string>;
  readonly rawPositionals: ReadonlyArray<string>;
  readonly appFlag: string;
  readonly configFlag: string;
  readonly unknownFlagBeforeSub0: boolean;
  readonly unknownFlagBeforeSub1: boolean;
} {
  const subcommands: string[] = [];
  const rawPositionals: string[] = [];
  let appFlag = "";
  let configFlag = "";
  let unknownFlagBeforeSub0 = false;
  let unknownFlagBeforeSub1 = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      for (const rest of args.slice(i + 1)) {
        subcommands.push(rest.toLowerCase());
        rawPositionals.push(rest);
      }
      break;
    }
    const eq = a.indexOf("=");
    const flag = eq === -1 ? a : a.slice(0, eq);
    const val = eq === -1 ? (args[i + 1] ?? "") : a.slice(eq + 1);
    if (flag === "-a" || flag === "--app") {
      appFlag = val.trim().toLowerCase();
      if (eq === -1) i += 1;
      continue;
    }
    if (!a.startsWith("--") && a.startsWith("-a") && a.length > 2) {
      appFlag = a.slice(2).replace(/^=/, "").trim().toLowerCase();
      continue;
    }
    if (flag === "-c" || flag === "--config") {
      configFlag = val.trim();
      if (eq === -1) i += 1;
      continue;
    }
    if (!a.startsWith("--") && a.startsWith("-c") && a.length > 2) {
      configFlag = a.slice(2).replace(/^=/, "").trim();
      continue;
    }
    if (FLY_VALUE_FLAGS.has(flag)) {
      if (eq === -1) i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      if (eq === -1 && !FLY_BOOL_FLAGS.has(flag)) {
        if (subcommands.length === 0) unknownFlagBeforeSub0 = true;
        if (subcommands.length < 2) unknownFlagBeforeSub1 = true;
      }
      continue;
    }
    subcommands.push(a.toLowerCase());
    rawPositionals.push(a);
  }
  return {
    subcommands,
    rawPositionals,
    appFlag,
    configFlag,
    unknownFlagBeforeSub0,
    unknownFlagBeforeSub1,
  };
}
