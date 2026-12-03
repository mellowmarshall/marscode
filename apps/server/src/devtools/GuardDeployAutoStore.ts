// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Owner-controlled Auto-Deploy policy store (`0600`) for `default` and `test` targets (hard-blocking `prod`).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AUTO_DEPLOY_APPROVED_VIA,
  DEPLOY_APPROVAL_GUARD,
  isAutoDeployAllowedEnv,
  type AutoDeployEnv,
} from "@t3tools/guard-protocol/deploy-approval";
import type { GuardDeployRequestSpec } from "@t3tools/guard-protocol/deploy-request";
import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { parseShipDeclaration } from "@t3tools/ship-queue/declaration";
import {
  declaredDeployCommands,
  declaredDeployTargets,
  listRepoDeployStates,
  normalizeDeployRepoKey,
} from "@t3tools/ship-queue/deployState";
import { discoverRegisteredRepos } from "@t3tools/ship-queue/repoRequirements";

import type { GuardGrantStore } from "./GuardGrantStore.ts";

export const AUTO_DEPLOY_PROD_BLOCKED_ERROR =
  "Auto-deploy is blocked for prod; only 'default' and 'test' targets may use auto-deploy";

const REPO_SLUG_RE = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)?$/;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
const MAX_POLICY_BYTES = 64 * 1024;
const MAX_CONF_BYTES = 128 * 1024;
const DEPLOY_AUTO_FILENAME = "deploy-auto.json";

export interface AutoDeployRule {
  readonly repo: string;
  readonly env: AutoDeployEnv;
  readonly enabledAt: string;
  readonly enabledVia: string;
}

export interface KnownAutoDeployTarget {
  readonly repo: string;
  readonly env: AutoDeployEnv;
  readonly command?: string | undefined;
}

export interface DeployAutoSnapshot {
  readonly path: string | null;
  readonly rules: ReadonlyArray<AutoDeployRule>;
  readonly knownTargets: ReadonlyArray<KnownAutoDeployTarget>;
}

export interface SetAutoDeployInput {
  readonly repo: unknown;
  readonly env: unknown;
  readonly enabled: unknown;
  readonly actor?: string | undefined;
  readonly nowIso?: string | undefined;
}

export type SetAutoDeployResult =
  | {
      readonly ok: true;
      readonly path: string | null;
      readonly rules: ReadonlyArray<AutoDeployRule>;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
    };

function normalizeValidRepo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = normalizeRepoSlug(raw);
  if (!slug || !REPO_SLUG_RE.test(slug)) return null;
  if (slug.split("/").some((part) => part === "." || part === "..")) return null;
  return slug;
}

function ruleKey(repo: string, env: AutoDeployEnv): string {
  return `${repo}\0${env}`;
}

function sortRules(rules: Iterable<AutoDeployRule>): ReadonlyArray<AutoDeployRule> {
  return Array.from(rules).toSorted(
    (a, b) => a.repo.localeCompare(b.repo) || a.env.localeCompare(b.env),
  );
}

function cleanCommandText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > 240 ? cleaned.slice(0, 240) : cleaned;
}

function isOwnedRegularFile(
  filePath: string,
  maxBytes: number,
  options?: { readonly rejectGroupWorldWrite?: boolean | undefined },
): boolean {
  try {
    const st = NodeFS.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if (options?.rejectGroupWorldWrite === true && (st.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

function parsePolicyJson(raw: unknown): Map<string, AutoDeployRule> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1 || !Array.isArray(rec.rules)) return null;
  const map = new Map<string, AutoDeployRule>();
  for (const item of rec.rules) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const repo = normalizeValidRepo(entry.repo);
    if (!repo || !isAutoDeployAllowedEnv(entry.env)) continue;
    const enabledAt =
      typeof entry.enabledAt === "string" && entry.enabledAt.trim()
        ? entry.enabledAt.trim()
        : new Date(0).toISOString();
    const enabledVia =
      typeof entry.enabledVia === "string" && entry.enabledVia.trim()
        ? entry.enabledVia.trim().slice(0, 120)
        : "t3-settings";
    map.set(ruleKey(repo, entry.env), { repo, env: entry.env, enabledAt, enabledVia });
  }
  return map;
}

export class GuardDeployAutoStore {
  readonly filePath: string | null;
  private readonly memoryRules = new Map<string, AutoDeployRule>();

  constructor(options?: {
    readonly signingStateDir?: string | undefined;
    readonly filePath?: string | undefined;
  }) {
    const explicit = options?.filePath?.trim();
    const stateDir = options?.signingStateDir?.trim();
    this.filePath = explicit
      ? NodePath.resolve(explicit)
      : stateDir
        ? NodePath.join(NodePath.resolve(stateDir), DEPLOY_AUTO_FILENAME)
        : null;
  }

  private loadMapForRead(): Map<string, AutoDeployRule> {
    if (!this.filePath) return new Map(this.memoryRules);
    if (!isOwnedRegularFile(this.filePath, MAX_POLICY_BYTES, { rejectGroupWorldWrite: true })) {
      return new Map();
    }
    try {
      const text = NodeFS.readFileSync(this.filePath, "utf8");
      return parsePolicyJson(JSON.parse(text)) ?? new Map();
    } catch {
      return new Map();
    }
  }

  private loadMapForWrite():
    | { readonly ok: true; readonly map: Map<string, AutoDeployRule> }
    | { readonly ok: false; readonly status: number; readonly error: string } {
    if (!this.filePath) return { ok: true, map: new Map(this.memoryRules) };
    let st: NodeFS.Stats;
    try {
      st = NodeFS.lstatSync(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { ok: true, map: new Map() };
      }
      return {
        ok: false,
        status: 500,
        error: `Cannot inspect auto-deploy policy file: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        status: 403,
        error: "Refusing to write non-regular auto-deploy policy file",
      };
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      return {
        ok: false,
        status: 403,
        error: "Auto-deploy policy file is not owned by the current user",
      };
    }
    if ((st.mode & 0o022) !== 0) {
      return {
        ok: false,
        status: 403,
        error: "Auto-deploy policy file has unsafe group or world write permissions",
      };
    }
    if (st.size > MAX_POLICY_BYTES) {
      return {
        ok: false,
        status: 500,
        error: "Auto-deploy policy file exceeds maximum size",
      };
    }
    try {
      const parsed = parsePolicyJson(JSON.parse(NodeFS.readFileSync(this.filePath, "utf8")));
      if (!parsed) {
        return {
          ok: false,
          status: 500,
          error: "Auto-deploy policy file is corrupted; refusing to overwrite existing rules",
        };
      }
      return { ok: true, map: parsed };
    } catch {
      return {
        ok: false,
        status: 500,
        error: "Auto-deploy policy file contains malformed JSON; refusing to overwrite",
      };
    }
  }

  private writeMap(
    map: Map<string, AutoDeployRule>,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly status: number; readonly error: string } {
    if (!this.filePath) {
      this.memoryRules.clear();
      for (const [k, v] of map) this.memoryRules.set(k, v);
      return { ok: true };
    }
    const dir = NodePath.dirname(this.filePath);
    let tmpPath: string | null = null;
    try {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dirStat = NodeFS.lstatSync(dir);
      if (
        !dirStat.isDirectory() ||
        dirStat.isSymbolicLink() ||
        (typeof process.getuid === "function" && dirStat.uid !== process.getuid())
      ) {
        return { ok: false, status: 403, error: "Auto-deploy policy directory is unsafe" };
      }
      try {
        const existing = NodeFS.lstatSync(this.filePath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          return {
            ok: false,
            status: 403,
            error: "Refusing to write non-regular auto-deploy policy file",
          };
        }
        if (typeof process.getuid === "function" && existing.uid !== process.getuid()) {
          return {
            ok: false,
            status: 403,
            error: "Auto-deploy policy file is not owned by the current user",
          };
        }
        if ((existing.mode & 0o022) !== 0) {
          return {
            ok: false,
            status: 403,
            error: "Auto-deploy policy file has unsafe group or world write permissions",
          };
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") throw statErr;
      }
      const serialized = `${JSON.stringify({ version: 1, rules: sortRules(map.values()) }, null, 2)}\n`;
      tmpPath = `${this.filePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
      const flags =
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        NodeFS.constants.O_WRONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0);
      const fd = NodeFS.openSync(tmpPath, flags, 0o600);
      try {
        NodeFS.writeSync(fd, serialized, undefined, "utf8");
        NodeFS.fchmodSync(fd, 0o600);
      } finally {
        NodeFS.closeSync(fd);
      }
      NodeFS.renameSync(tmpPath, this.filePath);
      tmpPath = null;
      return { ok: true };
    } catch (err) {
      if (tmpPath) {
        try {
          NodeFS.unlinkSync(tmpPath);
        } catch {
          // best-effort cleanup
        }
      }
      return {
        ok: false,
        status: 500,
        error: `Failed to save auto-deploy policy: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  listRules(): ReadonlyArray<AutoDeployRule> {
    return sortRules(this.loadMapForRead().values());
  }

  isEnabled(repo: string, env: AutoDeployEnv): boolean {
    const normalized = normalizeValidRepo(repo);
    if (!normalized || !isAutoDeployAllowedEnv(env)) return false;
    return this.loadMapForRead().has(ruleKey(normalized, env));
  }

  setEnabled(input: SetAutoDeployInput): SetAutoDeployResult {
    const repo = normalizeValidRepo(input.repo);
    if (!repo) {
      return { ok: false, status: 400, error: "Invalid repository slug" };
    }
    if (input.env === "prod" || input.env === "both") {
      return { ok: false, status: 400, error: AUTO_DEPLOY_PROD_BLOCKED_ERROR };
    }
    if (!isAutoDeployAllowedEnv(input.env)) {
      return { ok: false, status: 400, error: "env must be 'default' or 'test'" };
    }
    if (typeof input.enabled !== "boolean") {
      return { ok: false, status: 400, error: "enabled must be a boolean" };
    }
    const loaded = this.loadMapForWrite();
    if (!loaded.ok) return loaded;
    const map = loaded.map;
    const key = ruleKey(repo, input.env);
    if (input.enabled) {
      map.set(key, {
        repo,
        env: input.env,
        enabledAt: input.nowIso ?? new Date().toISOString(),
        enabledVia: input.actor?.trim().slice(0, 120) || "t3-settings",
      });
    } else {
      map.delete(key);
    }
    const written = this.writeMap(map);
    if (!written.ok) return written;
    return { ok: true, path: this.filePath, rules: sortRules(map.values()) };
  }

  resolveAutoTarget(deploy: GuardDeployRequestSpec): AutoDeployEnv | null {
    if (deploy.targets.default) {
      return this.isEnabled(deploy.repo, "default") ? "default" : null;
    }
    if (deploy.targets.test) {
      if (
        deploy.targets.prod &&
        (deploy.prodGuard.allowed ||
          deploy.testSha?.trim().toLowerCase() === deploy.sha.trim().toLowerCase())
      ) {
        return null;
      }
      return this.isEnabled(deploy.repo, "test") ? "test" : null;
    }
    return null;
  }
}

export function tryAutoApproveDeployRequest(input: {
  readonly deploy: GuardDeployRequestSpec;
  readonly effectiveThreadId: string;
  readonly store: GuardGrantStore;
  readonly deployAuto: GuardDeployAutoStore;
  readonly writeReply: (payload: Record<string, unknown>) => void;
}): boolean {
  const autoEnv = input.deployAuto.resolveAutoTarget(input.deploy);
  if (!autoEnv) return false;
  if (!input.effectiveThreadId) {
    input.writeReply({ ok: false, error: "override requests require a verified thread_id" });
    return true;
  }
  const signed = input.store.signDeployApproval({
    repo: input.deploy.repo,
    env: autoEnv,
    commitSha: input.deploy.sha,
    threadId: input.effectiveThreadId,
    approvedVia: AUTO_DEPLOY_APPROVED_VIA,
  });
  if (!signed.ok) {
    input.writeReply({ ok: false, error: signed.error });
    return true;
  }
  const p = signed.envelope.payload;
  const reason = `Auto-deploy enabled for ${input.deploy.repo} (${autoEnv})`;
  input.store.recordEvent({
    ts: p.approvedAt,
    eventType: "approved",
    grantId: p.approvalId,
    threadId: input.effectiveThreadId,
    guard: DEPLOY_APPROVAL_GUARD,
    scope: "once",
    argvSha256: "",
    command: [
      "ship-queue",
      "deploy",
      input.deploy.repo,
      "--env",
      autoEnv,
      "--sha",
      input.deploy.sha,
    ],
    summary: `${input.deploy.repo} auto-deploy ${autoEnv} ${input.deploy.sha.slice(0, 7)}`,
    reason,
  });
  input.writeReply({
    ok: true,
    grant_id: p.approvalId,
    scope: "once",
    env: autoEnv,
    approval: signed.envelope,
    auto: true,
    reason,
    approved_by: "human",
    approved_via: AUTO_DEPLOY_APPROVED_VIA,
    thread_id: input.effectiveThreadId,
  });
  return true;
}

function listKnownAutoDeployTargets(queueRoot: string): ReadonlyArray<KnownAutoDeployTarget> {
  const byKey = new Map<string, KnownAutoDeployTarget>();
  const primaries = new Set<string>();
  for (const reg of discoverRegisteredRepos(queueRoot)) {
    if (reg.primary) primaries.add(reg.primary);
  }
  for (const state of listRepoDeployStates(queueRoot)) {
    if (state.primary) primaries.add(state.primary);
  }
  for (const primary of primaries) {
    const confPath = NodePath.join(primary, ".tree-guard.conf");
    if (!isOwnedRegularFile(confPath, MAX_CONF_BYTES)) continue;
    try {
      const conf = NodeFS.readFileSync(confPath, "utf8");
      const pbPath = NodePath.join(primary, "playbook.json");
      const pb = isOwnedRegularFile(pbPath, MAX_CONF_BYTES)
        ? NodeFS.readFileSync(pbPath, "utf8")
        : "";
      const decl = parseShipDeclaration(conf, pb, ".tree-guard.conf");
      const repo = normalizeValidRepo(normalizeDeployRepoKey(decl) || NodePath.basename(primary));
      if (!repo) continue;
      const targets = declaredDeployTargets(decl);
      const commands = declaredDeployCommands(decl);
      const defaultCmd = cleanCommandText(commands?.default);
      const testCmd = cleanCommandText(commands?.test);
      if (targets.default) {
        byKey.set(ruleKey(repo, "default"), {
          repo,
          env: "default",
          ...(defaultCmd ? { command: defaultCmd } : {}),
        });
      }
      if (targets.test) {
        byKey.set(ruleKey(repo, "test"), {
          repo,
          env: "test",
          ...(testCmd ? { command: testCmd } : {}),
        });
      }
    } catch {
      // ignore unreadable checkouts
    }
  }
  return Array.from(byKey.values()).toSorted(
    (a, b) => a.repo.localeCompare(b.repo) || a.env.localeCompare(b.env),
  );
}

export function readDeployAutoSnapshot(
  store: GuardDeployAutoStore,
  queueRoot: string,
): DeployAutoSnapshot {
  return {
    path: store.filePath,
    rules: store.listRules(),
    knownTargets: listKnownAutoDeployTargets(queueRoot),
  };
}
