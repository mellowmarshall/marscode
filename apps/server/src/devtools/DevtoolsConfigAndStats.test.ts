// oxlint-disable effecttsgo/node-builtin-import -- Temp-directory filesystem fixtures for DevtoolsConfig and ReviewStats unit tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { isValidSshAlias } from "@t3tools/ship-queue/ciHosts";
import { runMigrations } from "../persistence/Migrations.ts";

import {
  readDevtoolsHostConfig,
  resolveReviewRolePlan,
  writeDevtoolsHostConfig,
} from "./DevtoolsConfig.ts";
import { DEFAULT_DEVTOOLS_HOST_CONFIG } from "./DevtoolsConfigSchema.ts";
import {
  discoverFleetHosts,
  readFleetConfigSnapshot,
  writeFleetHostConfig,
  type SshRunner,
} from "./DevtoolsFleetConfig.ts";
import {
  _resetFleetConfigCacheForTests,
  getCachedFleetConfigSnapshot,
  invalidateFleetConfigCache,
  warmFleetConfigCache,
} from "./DevtoolsFleetConfigCache.ts";
import { classifyModel } from "@t3tools/playbook/modelClassify";
import { aggregateReviewStats } from "@t3tools/playbook/statsAggregate";
import { parseAdversarialReviewCounts } from "@t3tools/playbook/statsParse";
import { appendReviewStatRecord } from "@t3tools/playbook/statsStore";

import { loadReviewRecords } from "./ReviewStats.ts";
import { loadReviewSqlInputs } from "./ReviewStatsSqlCache.ts";
import {
  buildRecordFromDelegatedReview,
  buildSubmitterLookupFromRows,
  deriveRepoNameFromWorktree,
  isDelegatedReviewSubagent,
} from "./ReviewStatsThreads.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type TestWindow = {
  readonly id?: string;
  readonly kind?: ServerProviderUsageWindow["kind"];
  readonly usedPercent: number;
  readonly resetsAt?: string;
};

function limitSource(
  accounts: ReadonlyArray<{
    readonly id?: string;
    readonly driver: string;
    readonly plan?: string;
    readonly email?: string;
    readonly windows: ReadonlyArray<TestWindow>;
  }>,
  options?: { readonly origin?: string; readonly id?: string },
): UsageLimitSourceSnapshot {
  const checkedAt = "2026-01-01T00:00:00Z";
  return {
    id: UsageLimitSourceId.make(options?.id ?? "test-hub"),
    kind: "cliproxy",
    label: "Test hub",
    ...(options?.origin ? { origin: options.origin } : {}),
    checkedAt,
    accounts: accounts.map((acc, idx) => ({
      id: acc.id ?? `${acc.driver}-${idx}`,
      driver: ProviderDriverKind.make(acc.driver),
      ...(acc.plan ? { plan: acc.plan } : {}),
      ...(acc.email ? { email: acc.email } : {}),
      usageLimits: {
        checkedAt,
        windows: acc.windows.map((w, wIdx) => ({
          id: w.id ?? (acc.driver === "antigravity" ? `gemini-w${wIdx}` : `w${wIdx}`),
          kind: w.kind ?? ("weekly" as const),
          label: w.id ?? `w${wIdx}`,
          usedPercent: w.usedPercent,
          ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
        })),
      },
    })),
  };
}

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: ServerProvider["status"];
  readonly availability?: ServerProvider["availability"];
  readonly auth?: ServerProvider["auth"];
  readonly windows?: ReadonlyArray<TestWindow>;
  readonly unavailable?: ServerProviderUsageLimits["unavailable"];
}): ServerProvider {
  const checkedAt = "2026-01-01T00:00:00Z";
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    version: "1.0.0",
    status: input.status ?? "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: input.auth ?? { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: input.unavailable
      ? { checkedAt, windows: [], unavailable: input.unavailable }
      : input.windows
        ? {
            checkedAt,
            windows: input.windows.map((w, idx) => ({
              id: w.id ?? `w${idx}`,
              kind: w.kind ?? "weekly",
              label: w.id ?? `w${idx}`,
              usedPercent: w.usedPercent,
              ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
            })),
          }
        : undefined,
  };
}

const FUTURE = "2099-01-01T00:00:00Z";
const PAST = "2020-01-01T00:00:00Z";

afterEach(() => {
  _resetFleetConfigCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("DevtoolsConfig & usage-based review model resolution", () => {
  it("reads defaults when host-config.json is absent and persists updates atomically while preserving unknown keys", () => {
    const dir = makeTempDir("t3-devtools-cfg-");
    const cfgPath = NodePath.join(dir, "host-config.json");
    expect(readDevtoolsHostConfig(cfgPath)).toEqual(DEFAULT_DEVTOOLS_HOST_CONFIG);

    NodeFS.writeFileSync(
      cfgPath,
      JSON.stringify({
        custom_host_flag: "keep-me",
        devdeck: { endpoint_override: "/run/user/1000/devdeck.sock" },
      }),
    );
    const res = writeDevtoolsHostConfig(
      {
        challenge_timeout_s: 300,
        playbook_challenge: {
          default: { provider: "codex", model: "gpt-6.2-astra", effort: "high" },
          fallbacks: [
            { provider: "claudeAgent", model: "claude-sonnet-5-5", effort: "medium" },
            { provider: "antigravity", model: "gemini-4-neon", effort: "medium" },
          ],
          min_remaining_pct: 15,
        },
        guards: { request_timeout_s: 180, grant_ttl_s: 90 },
        jobs: { default_stall_minutes: 20 },
        devdeck: { endpoint_override: "127.0.0.1:3219" },
      },
      cfgPath,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.config.challenge_timeout_s).toBe(300);
    expect(res.config.guards.request_timeout_s).toBe(180);
    expect(res.config.jobs.default_stall_minutes).toBe(20);
    expect("devdeck" in res.config).toBe(false);

    const raw = JSON.parse(NodeFS.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    expect(raw.custom_host_flag).toBe("keep-me");
    // The retired DevDeck endpoint override is never persisted again.
    expect("devdeck" in raw).toBe(false);
  });

  it("picks default first when healthy, and auto-picks highest remaining usage fallback when default is below threshold", () => {
    const limitSources = [
      limitSource([
        { driver: "codex", windows: [{ usedPercent: 96, resetsAt: FUTURE }] },
        { driver: "claudeAgent", windows: [{ usedPercent: 30, resetsAt: FUTURE }] },
        { driver: "claudeAgent", windows: [{ usedPercent: 5, resetsAt: FUTURE }] },
        {
          driver: "antigravity",
          windows: [
            { usedPercent: 25, resetsAt: FUTURE },
            { usedPercent: 99, resetsAt: PAST },
          ],
        },
        { driver: "grok", windows: [{ usedPercent: 12, resetsAt: FUTURE }] },
      ]),
    ];

    const cfg = {
      ...DEFAULT_DEVTOOLS_HOST_CONFIG,
      playbook_challenge: {
        default: { provider: "codex", model: "gpt-6.2-astra", effort: "medium" as const },
        fallbacks: [
          { provider: "antigravity", model: "gemini-4-neon", effort: "medium" as const },
          { provider: "grok", model: "grok-4.7", effort: "high" as const },
          { provider: "claudeAgent", model: "claude-sonnet-5-5", effort: "medium" as const },
        ],
        min_remaining_pct: 10,
      },
    };

    const pbPlan = resolveReviewRolePlan("playbook_challenge", cfg, { limitSources });
    expect(pbPlan.fallbackUsed).toBe(true);
    expect(pbPlan.selected.provider).toBe("grok");
    expect(pbPlan.selected.remainingPct).toBe(88);
    expect(pbPlan.candidates.map((c) => [c.provider, c.remainingPct])).toEqual([
      ["grok", 88],
      ["claudeAgent", 83],
      ["antigravity", 75],
      ["codex", 4],
    ]);

    const sqPlan = resolveReviewRolePlan("ship_queue_review", cfg, { limitSources });
    expect(sqPlan.fallbackUsed).toBe(false);
    expect(sqPlan.selected.provider).toBe("claudeAgent");
    expect(sqPlan.selected.model).toBe("claude-fable-5-2");
    expect(sqPlan.selected.remainingPct).toBe(83);
  });

  it("treats pooled Antigravity as healthy when any pooled Antigravity account has remaining quota", () => {
    const makeAgy = (instanceId: string, usedPercent: number) => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("antigravity"),
      enabled: true,
      installed: true,
      version: "1.5.30",
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-09-03T11:55:00.000Z",
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session" as const,
            label: "Gemini · 5-hour",
            usedPercent,
            resetsAt: FUTURE,
            windowDurationMins: 300,
          },
        ],
      },
    });
    const cfg = {
      ...DEFAULT_DEVTOOLS_HOST_CONFIG,
      playbook_challenge: {
        default: { provider: "antigravity", model: "gemini-4-neon", effort: "high" as const },
        fallbacks: [{ provider: "codex", model: "gpt-6.2-astra", effort: "medium" as const }],
        min_remaining_pct: 10,
      },
    };
    const plan = resolveReviewRolePlan("playbook_challenge", cfg, {
      providers: [makeAgy("antigravity", 100), makeAgy("antigravity_2", 25)],
      antigravityPoolingEnabled: true,
    });
    expect(plan.fallbackUsed).toBe(false);
    expect(plan.selected.provider).toBe("antigravity");
    expect(plan.selected.remainingPct).toBe(75);
    expect(plan.usageRemaining.antigravity).toBe(75);
  });

  it("pools proxy-backed Claude accounts, ignores monthly_spend and unrelated model caps, and keeps Antigravity instances separate", () => {
    const hubOrigin = "https://hub.example.test:8317";
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        auth: { status: "authenticated", type: "customEndpoint", endpoint: hubOrigin },
        unavailable: { reason: "unsupported" },
      }),
      makeProvider({
        instanceId: "antigravity",
        driver: "antigravity",
        windows: [
          { id: "gemini-5h", kind: "session", usedPercent: 95, resetsAt: FUTURE },
          { id: "gemini-weekly", kind: "weekly", usedPercent: 95, resetsAt: FUTURE },
          { id: "3p-weekly", kind: "weekly", usedPercent: 100, resetsAt: FUTURE },
        ],
      }),
      makeProvider({
        instanceId: "antigravity_2",
        driver: "antigravity",
        windows: [
          { id: "gemini-5h", kind: "session", usedPercent: 10, resetsAt: FUTURE },
          { id: "gemini-weekly", kind: "weekly", usedPercent: 15, resetsAt: FUTURE },
          { id: "gemini-argon-weekly", kind: "weekly", usedPercent: 100, resetsAt: FUTURE },
          { id: "3p-weekly", kind: "weekly", usedPercent: 100, resetsAt: FUTURE },
        ],
      }),
    ];
    const limitSources = [
      limitSource(
        [
          {
            driver: "claudeAgent",
            windows: [
              { id: "five_hour", kind: "session", usedPercent: 100, resetsAt: FUTURE },
              { id: "seven_day", kind: "weekly", usedPercent: 20, resetsAt: FUTURE },
              { id: "seven_day_sonnet", kind: "weekly", usedPercent: 100, resetsAt: FUTURE },
              { id: "monthly_spend", kind: "monthly", usedPercent: 100 },
            ],
          },
          {
            driver: "claudeAgent",
            windows: [
              { id: "five_hour", kind: "session", usedPercent: 10, resetsAt: FUTURE },
              { id: "seven_day", kind: "weekly", usedPercent: 20, resetsAt: FUTURE },
              { id: "monthly_spend", kind: "monthly", usedPercent: 100 },
            ],
          },
        ],
        { origin: hubOrigin },
      ),
    ];

    const cfg = {
      ...DEFAULT_DEVTOOLS_HOST_CONFIG,
      ship_queue_review: {
        default: { provider: "claudeAgent", model: "claude-opus-5-5", effort: "medium" as const },
        fallbacks: [
          { provider: "antigravity", model: "gemini-4-neon", effort: "xhigh" as const },
          { provider: "antigravity_2", model: "gemini-4-neon", effort: "xhigh" as const },
        ],
        min_remaining_pct: 10,
      },
    };

    const healthyPlan = resolveReviewRolePlan("ship_queue_review", cfg, {
      providers,
      limitSources,
    });
    expect(healthyPlan.fallbackUsed).toBe(false);
    expect(healthyPlan.selected.provider).toBe("claudeAgent");
    expect(healthyPlan.selected.remainingPct).toBe(45);
    expect(healthyPlan.candidates.map((c) => [c.provider, c.remainingPct, c.healthy])).toEqual([
      ["claudeAgent", 45, true],
      ["antigravity_2", 85, true],
      ["antigravity", 5, false],
    ]);
    expect(healthyPlan.usageRemaining.claudeAgent).toBe(45);
    expect(healthyPlan.usageRemaining.antigravity).toBe(5);
    expect(healthyPlan.usageRemaining.antigravity_2).toBe(85);

    const exhaustedHub = [
      limitSource(
        [
          {
            driver: "claudeAgent",
            windows: [
              { id: "five_hour", kind: "session", usedPercent: 100, resetsAt: FUTURE },
              { id: "seven_day", kind: "weekly", usedPercent: 10, resetsAt: FUTURE },
            ],
          },
          {
            driver: "claudeAgent",
            windows: [
              { id: "five_hour", kind: "session", usedPercent: 0, resetsAt: FUTURE },
              { id: "seven_day", kind: "weekly", usedPercent: 100, resetsAt: FUTURE },
            ],
          },
        ],
        { origin: hubOrigin },
      ),
    ];

    const fallbackPlan = resolveReviewRolePlan("ship_queue_review", cfg, {
      providers,
      limitSources: exhaustedHub,
    });
    expect(fallbackPlan.fallbackUsed).toBe(true);
    expect(fallbackPlan.selected.provider).toBe("antigravity_2");
    expect(fallbackPlan.selected.remainingPct).toBe(85);
    expect(fallbackPlan.reason).toBe("default_below_threshold(0%<10%)");
    expect(fallbackPlan.candidates.map((c) => [c.provider, c.remainingPct])).toEqual([
      ["antigravity_2", 85],
      ["antigravity", 5],
      ["claudeAgent", 0],
    ]);
  });

  it("treats expired or omitted session windows on pooled hub accounts as fresh and respects availability='unavailable'", () => {
    const hubOrigin = "https://hub.example.test:8317";
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        auth: { status: "authenticated", type: "customEndpoint", endpoint: hubOrigin },
        unavailable: { reason: "unsupported" },
      }),
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        availability: "unavailable",
        windows: [{ id: "secondary", kind: "weekly", usedPercent: 10, resetsAt: FUTURE }],
      }),
    ];

    const expiredSessionHub = [
      limitSource(
        [
          {
            driver: "claudeAgent",
            windows: [
              { id: "five_hour", kind: "session", usedPercent: 100, resetsAt: FUTURE },
              { id: "seven_day", kind: "weekly", usedPercent: 10, resetsAt: FUTURE },
            ],
          },
          {
            driver: "claudeAgent",
            windows: [
              { id: "five_hour", kind: "session", usedPercent: 80, resetsAt: PAST },
              { id: "seven_day", kind: "weekly", usedPercent: 10, resetsAt: FUTURE },
            ],
          },
        ],
        { origin: hubOrigin },
      ),
    ];

    const omittedSessionHub = [
      limitSource(
        [
          {
            driver: "claudeAgent",
            windows: [
              { id: "five_hour", kind: "session", usedPercent: 100, resetsAt: FUTURE },
              { id: "seven_day", kind: "weekly", usedPercent: 10, resetsAt: FUTURE },
            ],
          },
          {
            driver: "claudeAgent",
            windows: [{ id: "seven_day", kind: "weekly", usedPercent: 10, resetsAt: FUTURE }],
          },
        ],
        { origin: hubOrigin },
      ),
    ];

    const cfg = {
      ...DEFAULT_DEVTOOLS_HOST_CONFIG,
      ship_queue_review: {
        default: { provider: "claudeAgent", model: "claude-opus-5-5", effort: "medium" as const },
        fallbacks: [{ provider: "codex", model: "gpt-6-astra", effort: "medium" as const }],
        min_remaining_pct: 10,
      },
    };

    const expiredPlan = resolveReviewRolePlan("ship_queue_review", cfg, {
      providers,
      limitSources: expiredSessionHub,
    });
    expect(expiredPlan.selected.provider).toBe("claudeAgent");
    expect(expiredPlan.selected.remainingPct).toBe(50);
    expect(expiredPlan.candidates.find((c) => c.provider === "codex")?.available).toBe(false);

    const omittedPlan = resolveReviewRolePlan("ship_queue_review", cfg, {
      providers,
      limitSources: omittedSessionHub,
    });
    expect(omittedPlan.selected.provider).toBe("claudeAgent");
    expect(omittedPlan.selected.remainingPct).toBe(50);

    // Aged lent readings (>30 min older than source poll) and unpolled expired readings are excluded.
    const nowMs = Date.parse("2026-12-16T12:00:00Z");
    const agedHub: UsageLimitSourceSnapshot[] = [
      {
        id: UsageLimitSourceId.make("aged-hub"),
        kind: "cliproxy",
        label: "Aged hub",
        origin: hubOrigin,
        checkedAt: "2026-12-16T12:00:00Z",
        accounts: [
          {
            id: "stale-lent",
            driver: ProviderDriverKind.make("claudeAgent"),
            usageLimits: {
              checkedAt: "2026-12-16T10:00:00Z",
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "5h",
                  usedPercent: 10,
                  resetsAt: "2026-12-16T15:00:00Z",
                },
              ],
            },
          },
        ],
      },
    ];
    const agedPlan = resolveReviewRolePlan("ship_queue_review", cfg, {
      providers,
      limitSources: agedHub,
      nowMs,
    });
    expect(agedPlan.candidates[0]?.remainingPct).toBeNull();

    const unpolledExpiredHub: UsageLimitSourceSnapshot[] = [
      {
        id: UsageLimitSourceId.make("unpolled-hub"),
        kind: "cliproxy",
        label: "Unpolled hub",
        origin: hubOrigin,
        checkedAt: "2026-12-16T08:00:00Z",
        accounts: [
          {
            id: "never-repolled",
            driver: ProviderDriverKind.make("claudeAgent"),
            usageLimits: {
              checkedAt: "2026-12-16T08:00:00Z",
              windows: [
                {
                  id: "five_hour",
                  kind: "session",
                  label: "5h",
                  usedPercent: 100,
                  resetsAt: "2026-12-16T10:00:00Z",
                },
              ],
            },
          },
        ],
      },
    ];
    const unpolledPlan = resolveReviewRolePlan("ship_queue_review", cfg, {
      providers,
      limitSources: unpolledExpiredHub,
      nowMs,
    });
    expect(unpolledPlan.candidates[0]?.remainingPct).toBeNull();
  });

  it("classifies models into normalized family and lab", () => {
    expect(classifyModel("gpt-6.2-astra (medium)")).toMatchObject({
      model: "gpt-6.2-astra",
      effort: "medium",
      family: "Astra",
      lab: "OpenAI",
    });
    expect(classifyModel("Claude Opus 5.5 high")).toMatchObject({
      family: "Opus",
      lab: "Anthropic",
      effort: "high",
    });
    expect(classifyModel("gemini-4-neon", "antigravity")).toMatchObject({
      family: "Gemini 4",
      lab: "Google",
    });
  });
});

describe("ReviewStats aggregation (reviewer + submitter sides)", () => {
  it("parses adversarial review markdown counts and enriches submitters from T3 thread rows", () => {
    const dir = makeTempDir("t3-devtools-stats-");
    const pbRepoDir = NodePath.join(dir, "playbook", "devtools");
    const shipJobDir = NodePath.join(dir, "jobs", "10999");
    NodeFS.mkdirSync(pbRepoDir, { recursive: true });
    NodeFS.mkdirSync(shipJobDir, { recursive: true });

    NodeFS.writeFileSync(
      NodePath.join(pbRepoDir, "feat-a.1.challenge.json"),
      JSON.stringify({
        acceptable: false,
        repo: "devtools",
        branch: "feat-a",
        commit: "abc123456789",
        reviewer: "gpt-6.2-astra (medium)",
        thread_id: "thread-opus",
        timestamp: "2026-11-21T12:00:00Z",
        bypass_detected: false,
        playbook_friction: false,
        rejected_rises: [],
        defects: [
          { severity: "breaking", file: "a.py", what: "boom" },
          { severity: "high", file: "b.py", what: "bug" },
          { severity: "medium", file: "c.py", what: "meh" },
        ],
      }),
    );

    NodeFS.writeFileSync(
      NodePath.join(shipJobDir, "job.json"),
      JSON.stringify({
        id: "10999",
        repo: "project-a",
        branch: "feat-b",
        thread_id: "thread-opus",
        submitted_at: "2026-11-21T13:00:00Z",
      }),
    );
    NodeFS.writeFileSync(
      NodePath.join(shipJobDir, "adversarial-review.md"),
      [
        "## Adversarial Review",
        "- Reviewer: Claude Fable 5.2 (high)",
        "- Verdict: Ship after fixes",
        "- C1: Auth bypass in token check",
        "- H1: Race in lockfile update",
        "- L1: Typo in hint",
      ].join("\n"),
    );

    const parsedCounts = parseAdversarialReviewCounts(
      "- C1: bad\n- H1: bug\n- M1: nit\n- L1: typo",
    );
    expect(parsedCounts).toEqual({
      breaking: 0,
      critical: 1,
      high: 1,
      medium: 1,
      low: 1,
      info: 0,
      total: 4,
    });

    const lookup = buildSubmitterLookupFromRows([
      {
        thread_id: "thread-opus",
        payload_json: JSON.stringify({
          branch: "feat-a",
          modelSelection: {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
        }),
      },
    ]);

    const records = loadReviewRecords(
      {
        playbookStateDir: NodePath.join(dir, "playbook"),
        shipJobsDir: NodePath.join(dir, "jobs"),
        jsonlPath: NodePath.join(dir, "missing.jsonl"),
      },
      lookup,
    );
    expect(records).toHaveLength(2);

    const bySubmitter = aggregateReviewStats(records, { side: "submitter", by: "model" });
    expect(bySubmitter.totals.total).toBe(6);
    expect(bySubmitter.totals.breaking).toBe(1);
    expect(bySubmitter.totals.critical).toBe(1);
    expect(bySubmitter.totals.high).toBe(2);
    expect(bySubmitter.totals.medium).toBe(1);
    expect(bySubmitter.totals.low).toBe(1);
    expect(bySubmitter.groups[0]?.key).toBe("claude-opus-5-5 (medium)");
    expect(bySubmitter.highlights.topBugSubmitter?.label).toBe("claude-opus-5-5 (medium)");
    expect(bySubmitter.highlights.topBugCatcher?.totalIssues).toBe(3);

    const byPair = aggregateReviewStats(records, { side: "pair", by: "model" });
    expect(byPair.groups.map((g) => g.key)).toContain(
      "claude-opus-5-5 (medium) → gpt-6.2-astra (medium)",
    );
  });

  it("handles review findings regressions: bracket models, validation 400, default-vs-fallback quota, prose hyphens, and subagent exclusion", () => {
    const dir = makeTempDir("devtools-reg-");
    const configPath = NodePath.join(dir, "host-config.json");

    // M4: bracketed model slugs persist; invalid submitted model specs fail instead of silently resetting.
    const bracketWrite = writeDevtoolsHostConfig(
      {
        ship_queue_review: {
          default: { provider: "claudeAgent", model: "claude-opus-5-5[1m]", effort: "high" },
          fallbacks: [],
          min_remaining_pct: 10,
        },
      },
      configPath,
    );
    expect(bracketWrite.ok).toBe(true);
    if (bracketWrite.ok) {
      expect(bracketWrite.config.ship_queue_review.default.model).toBe("claude-opus-5-5[1m]");
    }
    const invalidWrite = writeDevtoolsHostConfig(
      {
        ship_queue_review: {
          default: { provider: "claudeAgent", model: "bad model with spaces!", effort: "high" },
        },
      },
      configPath,
    );
    expect(invalidWrite.ok).toBe(false);

    // M5: default at 9% (< 10% threshold) still beats fallback at 1%.
    const m5LimitSources = [
      limitSource([
        { driver: "codex", windows: [{ usedPercent: 91, resetsAt: FUTURE }] },
        { driver: "claudeAgent", windows: [{ usedPercent: 99, resetsAt: FUTURE }] },
      ]),
    ];
    const plan = resolveReviewRolePlan(
      "playbook_challenge",
      {
        ...DEFAULT_DEVTOOLS_HOST_CONFIG,
        playbook_challenge: {
          default: { provider: "codex", model: "auto:astra", effort: "medium" },
          fallbacks: [{ provider: "claudeAgent", model: "claude-fable-5-2", effort: "high" }],
          min_remaining_pct: 10,
        },
      },
      { limitSources: m5LimitSources },
    );
    expect(plan.selected.provider).toBe("codex");
    expect(plan.fallbackUsed).toBe(false);
    expect(plan.reason).toBe("no_healthier_fallback");

    // M3: prose hyphens ("High-level", "Low-risk") never count as findings.
    const proseCounts = parseAdversarialReviewCounts(
      "High-level overview of changes.\nLow-risk refactor only.\n- No blocking issues found.",
    );
    expect(proseCounts.total).toBe(0);

    // H3: deleted and subagent threads never overwrite the author's model in byWorktree/byBranch.
    const lookup = buildSubmitterLookupFromRows([
      {
        thread_id: "thread-author",
        payload_json: JSON.stringify({
          branch: "feat-x",
          worktreePath: "/data/Dev/repo/wt-x",
          modelSelection: {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
        }),
      },
      {
        thread_id: "thread:delegated-task:review-1",
        payload_json: JSON.stringify({
          branch: "feat-x",
          worktreePath: "/data/Dev/repo/wt-x",
          lineage: { relationshipToParent: "subagent" },
          modelSelection: {
            instanceId: "codex",
            model: "gpt-6.2-astra",
            options: [{ id: "effort", value: "high" }],
          },
        }),
      },
      {
        thread_id: "thread-deleted",
        payload_json: JSON.stringify({
          branch: "feat-x",
          worktreePath: "/data/Dev/repo/wt-x",
          deletedAt: "2026-11-21T15:00:00Z",
          modelSelection: {
            instanceId: "grok",
            model: "grok-4",
          },
        }),
      },
    ]);
    expect(lookup.byWorktree.get("/data/Dev/repo/wt-x")?.model).toBe("claude-opus-5-5");
    expect(lookup.byBranch.get("feat-x")?.model).toBe("claude-opus-5-5");
    // Subagent thread is still indexed in byThreadId so reviewThreadId resolves reviewer models.
    expect(lookup.byThreadId.get("thread:delegated-task:review-1")?.model).toBe("gpt-6.2-astra");
  });

  it("ingests completed delegated review subagents, appends review-stats.jsonl idempotently, and deduplicates with ship-queue jobs", () => {
    const dir = makeTempDir("devtools-delegated-stats-");
    const shipJobDir = NodePath.join(dir, "jobs", "11001");
    const jsonlPath = NodePath.join(dir, "review-stats.jsonl");
    NodeFS.mkdirSync(shipJobDir, { recursive: true });

    expect(isDelegatedReviewSubagent("Act as the review sub-agent for this task.\n\nReview.")).toBe(
      true,
    );
    expect(isDelegatedReviewSubagent("Act as the research sub-agent for this task.")).toBe(false);
    expect(deriveRepoNameFromWorktree("/data/Dev/example-repo/issue-1281")).toBe("example-repo");
    expect(deriveRepoNameFromWorktree("/home/dev/.t3/worktrees/project-a/abc123")).toBe(
      "project-a",
    );

    const lookup = buildSubmitterLookupFromRows([
      {
        thread_id: "parent-thread-1",
        model: "gemini-4-neon",
        instance_id: "antigravity",
        provider: "antigravity",
        default_provider: "antigravity",
        options_json: JSON.stringify([{ id: "effort", value: "high" }]),
        branch: "issue-1281",
        worktree_path: "/data/Dev/example-repo/issue-1281",
        is_subagent: 0,
      },
      {
        thread_id: "thread:delegated-task:rev-abc",
        model: "claude-fable-5-2",
        instance_id: "claudeAgent",
        provider: "claudeAgent",
        default_provider: "claudeAgent",
        options_json: JSON.stringify([{ id: "effort", value: "high" }]),
        branch: "issue-1281",
        worktree_path: "/data/Dev/example-repo/issue-1281",
        is_subagent: 1,
      },
    ]);

    const delegatedRow = {
      subagentId: "node:delegated-task:rev-abc",
      parentThreadId: "parent-thread-1",
      childThreadId: "thread:delegated-task:rev-abc",
      status: "completed",
      startedAt: "2026-11-21T12:00:00.000Z",
      completedAt: "2026-11-21T12:01:30.000Z",
      updatedAt: "2026-11-21T12:01:30.000Z",
      prompt: "Act as the review sub-agent for this task.\n\nReview diff.",
      result: "Verdict: Do not ship\n- H1: Race condition in lockfile\n- M1: Missing retry bound",
      model: "claude-fable-5-2",
      provider: "claudeAgent",
      providerInstanceId: "claudeAgent",
      modelSelection: {
        instanceId: "claudeAgent",
        model: "claude-fable-5-2",
        options: [{ id: "effort", value: "high" }],
      },
    };

    const built = buildRecordFromDelegatedReview(delegatedRow, lookup, "2026-11-01T00:00:00.000Z");
    expect(built).not.toBeNull();
    expect(built?.threadId).toBe("parent-thread-1");
    expect(built?.reviewThreadId).toBe("thread:delegated-task:rev-abc");
    expect(built?.repo).toBe("example-repo");
    expect(built?.durationS).toBe(90);
    expect(built?.submitter.model).toBe("gemini-4-neon");
    expect(built?.reviewer.model).toBe("claude-fable-5-2");
    expect(built?.reviewer.effort).toBe("high");
    expect(built?.counts.high).toBe(1);
    expect(built?.counts.medium).toBe(1);

    // Idempotent append writes once even if called twice.
    expect(appendReviewStatRecord(built!, jsonlPath)).toBe(true);
    expect(appendReviewStatRecord(built!, jsonlPath)).toBe(false);
    const lines = NodeFS.readFileSync(jsonlPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).review_thread_id).toBe("thread:delegated-task:rev-abc");

    // Matching ship-queue job referencing the same review_thread_id deduplicates into ONE record.
    NodeFS.writeFileSync(
      NodePath.join(shipJobDir, "job.json"),
      JSON.stringify({
        id: "11001",
        repo: "example-repo",
        branch: "issue-1281",
        thread_id: "parent-thread-1",
        review_thread_id: "thread:delegated-task:rev-abc",
        submitted_at: "2026-11-21T12:05:00Z",
      }),
    );
    NodeFS.writeFileSync(
      NodePath.join(shipJobDir, "adversarial-review.md"),
      JSON.stringify({
        verdict: "do not ship",
        counts: { breaking: 0, critical: 0, high: 1, medium: 1, low: 0, info: 0 },
      }),
    );

    const merged = loadReviewRecords(
      {
        playbookStateDir: NodePath.join(dir, "pb-none"),
        shipJobsDir: NodePath.join(dir, "jobs"),
        jsonlPath,
      },
      lookup,
      [delegatedRow],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("ship:11001");
    expect(merged[0]?.reviewThreadId).toBe("thread:delegated-task:rev-abc");
    expect(merged[0]?.reviewer.model).toBe("claude-fable-5-2");
    expect(merged[0]?.reviewer.effort).toBe("high");
    expect(merged[0]?.submitter.model).toBe("gemini-4-neon");
    expect(merged[0]?.durationS).toBe(90);
  });

  it("matches unique truncated thread_id prefixes and rejects ambiguous or short prefixes", () => {
    const dir = makeTempDir("devtools-prefix-");
    const pbRepoDir = NodePath.join(dir, "playbook", "demo");
    NodeFS.mkdirSync(pbRepoDir, { recursive: true });
    const base = `thread:delegated-task:command%3Amcp%3A${"a".repeat(86)}%3A`;
    const uniqueFull = `${base}u9`;
    const uniqueTrunc = uniqueFull.slice(0, -1);
    const ambigPrefix = `thread:delegated-task:command%3Amcp%3A${"b".repeat(86)}%3A`;
    const ambigA = `${ambigPrefix}x1`;
    const ambigB = `${ambigPrefix}x2`;
    const shortFull = "thread:delegated-task:short-1234";
    const shortTrunc = shortFull.slice(0, -1);
    const revFull = `thread:delegated-task:command%3Amcp%3A${"c".repeat(86)}%3Ar9`;
    const revTrunc = revFull.slice(0, -1);

    const writeChallenge = (name: string, threadId: string, reviewThreadId = "") => {
      NodeFS.writeFileSync(
        NodePath.join(pbRepoDir, `${name}.1.challenge.json`),
        JSON.stringify({
          acceptable: true,
          repo: "demo",
          branch: name,
          commit: "deadbeef1234",
          reviewer: "unknown",
          thread_id: threadId,
          review_thread_id: reviewThreadId,
          timestamp: "2026-12-01T12:00:00Z",
          defects: [],
        }),
      );
    };
    writeChallenge("unique-match", uniqueTrunc, revTrunc);
    writeChallenge("ambig-match", ambigPrefix);
    writeChallenge("short-match", shortTrunc);

    const mkRow = (threadId: string, model: string, effort: string) => ({
      thread_id: threadId,
      payload_json: JSON.stringify({
        modelSelection: {
          instanceId: "claudeAgent",
          model,
          options: [{ id: "effort", value: effort }],
        },
      }),
    });
    const lookup = buildSubmitterLookupFromRows([
      mkRow(uniqueFull, "claude-opus-5-5", "medium"),
      mkRow(ambigA, "claude-opus-5-5", "medium"),
      mkRow(ambigB, "claude-fable-5-2", "high"),
      mkRow(shortFull, "claude-opus-5-5", "medium"),
      mkRow(revFull, "claude-fable-5-2", "high"),
    ]);
    const records = loadReviewRecords(
      {
        playbookStateDir: NodePath.join(dir, "playbook"),
        shipJobsDir: NodePath.join(dir, "jobs-none"),
        jsonlPath: NodePath.join(dir, "missing.jsonl"),
      },
      lookup,
    );
    const byBranch = new Map(records.map((r) => [r.branch, r]));
    expect(byBranch.get("unique-match")?.submitter).toMatchObject({
      model: "claude-opus-5-5",
      effort: "medium",
    });
    expect(byBranch.get("unique-match")?.reviewer).toMatchObject({
      model: "claude-fable-5-2",
      effort: "high",
    });
    expect(byBranch.get("ambig-match")?.submitter.model).toBe("unknown");
    expect(byBranch.get("short-match")?.submitter.model).toBe("unknown");
  });
});

describe("DevtoolsFleetConfig SSH discovery and sync", () => {
  it("discovers fleet hosts including parent workstation hosts and validates SSH aliases", () => {
    const dir = makeTempDir("devtools-fleet-");
    const ciHostsPath = NodePath.join(dir, "ci-hosts.json");
    NodeFS.writeFileSync(
      ciHostsPath,
      JSON.stringify({
        hosts: [
          { name: "main-box", ssh: null, role: "ci" },
          { name: "worker-1", ssh: "worker-1", role: "ci" },
          { name: "mac-vm", ssh: "mac-vm", role: "ci", on: "MacBook-Air" },
          { name: "bad-host", ssh: "evil;rm -rf /", role: "ci" },
        ],
      }),
    );
    expect(isValidSshAlias("host-b")).toBe(true);
    expect(isValidSshAlias("-oProxyCommand=bad")).toBe(false);
    expect(isValidSshAlias("host;whoami")).toBe(false);

    const hosts = discoverFleetHosts(ciHostsPath);
    expect(hosts.map((h) => ({ name: h.name, ssh: h.ssh, local: h.local }))).toEqual([
      { name: "main-box", ssh: null, local: true },
      { name: "worker-1", ssh: "worker-1", local: false },
      { name: "mac-vm", ssh: "mac-vm", local: false },
      { name: "MacBook-Air", ssh: "MacBook-Air", local: false },
    ]);
  });

  it("reads fleet snapshot and syncs patches to all hosts via SSH while preserving remote keys and handling offline hosts", async () => {
    const dir = makeTempDir("devtools-fleet-sync-");
    const ciHostsPath = NodePath.join(dir, "ci-hosts.json");
    const localCfgPath = NodePath.join(dir, "local-host-config.json");
    NodeFS.writeFileSync(
      ciHostsPath,
      JSON.stringify({
        hosts: [
          { name: "main-box", ssh: null, role: "ci" },
          { name: "worker-ok", ssh: "worker-ok", role: "ci" },
          { name: "worker-down", ssh: "worker-down", role: "ci" },
        ],
      }),
    );

    const remoteFiles = new Map<string, string>([
      ["worker-ok", JSON.stringify({ keep_remote_flag: "yes", challenge_timeout_s: 120 })],
    ]);

    const sshRunner: SshRunner = async (alias, script, opts) => {
      if (alias === "worker-down") {
        return { exitCode: 255, stdout: "", stderr: "ssh: connect to host worker-down refused" };
      }
      if (script.includes("mv -f")) {
        remoteFiles.set(alias, opts?.stdin ?? "");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: remoteFiles.get(alias) ?? "{}", stderr: "" };
    };

    const before = await readFleetConfigSnapshot({
      ciHostsPath,
      localConfigPath: localCfgPath,
      sshRunner,
    });
    expect(before.hosts).toHaveLength(3);
    expect(before.hosts[1]?.reachable).toBe(true);
    expect(before.hosts[1]?.inSyncWithLocal).toBe(false);
    expect(before.hosts[2]?.reachable).toBe(false);

    const writeAll = await writeFleetHostConfig(
      "all",
      {
        challenge_timeout_s: 240,
        targetHost: "all",
      },
      { ciHostsPath, localConfigPath: localCfgPath, sshRunner },
    );
    expect(writeAll.ok).toBe(false);
    expect(writeAll.results.map((r) => ({ host: r.host, ok: r.ok }))).toEqual([
      { host: "main-box", ok: true },
      { host: "worker-ok", ok: true },
      { host: "worker-down", ok: false },
    ]);
    expect(readDevtoolsHostConfig(localCfgPath).challenge_timeout_s).toBe(240);
    const savedRemote = JSON.parse(remoteFiles.get("worker-ok") ?? "{}") as Record<string, unknown>;
    expect(savedRemote.challenge_timeout_s).toBe(240);
    expect(savedRemote.keep_remote_flag).toBe("yes");
    expect("targetHost" in savedRemote).toBe(false);

    // Invalid model spec fails up front without calling SSH.
    let sshCalled = false;
    const rejected = await writeFleetHostConfig(
      "all",
      {
        ship_queue_review: {
          default: { provider: "claudeAgent", model: "bad model!", effort: "high" },
        },
      },
      {
        ciHostsPath,
        localConfigPath: localCfgPath,
        sshRunner: async () => {
          sshCalled = true;
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
      },
    );
    expect(rejected.ok).toBe(false);
    expect(sshCalled).toBe(false);
  });

  it("runs the remote read and write scripts in a real sh: migrates the old remote file once, then writes ~/.local/lib/marscode/host-config.json", async () => {
    const dir = makeTempDir("devtools-fleet-remote-home-");
    const ciHostsPath = NodePath.join(dir, "ci-hosts.json");
    const localCfgPath = NodePath.join(dir, "local-host-config.json");
    const remoteHome = NodePath.join(dir, "remote-home");
    NodeFS.writeFileSync(
      ciHostsPath,
      JSON.stringify({ hosts: [{ name: "worker-1", ssh: "worker-1", role: "ci" }] }),
    );
    const legacy = NodePath.join(remoteHome, ".local", "lib", "ship-queue", "host-config.json");
    NodeFS.mkdirSync(NodePath.dirname(legacy), { recursive: true });
    NodeFS.writeFileSync(legacy, JSON.stringify({ keep_remote_flag: "yes" }));
    const target = NodePath.join(remoteHome, ".local", "lib", "marscode", "host-config.json");

    // Runs each script as SSH would, with the remote host's HOME.
    const sshRunner: SshRunner = async (_alias, script, opts) => {
      const res = NodeChildProcess.spawnSync("sh", ["-c", script], {
        encoding: "utf8",
        input: opts?.stdin ?? "",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: remoteHome },
      });
      return { exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
    };
    const opts = { ciHostsPath, localConfigPath: localCfgPath, sshRunner };

    const snapshot = await readFleetConfigSnapshot(opts);
    const remote = snapshot.hosts.find((h) => h.host.name === "worker-1");
    expect(remote?.reachable).toBe(true);
    expect(remote?.exists).toBe(true);
    expect(remote?.configPath).toBe("~/.local/lib/marscode/host-config.json");
    expect(JSON.parse(NodeFS.readFileSync(target, "utf8"))).toEqual({ keep_remote_flag: "yes" });

    const written = await writeFleetHostConfig(
      "worker-1",
      { challenge_timeout_s: 300, targetHost: "worker-1" },
      opts,
    );
    expect(written.ok).toBe(true);
    const saved = JSON.parse(NodeFS.readFileSync(target, "utf8")) as Record<string, unknown>;
    expect(saved.challenge_timeout_s).toBe(300);
    expect(saved.keep_remote_flag).toBe("yes");
    // The old remote file is left alone and no longer read.
    expect(JSON.parse(NodeFS.readFileSync(legacy, "utf8"))).toEqual({ keep_remote_flag: "yes" });
  });
});

describe("DevtoolsFleetConfigCache startup warmup and drift refresh", () => {
  it("warms once in the background, serves cached remote state with fresh local edits, refreshes on demand, and ignores stale invalidated probes", async () => {
    const dir = makeTempDir("devtools-fleet-cache-");
    const ciHostsPath = NodePath.join(dir, "ci-hosts.json");
    const localCfgPath = NodePath.join(dir, "local-host-config.json");
    NodeFS.writeFileSync(
      ciHostsPath,
      JSON.stringify({
        hosts: [
          { name: "main-box", ssh: null, role: "ci" },
          { name: "worker-1", ssh: "worker-1", role: "ci" },
        ],
      }),
    );
    writeDevtoolsHostConfig({ challenge_timeout_s: 180 }, localCfgPath);

    let sshCalls = 0;
    let remoteTimeout = 180;
    const sshRunner: SshRunner = async () => {
      sshCalls += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ challenge_timeout_s: remoteTimeout }),
        stderr: "",
      };
    };
    const opts = { ciHostsPath, localConfigPath: localCfgPath, sshRunner };

    // 1. Startup warm-up runs SSH once and populates the cache.
    warmFleetConfigCache(opts);
    warmFleetConfigCache(opts); // deduped while in-flight
    const first = await getCachedFleetConfigSnapshot({ options: opts });
    expect(sshCalls).toBe(1);
    expect(first.localConfig.challenge_timeout_s).toBe(180);
    expect(first.hosts[1]?.inSyncWithLocal).toBe(true);

    // 2. Subsequent non-refresh reads skip SSH and still merge fresh local disk edits.
    writeDevtoolsHostConfig({ challenge_timeout_s: 240 }, localCfgPath);
    const cached = await getCachedFleetConfigSnapshot({ options: opts });
    expect(sshCalls).toBe(1);
    expect(cached.localConfig.challenge_timeout_s).toBe(240);
    expect(cached.hosts[1]?.inSyncWithLocal).toBe(false);

    // 3. Explicit refresh re-probes remote SSH hosts and sees updated remote config.
    remoteTimeout = 240;
    const refreshed = await getCachedFleetConfigSnapshot({ refresh: true, options: opts });
    expect(sshCalls).toBe(2);
    expect(refreshed.hosts[1]?.inSyncWithLocal).toBe(true);

    // 4. Invalidating while an older probe is in flight drops its stale result and forces a fresh probe.
    const staleGate = Promise.withResolvers<void>();
    const slowStaleRunner: SshRunner = async () => {
      sshCalls += 1;
      await staleGate.promise;
      return { exitCode: 0, stdout: JSON.stringify({ challenge_timeout_s: 99 }), stderr: "" };
    };
    const stalePromise = getCachedFleetConfigSnapshot({
      refresh: true,
      options: { ...opts, sshRunner: slowStaleRunner },
    });
    invalidateFleetConfigCache();
    remoteTimeout = 300;
    const freshAfterInvalidate = await getCachedFleetConfigSnapshot({
      refresh: true,
      options: opts,
    });
    staleGate.resolve();
    await stalePromise;

    expect(freshAfterInvalidate.hosts[1]?.config?.challenge_timeout_s).toBe(300);
    const afterStaleSettles = await getCachedFleetConfigSnapshot({ options: opts });
    expect(afterStaleSettles.hosts[1]?.config?.challenge_timeout_s).toBe(300);

    // 5. Expired server cache (maxAgeMs exceeded) re-probes SSH on non-refresh reads.
    const callsBeforeExpiry = sshCalls;
    remoteTimeout = 360;
    const afterTtlExpiry = await getCachedFleetConfigSnapshot({ maxAgeMs: 0, options: opts });
    expect(sshCalls).toBe(callsBeforeExpiry + 1);
    expect(afterTtlExpiry.hosts[1]?.config?.challenge_timeout_s).toBe(360);

    // 6. Stale-while-revalidate returns cached snapshot immediately while refreshing SSH in background.
    const swrGate = Promise.withResolvers<void>();
    remoteTimeout = 420;
    let swrCalls = 0;
    const swrRunner: SshRunner = async () => {
      swrCalls += 1;
      await swrGate.promise;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ challenge_timeout_s: remoteTimeout }),
        stderr: "",
      };
    };
    const swrImmediate = await getCachedFleetConfigSnapshot({
      maxAgeMs: 0,
      allowStaleWhileRevalidate: true,
      options: { ...opts, sshRunner: swrRunner },
    });
    expect(swrImmediate.hosts[1]?.config?.challenge_timeout_s).toBe(360);
    expect(swrCalls).toBe(1);
    // Joining the already-in-flight background refresh reuses the single SSH call.
    const swrSettledPromise = getCachedFleetConfigSnapshot({
      maxAgeMs: 0,
      options: { ...opts, sshRunner: swrRunner },
    });
    swrGate.resolve();
    const swrSettled = await swrSettledPromise;
    expect(swrSettled.hosts[1]?.config?.challenge_timeout_s).toBe(420);
    expect(swrCalls).toBe(1);
    const swrUpdated = await getCachedFleetConfigSnapshot({ options: opts });
    expect(swrUpdated.hosts[1]?.config?.challenge_timeout_s).toBe(420);

    // 7. `refresh: true` starts a new SSH call instead of reusing an older in-flight refresh,
    // and editing `ci-hosts.json` invalidates the cached snapshot immediately.
    const forcedRaceGate = Promise.withResolvers<void>();
    let refreshSeq = 0;
    const raceRunner: SshRunner = async () => {
      const mySeq = ++refreshSeq;
      if (mySeq === 1) await forcedRaceGate.promise;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ challenge_timeout_s: mySeq === 1 ? 500 : 550 }),
        stderr: "",
      };
    };
    const oldInFlight = getCachedFleetConfigSnapshot({
      maxAgeMs: 0,
      options: { ...opts, sshRunner: raceRunner },
    });
    const forcedFresh = await getCachedFleetConfigSnapshot({
      refresh: true,
      options: { ...opts, sshRunner: raceRunner },
    });
    expect(forcedFresh.hosts[1]?.config?.challenge_timeout_s).toBe(550);
    forcedRaceGate.resolve();
    await oldInFlight;
    // The older in-flight resolution must not overwrite the newer forced snapshot.
    const afterStaleResolves = await getCachedFleetConfigSnapshot({ options: opts });
    expect(afterStaleResolves.hosts[1]?.config?.challenge_timeout_s).toBe(550);

    // Editing ci-hosts.json removes remote host-b -> cache invalidates immediately.
    NodeFS.writeFileSync(
      ciHostsPath,
      JSON.stringify({ schema: 1, hosts: [{ name: "host-a", ssh: null }] }),
      "utf8",
    );
    const afterManifestEdit = await getCachedFleetConfigSnapshot({ options: opts });
    expect(afterManifestEdit.hosts.map((h) => h.host.name)).toEqual(["host-a"]);

    // Same-size edit to host-config.json within 1s settle window is read fresh.
    NodeFS.writeFileSync(localCfgPath, JSON.stringify({ guards: { grant_ttl_s: 200 } }), "utf8");
    expect(readDevtoolsHostConfig(localCfgPath).guards.grant_ttl_s).toBe(200);
    NodeFS.writeFileSync(localCfgPath, JSON.stringify({ guards: { grant_ttl_s: 450 } }), "utf8");
    expect(readDevtoolsHostConfig(localCfgPath).guards.grant_ttl_s).toBe(450);
  });

  it.effect(
    "ReviewStatsSqlCache handles incremental inserts, same-timestamp updates, and delete reloads",
    () => {
      const t1 = "2026-11-28T10:00:00.000Z";
      const t2 = "2026-11-28T10:05:00.000Z";
      const reviewPayload = (verdict: string) =>
        JSON.stringify({
          prompt: "Act as the review sub-agent for this task.",
          result: `Verdict: ${verdict}\n`,
          model: "claude-opus-5-5",
        });

      return Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            'thread-1', 'proj-1', 'T1', 'codex', 'full-access', 'default',
            ${t1}, ${t1}, '{"branch":"feat/a","worktreePath":"/tmp/wt-a","modelSelection":{"model":"gpt-6-astra"}}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
            started_at, completed_at, updated_at, payload_json
          ) VALUES (
            'sub-1', 'thread-1', 'n1', 'claudeAgent', 'child-1', 'delegated', 'completed',
            ${t1}, ${t1}, ${t1}, ${reviewPayload("approve")}
          )
        `;

        const first = yield* loadReviewSqlInputs(Option.some(sql), true);
        expect(first.lookup?.byThreadId.has("thread-1")).toBe(true);
        expect(first.delegatedReviews?.map((r) => r.subagentId)).toEqual(["sub-1"]);

        // Insert a second completed review with the EXACT SAME updated_at timestamp (`updated_at >= ?`).
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
            started_at, completed_at, updated_at, payload_json
          ) VALUES (
            'sub-2', 'thread-1', 'n2', 'claudeAgent', 'child-2', 'delegated', 'completed',
            ${t1}, ${t1}, ${t1}, ${reviewPayload("block")}
          )
        `;
        const second = yield* loadReviewSqlInputs(Option.some(sql), true);
        expect(second.delegatedReviews?.map((r) => r.subagentId).toSorted()).toEqual([
          "sub-1",
          "sub-2",
        ]);

        // Soft-deleting the thread and removing a subagent drops cnt below cached watermark -> full reload.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${t2}, updated_at = ${t2}
          WHERE thread_id = 'thread-1'
        `;
        yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'sub-2'`;
        const third = yield* loadReviewSqlInputs(Option.some(sql), true);
        expect(third.lookup?.byThreadId.has("thread-1")).toBe(false);
        expect(third.delegatedReviews?.map((r) => r.subagentId)).toEqual(["sub-1"]);

        // Simultaneous delete + insert (keeping counts equal) must still evict deleted rows.
        const t3 = "2026-11-28T10:10:00.000Z";
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            'thread-2', 'proj-1', 'Thread 2', 'codex', 'full-access', 'default',
            ${t2}, ${t2}, '{"modelSelection":{"provider":"codex","model":"gpt-6-astra"}}'
          )
        `;
        const fourth = yield* loadReviewSqlInputs(Option.some(sql), true);
        expect(fourth.lookup?.byThreadId.has("thread-2")).toBe(true);

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${t3}, updated_at = ${t3}
          WHERE thread_id = 'thread-2'
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            'thread-3', 'proj-1', 'Thread 3', 'codex', 'full-access', 'default',
            ${t3}, ${t3}, '{"modelSelection":{"provider":"codex","model":"gpt-6-astra"}}'
          )
        `;
        yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'sub-1'`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
            started_at, completed_at, updated_at, payload_json
          ) VALUES (
            'sub-3', 'thread-3', 'n3', 'claudeAgent', 'child-3', 'delegated', 'completed',
            ${t3}, ${t3}, ${t3}, ${reviewPayload("pass")}
          )
        `;
        const fifth = yield* loadReviewSqlInputs(Option.some(sql), true);
        expect(fifth.lookup?.byThreadId.has("thread-2")).toBe(false);
        expect(fifth.lookup?.byThreadId.has("thread-3")).toBe(true);
        expect(fifth.delegatedReviews?.map((r) => r.subagentId)).toEqual(["sub-3"]);

        // A transient SQLite error must preserve previously cached data instead of wiping it.
        yield* sql`DROP TABLE orchestration_v2_projection_threads`;
        yield* sql`DROP TABLE orchestration_v2_projection_subagents`;
        const afterFailure = yield* loadReviewSqlInputs(Option.some(sql), true);
        expect(afterFailure.lookup?.byThreadId.has("thread-3")).toBe(true);
        expect(afterFailure.delegatedReviews?.map((r) => r.subagentId)).toEqual(["sub-3"]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
    },
  );
});
