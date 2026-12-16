export type GuardRootProvisionSource =
  | "tool-drift-scheduler"
  | "cli-drift-reconcile"
  | "cli-provision";

export interface GuardRootProvisionSpec {
  readonly source: GuardRootProvisionSource;
  readonly host: string;
  readonly os?: string | undefined;
  readonly arch?: string | undefined;
  readonly tools: ReadonlyArray<string>;
  readonly optionalTools?: ReadonlyArray<string> | undefined;
  readonly affectedRepos: ReadonlyArray<string>;
  readonly whyNow: string;
  readonly commands: ReadonlyArray<string>;
  readonly automatedRoot: boolean;
  readonly cooldownMinutes?: number | undefined;
}

const VALID_SOURCES: ReadonlySet<string> = new Set([
  "tool-drift-scheduler",
  "cli-drift-reconcile",
  "cli-provision",
]);

const MAX_TOOLS = 32;
const MAX_REPOS = 32;
const MAX_COMMANDS = 16;

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function parseUniqueStringList(
  raw: unknown,
  maxItems: number,
  maxItemLen: number,
): ReadonlyArray<string> | null {
  if (!Array.isArray(raw) || raw.length > maxItems) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const cleaned = cleanText(item, maxItemLen);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function parseGuardRootProvisionSpec(
  raw: unknown,
):
  | { readonly ok: true; readonly rootProvision: GuardRootProvisionSpec }
  | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "rootProvision spec must be a JSON object" };
  }
  const rec = raw as Record<string, unknown>;
  const source = typeof rec.source === "string" ? rec.source.trim() : "";
  if (!VALID_SOURCES.has(source)) {
    return { ok: false, error: "rootProvision spec has invalid source" };
  }
  const host = cleanText(rec.host, 128);
  if (!host) {
    return { ok: false, error: "rootProvision spec requires host" };
  }
  const tools = parseUniqueStringList(rec.tools, MAX_TOOLS, 64);
  if (!tools || tools.length === 0) {
    return { ok: false, error: "rootProvision spec requires at least one tool" };
  }
  const toolSet = new Set(tools);
  let optionalTools: ReadonlyArray<string> | undefined;
  if (rec.optionalTools !== undefined) {
    const parsedOpt = parseUniqueStringList(rec.optionalTools, MAX_TOOLS, 64);
    if (!parsedOpt) {
      return { ok: false, error: "rootProvision spec has invalid optionalTools" };
    }
    const filtered = parsedOpt.filter((t) => toolSet.has(t));
    if (filtered.length > 0) optionalTools = filtered;
  }
  const affectedRepos =
    rec.affectedRepos === undefined ? [] : parseUniqueStringList(rec.affectedRepos, MAX_REPOS, 96);
  if (!affectedRepos) {
    return { ok: false, error: "rootProvision spec has invalid affectedRepos" };
  }
  const whyNow = cleanText(rec.whyNow, 600);
  if (!whyNow) {
    return { ok: false, error: "rootProvision spec requires whyNow" };
  }
  const commands = parseUniqueStringList(rec.commands, MAX_COMMANDS, 800);
  if (!commands || commands.length === 0) {
    return { ok: false, error: "rootProvision spec requires at least one command" };
  }
  if (typeof rec.automatedRoot !== "boolean") {
    return { ok: false, error: "rootProvision spec requires boolean automatedRoot" };
  }
  const os = cleanText(rec.os, 32) || undefined;
  const arch = cleanText(rec.arch, 32) || undefined;
  let cooldownMinutes: number | undefined;
  if (rec.cooldownMinutes !== undefined) {
    if (
      typeof rec.cooldownMinutes !== "number" ||
      !Number.isFinite(rec.cooldownMinutes) ||
      !Number.isInteger(rec.cooldownMinutes) ||
      rec.cooldownMinutes < 1 ||
      rec.cooldownMinutes > 1440
    ) {
      return { ok: false, error: "rootProvision spec has invalid cooldownMinutes" };
    }
    cooldownMinutes = rec.cooldownMinutes;
  }

  return {
    ok: true,
    rootProvision: {
      source: source as GuardRootProvisionSource,
      host,
      ...(os ? { os } : {}),
      ...(arch ? { arch } : {}),
      tools,
      ...(optionalTools ? { optionalTools } : {}),
      affectedRepos,
      whyNow,
      commands,
      automatedRoot: rec.automatedRoot,
      ...(cooldownMinutes !== undefined ? { cooldownMinutes } : {}),
    },
  };
}

export function matchesRootProvisionCommand(
  spec: GuardRootProvisionSpec,
  command: ReadonlyArray<string>,
): boolean {
  if (
    command.length < 6 ||
    command[0] !== "ship-queue" ||
    command[1] !== "hosts" ||
    command[2] !== "root-provision"
  ) {
    return false;
  }
  if (command[3] !== spec.host) return false;
  const cmdTools = [...new Set(command.slice(5))];
  if (cmdTools.length !== spec.tools.length) return false;
  const specSet = new Set(spec.tools);
  return cmdTools.every((tool) => specSet.has(tool));
}
