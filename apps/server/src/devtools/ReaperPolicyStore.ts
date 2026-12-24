// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  ReaperRulePrevious,
  ReaperRuleUpsertApplied,
} from "@t3tools/contracts/reaperProposals";

import {
  defaultReaperPolicyPath,
  resolveCanonicalPath,
  validateReaperPolicyRules,
  type ReaperPolicyDocument,
} from "./ReaperPolicy.ts";
import {
  parseReaperPolicyToml,
  parseReaperPolicyTomlStrict,
  sameReaperPolicyRules,
  serializeReaperPolicyToml,
  type ReaperPolicyRule,
} from "./ReaperPolicyToml.ts";
import type { GitTracksFiles } from "./ReaperRulePathChecks.ts";

export interface ReaperRuleUpsertEntry {
  readonly path: string;
  readonly maxAgeDays: number;
  readonly keepLatest: number;
  readonly enabled?: boolean;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const isMissing = (cause: unknown) => (cause as NodeJS.ErrnoException)?.code === "ENOENT";

export function readReaperPolicySync(
  protectedHistoryRoots: ReadonlyArray<string>,
  policyPath: string = defaultReaperPolicyPath(),
): ReaperPolicyDocument {
  let rules: ReadonlyArray<ReaperPolicyRule> = [];
  try {
    const text = NodeFS.readFileSync(policyPath, "utf8");
    rules = parseReaperPolicyToml(text);
  } catch {
    rules = [];
  }
  return { policyPath, rules, protectedHistoryRoots };
}

async function readExistingPolicyTextStrict(policyPath: string): Promise<
  | {
      readonly ok: true;
      readonly existingText: string | undefined;
      readonly existingRules: ReadonlyArray<ReaperPolicyRule>;
    }
  | { readonly ok: false; readonly error: string }
> {
  let existingText: string | undefined;
  try {
    existingText = await NodeFSP.readFile(policyPath, "utf8");
  } catch (cause) {
    if (!isMissing(cause)) {
      return {
        ok: false,
        error: `Could not read the reaper policy ${policyPath}: ${String(cause)}`,
      };
    }
  }
  if (existingText === undefined) {
    return { ok: true, existingText: undefined, existingRules: [] };
  }
  const current = parseReaperPolicyTomlStrict(existingText);
  if (!current.ok) {
    return {
      ok: false,
      error: `Could not parse the reaper policy ${policyPath}: ${current.error}`,
    };
  }
  return { ok: true, existingText, existingRules: current.rules };
}

export async function readReaperPolicyStrict(
  protectedHistoryRoots: ReadonlyArray<string>,
  policyPath: string = defaultReaperPolicyPath(),
): Promise<
  | { readonly ok: true; readonly document: ReaperPolicyDocument }
  | { readonly ok: false; readonly error: string }
> {
  const existing = await readExistingPolicyTextStrict(policyPath);
  if (!existing.ok) return existing;
  return {
    ok: true,
    document: { policyPath, rules: existing.existingRules, protectedHistoryRoots },
  };
}

async function commitSerializedReaperPolicy(
  rules: ReadonlyArray<ReaperPolicyRule>,
  existingText: string | undefined,
  policyPath: string,
  protectedHistoryRoots: ReadonlyArray<string>,
): Promise<
  | { readonly ok: true; readonly document: ReaperPolicyDocument }
  | { readonly ok: false; readonly error: string }
> {
  const output = serializeReaperPolicyToml(rules, existingText);
  const reread = parseReaperPolicyTomlStrict(output);
  if (!reread.ok || !sameReaperPolicyRules(reread.rules, rules)) {
    return {
      ok: false,
      error: `Refused to write the reaper policy ${policyPath}: the rules do not read back unchanged`,
    };
  }
  await NodeFSP.mkdir(NodePath.dirname(policyPath), { recursive: true });
  const tmpPath = `${policyPath}.tmp.${process.pid}.${NodeCrypto.randomUUID()}`;
  try {
    await NodeFSP.writeFile(tmpPath, output, {
      encoding: "utf8",
      mode: 0o644,
    });
    await NodeFSP.rename(tmpPath, policyPath);
  } catch (cause) {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    throw cause;
  }
  return {
    ok: true,
    document: { policyPath, rules, protectedHistoryRoots },
  };
}

export async function writeReaperPolicy(
  rules: ReadonlyArray<ReaperPolicyRule>,
  protectedHistoryRoots: ReadonlyArray<string>,
  policyPath: string,
  homeDir: string,
  tracksFiles: GitTracksFiles,
): Promise<
  | { readonly ok: true; readonly document: ReaperPolicyDocument }
  | { readonly ok: false; readonly error: string }
> {
  const validated = await validateReaperPolicyRules(
    rules,
    protectedHistoryRoots,
    homeDir,
    tracksFiles,
  );
  if (!validated.ok) return validated;
  const existing = await readExistingPolicyTextStrict(policyPath);
  if (!existing.ok) return existing;
  return commitSerializedReaperPolicy(
    validated.rules,
    existing.existingText,
    policyPath,
    protectedHistoryRoots,
  );
}

export async function appendAcceptedReaperPolicyRule(
  newRule: ReaperPolicyRule,
  protectedHistoryRoots: ReadonlyArray<string>,
  policyPath: string,
  homeDir: string,
  tracksFiles: GitTracksFiles,
): Promise<
  | { readonly ok: true; readonly document: ReaperPolicyDocument }
  | { readonly ok: false; readonly error: string }
> {
  const validatedNew = await validateReaperPolicyRules(
    [newRule],
    protectedHistoryRoots,
    homeDir,
    tracksFiles,
  );
  if (!validatedNew.ok) return validatedNew;
  const acceptedRule = validatedNew.rules[0]!;
  const existing = await readExistingPolicyTextStrict(policyPath);
  if (!existing.ok) return existing;
  const alreadyPresent = existing.existingRules.some(
    (rule) =>
      rule.path.trim() === acceptedRule.path ||
      resolveCanonicalPath(rule.path, homeDir) === acceptedRule.path,
  );
  if (alreadyPresent) {
    return {
      ok: true,
      document: { policyPath, rules: existing.existingRules, protectedHistoryRoots },
    };
  }
  const enabledExisting = existing.existingRules.filter((rule) => rule.enabled);
  if (enabledExisting.length > 0) {
    const validatedEnabled = await validateReaperPolicyRules(
      enabledExisting,
      protectedHistoryRoots,
      homeDir,
      tracksFiles,
    );
    if (!validatedEnabled.ok) return validatedEnabled;
  }
  return commitSerializedReaperPolicy(
    [...existing.existingRules, acceptedRule],
    existing.existingText,
    policyPath,
    protectedHistoryRoots,
  );
}

export async function upsertReaperPolicyRules(
  entries: ReadonlyArray<ReaperRuleUpsertEntry>,
  protectedHistoryRoots: ReadonlyArray<string>,
  policyPath: string,
  homeDir: string,
  tracksFiles: GitTracksFiles,
  options?: { readonly beforeCommit?: () => Promise<string | null> },
): Promise<
  | {
      readonly ok: true;
      readonly document: ReaperPolicyDocument;
      readonly applied: ReadonlyArray<ReaperRuleUpsertApplied>;
      readonly refused: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
    }
  | { readonly ok: false; readonly error: string }
> {
  const existing = await readExistingPolicyTextStrict(policyPath);
  if (!existing.ok) return existing;
  const nextRules = [...existing.existingRules];
  const applied: ReaperRuleUpsertApplied[] = [];
  const refused: Array<{ path: string; reason: string }> = [];
  const seenBatch = new Set<string>();
  const touchedIndices = new Set<number>();

  for (const entry of entries) {
    const checked = await validateReaperPolicyRules(
      [
        {
          path: entry.path,
          maxAgeDays: entry.maxAgeDays,
          keepLatest: entry.keepLatest,
          enabled: entry.enabled ?? true,
        },
      ],
      protectedHistoryRoots,
      homeDir,
      tracksFiles,
      { agentProposal: true },
    );
    if (!checked.ok) {
      refused.push({ path: entry.path, reason: checked.error });
      continue;
    }
    const clean = checked.rules[0]!;
    if (seenBatch.has(clean.path)) {
      refused.push({ path: clean.path, reason: `Duplicate cleanup rule path: ${clean.path}` });
      continue;
    }
    seenBatch.add(clean.path);
    const matchIndex = nextRules.findIndex(
      (rule) =>
        rule.path.trim() === clean.path || resolveCanonicalPath(rule.path, homeDir) === clean.path,
    );
    if (matchIndex >= 0) {
      const prev = nextRules[matchIndex]!;
      const enabled = entry.enabled === undefined ? prev.enabled : entry.enabled;
      const updated: ReaperPolicyRule = {
        path: clean.path,
        maxAgeDays: clean.maxAgeDays,
        keepLatest: clean.keepLatest,
        enabled,
      };
      nextRules[matchIndex] = updated;
      touchedIndices.add(matchIndex);
      applied.push({
        path: updated.path,
        action: "updated",
        maxAgeDays: updated.maxAgeDays,
        keepLatest: updated.keepLatest,
        enabled: updated.enabled,
        previous: {
          maxAgeDays: prev.maxAgeDays,
          keepLatest: prev.keepLatest,
          enabled: prev.enabled,
        },
      });
    } else {
      const created: ReaperPolicyRule = {
        path: clean.path,
        maxAgeDays: clean.maxAgeDays,
        keepLatest: clean.keepLatest,
        enabled: entry.enabled ?? true,
      };
      touchedIndices.add(nextRules.length);
      nextRules.push(created);
      applied.push({
        path: created.path,
        action: "created",
        maxAgeDays: created.maxAgeDays,
        keepLatest: created.keepLatest,
        enabled: created.enabled,
      });
    }
  }

  if (applied.length === 0) {
    return {
      ok: true,
      document: { policyPath, rules: existing.existingRules, protectedHistoryRoots },
      applied,
      refused,
    };
  }
  const untouchedEnabled = nextRules.filter(
    (rule, index) => !touchedIndices.has(index) && rule.enabled,
  );
  if (untouchedEnabled.length > 0) {
    const validatedEnabled = await validateReaperPolicyRules(
      untouchedEnabled,
      protectedHistoryRoots,
      homeDir,
      tracksFiles,
    );
    if (!validatedEnabled.ok) return validatedEnabled;
  }
  if (options?.beforeCommit) {
    const refusal = await options.beforeCommit();
    if (refusal !== null) return { ok: false, error: refusal };
  }
  const committed = await commitSerializedReaperPolicy(
    nextRules,
    existing.existingText,
    policyPath,
    protectedHistoryRoots,
  );
  if (!committed.ok) return committed;
  return { ok: true, document: committed.document, applied, refused };
}

export async function deleteReaperPolicyRules(
  paths: ReadonlyArray<string>,
  protectedHistoryRoots: ReadonlyArray<string>,
  policyPath: string,
  homeDir: string,
  options?: { readonly beforeCommit?: () => Promise<string | null> },
): Promise<
  | {
      readonly ok: true;
      readonly document: ReaperPolicyDocument;
      readonly deleted: ReadonlyArray<{
        readonly path: string;
        readonly previous: ReaperRulePrevious;
      }>;
      readonly notFound: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly error: string }
> {
  const existing = await readExistingPolicyTextStrict(policyPath);
  if (!existing.ok) return existing;
  const nextRules = [...existing.existingRules];
  const deleted: Array<{ path: string; previous: ReaperRulePrevious }> = [];
  const notFound: string[] = [];

  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (
      !trimmed ||
      (!trimmed.startsWith("/") && !trimmed.startsWith("~/")) ||
      CONTROL_CHAR_RE.test(trimmed)
    ) {
      notFound.push(rawPath);
      continue;
    }
    const canonical = resolveCanonicalPath(trimmed, homeDir);
    const matchIndex = nextRules.findIndex(
      (rule) =>
        rule.path.trim() === trimmed ||
        rule.path.trim() === canonical ||
        resolveCanonicalPath(rule.path, homeDir) === canonical,
    );
    if (matchIndex < 0) {
      notFound.push(canonical);
      continue;
    }
    const [removed] = nextRules.splice(matchIndex, 1);
    deleted.push({
      path: removed!.path,
      previous: {
        maxAgeDays: removed!.maxAgeDays,
        keepLatest: removed!.keepLatest,
        enabled: removed!.enabled,
      },
    });
  }

  if (deleted.length === 0) {
    return {
      ok: true,
      document: { policyPath, rules: existing.existingRules, protectedHistoryRoots },
      deleted,
      notFound,
    };
  }
  if (options?.beforeCommit) {
    const refusal = await options.beforeCommit();
    if (refusal !== null) return { ok: false, error: refusal };
  }
  const committed = await commitSerializedReaperPolicy(
    nextRules,
    existing.existingText,
    policyPath,
    protectedHistoryRoots,
  );
  if (!committed.ok) return committed;
  return { ok: true, document: committed.document, deleted, notFound };
}
