import { msg } from "gt-react";

import { m } from "~/i18n/messages";

export interface GuardAuditEntry {
  readonly ts?: string;
  readonly at?: string;
  readonly eventType?: string;
  readonly source?: string;
  readonly guard?: string;
  readonly scope?: string;
  readonly summary?: string;
  readonly reason?: string;
  readonly refusal?: string;
  readonly via?: string;
  readonly thread_id?: string;
  readonly grant_id?: string;
  readonly command?: ReadonlyArray<string>;
  readonly unparsed?: boolean;
}

export interface GuardAuditGuardCount {
  readonly guard: string;
  readonly count: number;
}

export interface GuardAuditStats {
  readonly total: number;
  readonly approvals: number;
  readonly denials: number;
  readonly overrides: number;
  readonly refusals: number;
  readonly revocations: number;
  readonly activeGrants: number;
  readonly last24h: number;
  readonly byGuard: ReadonlyArray<GuardAuditGuardCount>;
}

export interface GuardAuditPayload {
  readonly entries?: ReadonlyArray<GuardAuditEntry>;
  readonly stats?: GuardAuditStats;
}

export interface PlaybookExceptionSection {
  readonly section: number;
  readonly key: string;
  readonly label: string;
}

export interface GuardExceptionsPayload {
  readonly ok?: boolean;
  readonly path: string | null;
  readonly entries: unknown;
  readonly waivers?: ReadonlyArray<{
    readonly repo: string;
    readonly scope: string;
    readonly key: string;
    readonly reason: string;
  }>;
  readonly sections?: ReadonlyArray<PlaybookExceptionSection>;
  readonly knownRepos?: ReadonlyArray<string>;
  readonly playbookRepos?: ReadonlyArray<string>;
  readonly error?: string;
}

export type AuditFilterKind =
  | "all"
  | "approvals"
  | "overrides"
  | "refusals"
  | "denials"
  | "revocations";

export const EMPTY_AUDIT_STATS: GuardAuditStats = {
  total: 0,
  approvals: 0,
  denials: 0,
  overrides: 0,
  refusals: 0,
  revocations: 0,
  activeGrants: 0,
  last24h: 0,
  byGuard: [],
};

export const FALLBACK_PLAYBOOK_SECTIONS: ReadonlyArray<PlaybookExceptionSection> = [
  { section: 0, key: "terms", label: m(msg("Terms")) },
  { section: 1, key: "ratchet", label: m(msg("Declaration ratchet")) },
  { section: 1, key: "contracts", label: m(msg("Contracts & growth")) },
  { section: 2, key: "challenge", label: m(msg("Ship queue challenge")) },
  { section: 3, key: "size", label: m(msg("File size ratchet")) },
  { section: 4, key: "generations", label: m(msg("Declarations & generations")) },
  { section: 5, key: "intent", label: m(msg("Contract changes")) },
  { section: 6, key: "fleet", label: m(msg("Fleet shape")) },
  { section: 7, key: "dictionary", label: m(msg("DB dictionary")) },
  { section: 8, key: "migrations", label: m(msg("Destructive gates")) },
  { section: 9, key: "actions", label: m(msg("User actions catalog")) },
  { section: 10, key: "design", label: m(msg("Design rules")) },
  { section: 11, key: "optimization", label: m(msg("Optimization budgets")) },
  { section: 12, key: "maps", label: m(msg("System maps")) },
  { section: 13, key: "tools", label: m(msg("Declared checks & dead code")) },
  { section: 14, key: "ci", label: m(msg("CI standards")) },
  { section: 15, key: "docs", label: m(msg("Product docs")) },
];

export function deriveFallbackAuditStats(
  entries: ReadonlyArray<GuardAuditEntry>,
  activeGrants: number,
): GuardAuditStats {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let approvals = 0;
  let denials = 0;
  let overrides = 0;
  let refusals = 0;
  let revocations = 0;
  let last24h = 0;
  const guards = new Map<string, number>();

  for (const entry of entries) {
    const et = entry.eventType ?? "";
    if (et === "approved" || et === "grant_approved") approvals += 1;
    else if (et === "denied") denials += 1;
    else if (et === "revoked") revocations += 1;
    else if (et === "refusal" || entry.source === "refusals") refusals += 1;
    else if (et === "override" || entry.source === "overrides") overrides += 1;
    const tsRaw = entry.ts ?? entry.at ?? "";
    const ms = tsRaw ? Date.parse(tsRaw) : Number.NaN;
    if (Number.isFinite(ms) && ms >= cutoff) last24h += 1;
    const guard = entry.guard?.trim();
    if (guard) guards.set(guard, (guards.get(guard) ?? 0) + 1);
  }

  return {
    total: entries.length,
    approvals,
    denials,
    overrides,
    refusals,
    revocations,
    activeGrants,
    last24h,
    byGuard: Array.from(guards.entries())
      .map(([guard, count]) => ({ guard, count }))
      .toSorted((a, b) => b.count - a.count || a.guard.localeCompare(b.guard))
      .slice(0, 8),
  };
}

export function matchesAuditFilter(entry: GuardAuditEntry, filter: AuditFilterKind): boolean {
  if (filter === "all") return true;
  const et = entry.eventType ?? "";
  if (filter === "approvals") {
    return et === "approved" || et === "grant_approved";
  }
  if (filter === "overrides") return et === "override" || (!et && entry.source === "overrides");
  if (filter === "refusals") return et === "refusal" || (!et && entry.source === "refusals");
  if (filter === "denials") return et === "denied";
  if (filter === "revocations") return et === "revoked";
  return true;
}

export function matchesAuditQuery(entry: GuardAuditEntry, needle: string): boolean {
  if (!needle) return true;
  const fields = [
    entry.eventType,
    entry.source,
    entry.guard,
    entry.scope,
    entry.summary,
    entry.reason,
    entry.refusal,
    entry.via,
    entry.thread_id,
    entry.command?.join(" "),
  ];
  return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(needle));
}

export function auditEventBadgeVariant(
  entry: GuardAuditEntry,
): "success" | "warning" | "error" | "info" | "secondary" | "outline" {
  const et = entry.eventType ?? "";
  if (et === "approved" || et === "grant_approved") return "success";
  if (et === "override" || (!et && entry.source === "overrides")) return "warning";
  if (et === "refusal" || et === "denied" || (!et && entry.source === "refusals")) return "error";
  if (et === "used" || et === "grant_used" || et === "pending_added" || et === "broker_override") {
    return "info";
  }
  if (et === "revoked") return "secondary";
  return "outline";
}

const SECTION_NUM_TO_KEYS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "0": ["terms"],
  "1": ["ratchet", "contracts"],
  "2": ["challenge"],
  "3": ["size"],
  "4": ["generations"],
  "5": ["intent"],
  "6": ["fleet"],
  "7": ["dictionary"],
  "8": ["migrations"],
  "9": ["actions"],
  "10": ["design"],
  "11": ["optimization"],
};

const PLAYBOOK_KEY_ALIASES: Readonly<Record<string, string>> = {
  "*": "*",
  all: "*",
  "declaration ratchet": "ratchet",
  declaration: "ratchet",
  "ship-queue": "challenge",
  "declaration-challenge": "challenge",
  "system-maps": "maps",
  "ci-standards": "ci",
};

const CANONICAL_SECTION_KEYS = new Set(FALLBACK_PLAYBOOK_SECTIONS.map((s) => s.key));

/** Maps a raw playbook exception key to canonical section key(s), or `["*"]` for wildcard, or `[]` for rule-level keys. */
export function resolveCanonicalPlaybookSections(rawKey: string): ReadonlyArray<string> {
  if (rawKey.includes("/")) return [];
  let nk = rawKey.trim().toLowerCase();
  if (nk in PLAYBOOK_KEY_ALIASES) nk = PLAYBOOK_KEY_ALIASES[nk]!;
  if (nk.startsWith("§") && /^\d+$/.test(nk.slice(1))) nk = nk.slice(1);
  if (nk === "*") return ["*"];
  if (nk in SECTION_NUM_TO_KEYS) return SECTION_NUM_TO_KEYS[nk]!;
  return CANONICAL_SECTION_KEYS.has(nk) ? [nk] : [];
}

export function auditEventDisplayLabel(entry: GuardAuditEntry): string {
  if (entry.eventType) return entry.eventType;
  if (entry.source === "refusals") return "refusal";
  return "override";
}

export function auditSourceDisplayLabel(source: string | undefined): string | null {
  if (source === "t3-broker") return "broker";
  if (source === "overrides") return "overrides.log";
  if (source === "refusals") return "refusals.jsonl";
  return null;
}
