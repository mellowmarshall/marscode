// oxlint-disable effecttsgo/node-builtin-import -- Tests PlaybookChallengeService delegation onto @t3tools/playbook/challengeRunner with fake executables.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { PlaybookChallengeReply } from "@t3tools/playbook/challengeReply";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { resolveReviewRolePlan } from "./DevtoolsConfig.ts";
import { DEFAULT_DEVTOOLS_HOST_CONFIG } from "./DevtoolsConfigSchema.ts";
import { makeChallengeModel, planChallengeCandidates } from "./PlaybookChallengeService.ts";

const REPLY: PlaybookChallengeReply = {
  acceptable: true,
  summary: "Meets the standards",
  bypass_detected: false,
  playbook_friction: false,
  violations: [],
  rejected_rises: [],
  rises_accepted: false,
  defects: [],
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(dir: string, name: string, script: string): string {
  const filePath = NodePath.join(dir, name);
  NodeFS.writeFileSync(filePath, script, { mode: 0o755 });
  return filePath;
}

const config = {
  ...DEFAULT_DEVTOOLS_HOST_CONFIG,
  playbook_challenge: {
    default: { provider: "codex_2", model: "auto:astra", effort: "medium" as const },
    fallbacks: [
      { provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" as const },
      { provider: "antigravity_2", model: "gemini-4-neon", effort: "xhigh" as const },
    ],
    min_remaining_pct: 10,
  },
};

describe("PlaybookChallengeService", () => {
  it("maps ranked available candidates with per-instance binaryPath and homePath overrides", () => {
    const plan = resolveReviewRolePlan("playbook_challenge", config, {
      availability: { codex_2: true, claudeAgent: true, antigravity_2: false },
    });
    const providerInstances: ServerSettings["providerInstances"] = {
      [ProviderInstanceId.make("codex_2")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { binaryPath: "/opt/bin/codex", homePath: "/tmp/codex-2" },
      },
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        config: { homePath: "/tmp/claude-1" },
      },
    };
    expect(planChallengeCandidates(plan, providerInstances)).toEqual([
      {
        provider: "codex_2",
        driver: "codex",
        model: "auto:astra",
        effort: "medium",
        isDefault: true,
        binaryPath: "/opt/bin/codex",
        envOverrides: { CODEX_HOME: "/tmp/codex-2" },
      },
      {
        provider: "claudeAgent",
        driver: "claudeAgent",
        model: "claude-opus-5-5",
        effort: "high",
        isDefault: false,
        envOverrides: { CLAUDE_CONFIG_DIR: "/tmp/claude-1" },
      },
    ]);
  });

  it("refuses unisolatable managed, shadow-home, env-injected, antigravity, non-CLI driver, and secondary profile instances", () => {
    const multiConfig = {
      ...DEFAULT_DEVTOOLS_HOST_CONFIG,
      playbook_challenge: {
        default: { provider: "codex_managed", model: "auto:astra", effort: "medium" as const },
        fallbacks: [
          { provider: "codex_shadow", model: "gpt-6-astra", effort: "medium" as const },
          { provider: "codex_env", model: "gpt-6-astra", effort: "medium" as const },
          { provider: "codex_nohome", model: "gpt-6-astra", effort: "medium" as const },
          { provider: "antigravity", model: "gemini-4-neon", effort: "high" as const },
          { provider: "antigravity_2", model: "gemini-4-neon", effort: "high" as const },
          { provider: "codex_proxy", model: "gpt-6-astra", effort: "medium" as const },
          { provider: "work_openai", model: "gpt-6-astra", effort: "medium" as const },
        ],
        min_remaining_pct: 10,
      },
    };
    const plan = resolveReviewRolePlan("playbook_challenge", multiConfig, {
      availability: {
        codex_managed: true,
        codex_shadow: true,
        codex_env: true,
        codex_nohome: true,
        antigravity: true,
        antigravity_2: true,
        codex_proxy: true,
        work_openai: true,
      },
    });
    const providerInstances: ServerSettings["providerInstances"] = {
      [ProviderInstanceId.make("codex_managed")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { setupMode: "managed" },
      },
      [ProviderInstanceId.make("codex_shadow")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { homePath: "/tmp/shared", shadowHomePath: "/tmp/shadow" },
      },
      [ProviderInstanceId.make("codex_env")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { homePath: "/tmp/env-codex" },
        environment: [{ name: "OPENAI_API_KEY", value: "sk-test", sensitive: true }],
      },
      [ProviderInstanceId.make("codex_nohome")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: {},
      },
      [ProviderInstanceId.make("antigravity")]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        config: {},
      },
      [ProviderInstanceId.make("antigravity_2")]: {
        driver: ProviderDriverKind.make("antigravity"),
        enabled: true,
        config: {},
      },
      [ProviderInstanceId.make("codex_proxy")]: {
        driver: ProviderDriverKind.make("opencode"),
        enabled: true,
        config: { homePath: "/tmp/opencode-proxy" },
      },
      [ProviderInstanceId.make("work_openai")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { binaryPath: "~/bin/codex-work", homePath: "/tmp/codex-work" },
      },
    };
    const candidates = planChallengeCandidates(plan, providerInstances);
    expect(candidates).toEqual([
      {
        provider: "work_openai",
        driver: "codex",
        model: "gpt-6-astra",
        effort: "medium",
        isDefault: false,
        binaryPath: NodePath.join(NodeOS.homedir(), "bin", "codex-work"),
        envOverrides: { CODEX_HOME: "/tmp/codex-work" },
      },
    ]);
    // Without ServerSettings metadata, default antigravity is also refused.
    expect(planChallengeCandidates(plan, undefined)).toEqual([]);
  });

  it("delegates ranked candidates to the shared CLI challenge runner and falls back cleanly", async () => {
    const dir = makeTempDir("t3-pb-svc-");
    const binDir = NodePath.join(dir, "bin");
    const codexHome = NodePath.join(dir, "codex-2");
    NodeFS.mkdirSync(binDir, { recursive: true });
    NodeFS.mkdirSync(codexHome, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(codexHome, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.2-astra",
            visibility: "list",
            supported_in_api: true,
            supported_reasoning_levels: [{ effort: "medium" }],
          },
        ],
      }),
    );
    const codexBin = writeExecutable(
      binDir,
      "codex-2",
      `#!/usr/bin/env bash
echo "quota exhausted" >&2
exit 1
`,
    );
    writeExecutable(
      binDir,
      "claude",
      `#!/usr/bin/env bash
cat >/dev/null
printf '%s\\n' '${JSON.stringify({ type: "result", structured_output: REPLY })}'
`,
    );
    const plan = resolveReviewRolePlan("playbook_challenge", config, {
      availability: { codex_2: true, claudeAgent: true, antigravity_2: false },
    });
    const providerInstances: ServerSettings["providerInstances"] = {
      [ProviderInstanceId.make("codex_2")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { binaryPath: codexBin, homePath: codexHome },
      },
    };
    const model = makeChallengeModel(plan, 60, {
      env: { PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: dir },
      providerInstances,
    });
    expect(model).not.toBeNull();
    const answer = await model!({ cwd: dir, prompt: "judge it" });
    expect(answer).toEqual({
      reply: REPLY,
      reviewer: { model: "claude-opus-5-5", provider: "claudeAgent", effort: "high" },
      fallbackUsed: true,
    });
  });

  it("returns null when no candidate is available", () => {
    const plan = resolveReviewRolePlan("playbook_challenge", config, {
      availability: { codex_2: false, claudeAgent: false, antigravity_2: false },
    });
    expect(makeChallengeModel(plan, 60)).toBeNull();
  });

  it("expands pooled Antigravity candidates in ranked order and falls through on quota errors", async () => {
    const agyConfig = {
      ...DEFAULT_DEVTOOLS_HOST_CONFIG,
      playbook_challenge: {
        default: { provider: "antigravity", model: "gemini-4-neon", effort: "high" as const },
        fallbacks: [],
        min_remaining_pct: 10,
      },
    };
    const plan = resolveReviewRolePlan("playbook_challenge", agyConfig, {
      availability: { antigravity: true },
    });
    const attempted: string[] = [];
    const cooledDown: string[] = [];
    const model = makeChallengeModel(plan, 60, {
      antigravityPoolOrder: [
        ProviderInstanceId.make("antigravity_2"),
        ProviderInstanceId.make("antigravity_3"),
      ],
      onAntigravityQuotaError: (instanceId) => {
        cooledDown.push(instanceId);
      },
      runAntigravityCandidate: async ({ instanceId }) => {
        attempted.push(instanceId);
        if (instanceId === "antigravity_2") {
          throw new Error("HTTP 429 quota exhausted");
        }
        return REPLY;
      },
    });
    expect(model).not.toBeNull();
    const answer = await model!({ cwd: "/tmp", prompt: "judge it" });
    expect(attempted).toEqual(["antigravity_2", "antigravity_3"]);
    expect(cooledDown).toEqual(["antigravity_2"]);
    expect(answer).toEqual({
      reply: REPLY,
      reviewer: { model: "gemini-4-neon", provider: "antigravity_3", effort: "high" },
      fallbackUsed: true,
    });
  });

  it("uses per-model pool ordering and skips Antigravity when all pooled accounts are exhausted instead of retrying primary", async () => {
    const dir = makeTempDir("t3-pb-empty-pool-");
    const binDir = NodePath.join(dir, "bin");
    NodeFS.mkdirSync(binDir, { recursive: true });
    writeExecutable(
      binDir,
      "claude",
      `#!/usr/bin/env bash
cat >/dev/null
printf '%s\\n' '${JSON.stringify({ type: "result", structured_output: REPLY })}'
`,
    );
    const agyThenClaude = {
      ...DEFAULT_DEVTOOLS_HOST_CONFIG,
      playbook_challenge: {
        default: { provider: "antigravity", model: "gemini-4-neon", effort: "high" as const },
        fallbacks: [
          { provider: "antigravity", model: "gemini-4-carbon", effort: "medium" as const },
          { provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" as const },
        ],
        min_remaining_pct: 10,
      },
    };
    const plan = resolveReviewRolePlan("playbook_challenge", agyThenClaude, {
      availability: { antigravity: true, claudeAgent: true },
    });
    const attempted: Array<{ instanceId: string; model: string }> = [];
    const model = makeChallengeModel(plan, 60, {
      env: { PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: dir },
      antigravityPoolOrderByModel: new Map([
        ["gemini-4-neon", []],
        ["gemini-4-carbon", [ProviderInstanceId.make("antigravity_2")]],
      ]),
      runAntigravityCandidate: async ({ instanceId, model: modelSlug }) => {
        attempted.push({ instanceId, model: modelSlug });
        throw new Error("HTTP 429 quota exhausted");
      },
    });
    expect(model).not.toBeNull();
    const answer = await model!({ cwd: dir, prompt: "judge it" });
    expect(attempted).toEqual([{ instanceId: "antigravity_2", model: "gemini-4-carbon" }]);
    expect(answer).toEqual({
      reply: REPLY,
      reviewer: { model: "claude-opus-5-5", provider: "claudeAgent", effort: "high" },
      fallbackUsed: true,
    });
  });
});
