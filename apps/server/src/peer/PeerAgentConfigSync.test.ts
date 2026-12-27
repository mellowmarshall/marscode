import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Toolkit from "effect/ai/Toolkit";

import type { McpClientSession } from "../auth/EnvironmentAuth.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { prepareAntigravityProfile } from "../provider/antigravityAuthSupport.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerAgentConfigSync from "./PeerAgentConfigSync.ts";
import { applyIncomingAgentConfigFiles } from "./PeerAgentConfigSyncApply.ts";
import { collectSyncableAgentConfigFiles } from "./PeerAgentConfigSyncPortable.ts";
import {
  classifyAgentConfigPath,
  extractReferencedCompanionDocs,
  isPathWithinRoot,
  isSafeAgentConfigContent,
  isValidRuleLinkTarget,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_SKILL_BYTES,
  normalizeSyncMtimeMs,
} from "./PeerAgentConfigSyncRules.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const hub = descriptorOf("environment-hub", "Hub", { linkAgentConfigSync: true });
const spoke = descriptorOf("environment-spoke", "Spoke", { linkAgentConfigSync: true });
const oldSpoke = descriptorOf("environment-old-spoke", "Old Spoke");
const NoTools = Toolkit.make();

const fakePeerCaller = (access: McpClientSession["access"] = "full-access"): McpClientSession => ({
  sessionId: AuthSessionId.make("session-1"),
  label: "Hub",
  access,
  peerLink: true,
});

const OCT_10_MS = Date.UTC(2026, 9, 10, 12, 0, 0);
const OCT_13_MS = Date.UTC(2026, 9, 13, 12, 0, 0);
const DEC_19_MS = Date.UTC(2026, 11, 19, 12, 0, 0);
const DEC_20_MS = Date.UTC(2026, 11, 20, 12, 0, 0);
const toSec = (ms: number) => Math.floor(ms / 1000);

const syntheticGitHubPat = () => ["ghp", "_", "1234567890abcdefghij1234567890"].join("");
const syntheticBearer = () =>
  ["Authorization: Bearer ", "eyJhbGciOiJIUzI1NiIs", "InR5cCI6IkpXVCJ9"].join("");
const syntheticRedisUri = () => ["redis://", ":super", "secret@cache.internal:6379"].join("");
const syntheticPgUri = () =>
  ["postgres://admin:", "super", "secret@db.internal:5432/prod"].join("");

it("classifyAgentConfigPath enforces strict paths, case collisions, reserved names, and nested exclusions", () => {
  expect(classifyAgentConfigPath("AGENTS.md")).toEqual({ kind: "root-rule" });
  expect(classifyAgentConfigPath(".gemini/config/AGENTS.md")).toEqual({ kind: "root-rule" });
  expect(classifyAgentConfigPath(".gemini/config/GEMINI.md")).toEqual({ kind: "root-rule" });
  expect(classifyAgentConfigPath(".claude/CLAUDE.md")).toEqual({ kind: "root-rule" });
  expect(classifyAgentConfigPath(".codex/AGENTS.md")).toEqual({ kind: "root-rule" });
  expect(classifyAgentConfigPath("DEV_GUIDE.md")).toEqual({ kind: "companion-doc" });
  expect(classifyAgentConfigPath(".gemini/config/rules/style.md")).toEqual({
    kind: "antigravity-rule",
  });
  expect(classifyAgentConfigPath(".gemini/config/skills/code-search/SKILL.md")).toEqual({
    kind: "skill-file",
    root: ".gemini/config/skills",
    skillName: "code-search",
    isSkillManifest: true,
  });
  expect(classifyAgentConfigPath(".codex/skills/review/references/checklist.md")).toEqual({
    kind: "skill-file",
    root: ".codex/skills",
    skillName: "review",
    isSkillManifest: false,
  });

  for (const rejected of [
    "",
    "/etc/passwd",
    "../AGENTS.md",
    ".gemini/config/../../AGENTS.md",
    "C:\\AGENTS.md",
    ".ssh/id_rsa",
    "agents.md",
    "claude.md",
    "gemini.md",
    "CON.md",
    "NUL.md",
    "com1.md",
    "SECRETS.md",
    "api_key.md",
    "tokens.md",
    ".env",
    ".gemini/config/hooks.json",
    ".gemini/config/mcp_config.json",
    ".gemini/config/skills/.system/SKILL.md",
    ".claude/skills/.trash/foo/SKILL.md",
    ".claude/skills/synced/SKILL.md",
    ".gemini/config/skills/demo./SKILL.md",
    ".gemini/config/skills/demo/node_modules/pkg/README.md",
    ".gemini/config/skills/demo/dist/README.md",
    ".gemini/config/skills/demo/scripts/run.sh",
    ".gemini/config/skills/demo/scripts/run.py",
    ".gemini/config/skills/demo/hooks.json",
    ".gemini/config/skills/demo/SKILL.md:Zone.Identifier",
    ".gemini/config/rules/script.sh",
    "notes.txt",
  ]) {
    expect(classifyAgentConfigPath(rejected), rejected).toBeNull();
  }

  expect(isValidRuleLinkTarget(".gemini/config/AGENTS.md", "AGENTS.md")).toBe(true);
  expect(isValidRuleLinkTarget("AGENTS.md", "AGENTS.md")).toBe(false);
  expect(isValidRuleLinkTarget(".gemini/config/AGENTS.md", "DEV_GUIDE.md")).toBe(false);
  expect(isValidRuleLinkTarget(".gemini/config/skills/code-search/SKILL.md", "AGENTS.md")).toBe(
    false,
  );
  expect(isPathWithinRoot("/AGENTS.md", "/", "linux", "/")).toBe(true);
  expect(normalizeSyncMtimeMs(1e300, 0)).toBe(Date.UTC(2100, 0, 1));
});

it("extractReferencedCompanionDocs and isSafeAgentConfigContent filter secrets and unsafe names", () => {
  const docs = extractReferencedCompanionDocs(
    "Read `~/DEV_GUIDE.md` and ~/TEAM_GUIDE.md, ignore ~/SECRETS.md, ~/agents.md, and ~/sub/doc.md",
  );
  expect([...docs]).toEqual(["DEV_GUIDE.md", "TEAM_GUIDE.md"]);

  expect(
    isSafeAgentConfigContent("# Global Rules\nAuthorization: Bearer ${API_TOKEN}\nUse `watcher`."),
  ).toBe(true);
  expect(isSafeAgentConfigContent("-----BEGIN OPENSSH PRIVATE KEY-----\nabc")).toBe(false);
  expect(isSafeAgentConfigContent("-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc")).toBe(false);
  expect(isSafeAgentConfigContent(`token = ${syntheticGitHubPat()}`)).toBe(false);
  expect(isSafeAgentConfigContent(syntheticBearer())).toBe(false);
  expect(isSafeAgentConfigContent(syntheticPgUri())).toBe(false);
  expect(isSafeAgentConfigContent(syntheticRedisUri())).toBe(false);
  expect(isSafeAgentConfigContent("binary\0content")).toBe(false);
  expect(isSafeAgentConfigContent("a".repeat(MAX_SYNC_FILE_BYTES + 1))).toBe(false);
});

it.layer(NodeServices.layer)("PeerAgentConfigSync collection and application", (it) => {
  it.effect(
    "collects rules, referenced docs, and portable skills while confining descendants and skipping escapes, nested node_modules, scripts, secrets, and oversized skills",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-collect-" });
        const home = path.join(root, "home");
        const outside = path.join(root, "outside");
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.makeDirectory(outside, { recursive: true });

        const agentsPath = path.join(home, "AGENTS.md");
        yield* fs.writeFileString(
          agentsPath,
          "# Global Instructions\nRead `~/DEV_GUIDE.md` before work.\n",
        );
        yield* fs.utimes(agentsPath, toSec(DEC_19_MS), toSec(DEC_19_MS));

        yield* fs.writeFileString(path.join(home, "DEV_GUIDE.md"), "# Dev Guide\n");
        yield* fs.writeFileString(path.join(home, "UNREFERENCED.md"), "Private scratch notes\n");
        yield* fs.writeFileString(path.join(home, "private.txt"), "private home file\n");
        yield* fs.makeDirectory(path.join(home, ".gemini", "config", "rules"), { recursive: true });
        yield* fs.writeFileString(
          path.join(home, ".gemini", "config", "rules", "custom.md"),
          "# Custom Rule\n",
        );

        if (symlinksSupported) {
          yield* fs.symlink(agentsPath, path.join(home, ".gemini", "config", "AGENTS.md"));
        }

        // Portable skill with markdown, disallowed script, nested node_modules, and in-home symlink escape/loop
        const skillDir = path.join(home, ".gemini", "config", "skills", "code-search");
        yield* fs.makeDirectory(path.join(skillDir, "scripts"), { recursive: true });
        yield* fs.makeDirectory(path.join(skillDir, "node_modules", "dep"), { recursive: true });
        yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), "---\nname: code-search\n---\n");
        yield* fs.writeFileString(
          path.join(skillDir, "scripts", "helper.sh"),
          "#!/bin/sh\necho hi",
        );
        yield* fs.writeFileString(
          path.join(skillDir, "node_modules", "dep", "README.md"),
          "dependency readme\n",
        );
        if (symlinksSupported) {
          yield* fs.symlink(home, path.join(skillDir, "home-escape"));
          yield* fs.symlink(skillDir, path.join(skillDir, "self-loop"));
        }

        // Skill with secret content -> skipped
        const secretSkill = path.join(home, ".gemini", "config", "skills", "leaky");
        yield* fs.makeDirectory(secretSkill, { recursive: true });
        yield* fs.writeFileString(
          path.join(secretSkill, "SKILL.md"),
          `key: ${syntheticGitHubPat()}\n`,
        );

        // Oversized skill -> skipped while smaller skills still sync
        const hugeSkill = path.join(home, ".codex", "skills", "huge-skill");
        yield* fs.makeDirectory(hugeSkill, { recursive: true });
        yield* fs.writeFileString(path.join(hugeSkill, "SKILL.md"), "---\nname: huge\n---\n");
        const chunk = "x".repeat(50 * 1024);
        for (let i = 0; i < Math.ceil(MAX_SYNC_SKILL_BYTES / chunk.length) + 1; i += 1) {
          yield* fs.writeFileString(path.join(hugeSkill, `part-${i}.md`), chunk);
        }

        // External skill symlink leaving $HOME -> skipped
        if (symlinksSupported) {
          const extSkill = path.join(outside, "machine-only");
          yield* fs.makeDirectory(extSkill, { recursive: true });
          yield* fs.writeFileString(path.join(extSkill, "SKILL.md"), "machine only\n");
          yield* fs.symlink(
            extSkill,
            path.join(home, ".gemini", "config", "skills", "machine-only"),
          );
        }

        const collected = yield* collectSyncableAgentConfigFiles(home, "linux", DEC_20_MS);
        const paths = collected.map((item) => item.path);
        expect(paths).toContain("AGENTS.md");
        expect(paths).toContain("DEV_GUIDE.md");
        expect(paths).toContain(".gemini/config/rules/custom.md");
        expect(paths).toContain(".gemini/config/skills/code-search/SKILL.md");
        expect(paths).not.toContain("UNREFERENCED.md");
        expect(paths).not.toContain(".gemini/config/skills/code-search/scripts/helper.sh");
        expect(paths).not.toContain(".gemini/config/skills/code-search/node_modules/dep/README.md");
        expect(paths).not.toContain(".gemini/config/skills/code-search/home-escape/private.txt");
        expect(paths).not.toContain(".gemini/config/skills/code-search/self-loop/SKILL.md");
        expect(paths).not.toContain(".gemini/config/skills/leaky/SKILL.md");
        expect(paths).not.toContain(".codex/skills/huge-skill/SKILL.md");
        expect(paths).not.toContain(".gemini/config/skills/machine-only/SKILL.md");

        if (symlinksSupported) {
          const configAgents = collected.find((item) => item.path === ".gemini/config/AGENTS.md");
          expect(configAgents?.linkTarget).toBe("AGENTS.md");
          expect(configAgents?.mtimeMs).toBe(DEC_19_MS);
        }
      }),
  );

  it.effect(
    "enforces last-writer-wins by mtime, upgrades stale static rule copies, blocks stale companion-doc injection, and handles concurrent applies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-apply-" });
        const spokeHome = path.join(root, "spoke");
        yield* fs.makeDirectory(path.join(spokeHome, ".gemini", "config"), { recursive: true });

        const spokeAgents = path.join(spokeHome, "AGENTS.md");
        const spokeConfigAgents = path.join(spokeHome, ".gemini", "config", "AGENTS.md");
        yield* fs.writeFileString(spokeAgents, "stale oct 10 rules\n");
        yield* fs.utimes(spokeAgents, toSec(OCT_10_MS), toSec(OCT_10_MS));
        yield* fs.writeFileString(spokeConfigAgents, "stale oct 13 copy\n");
        yield* fs.utimes(spokeConfigAgents, toSec(OCT_13_MS), toSec(OCT_13_MS));

        const incomingNewer = [
          {
            path: "AGENTS.md",
            content: "dec 19 rules\nRead `~/DEV_GUIDE.md`.\n",
            mtimeMs: DEC_19_MS,
          },
          {
            path: ".gemini/config/AGENTS.md",
            content: "dec 19 rules\nRead `~/DEV_GUIDE.md`.\n",
            mtimeMs: DEC_19_MS,
            linkTarget: "AGENTS.md",
          },
          {
            path: "DEV_GUIDE.md",
            content: "dev guide\n",
            mtimeMs: DEC_19_MS,
          },
          {
            path: "UNREFERENCED.md",
            content: "should not write\n",
            mtimeMs: DEC_19_MS,
          },
        ];

        const first = yield* applyIncomingAgentConfigFiles({
          files: incomingNewer,
          homeDir: spokeHome,
          platform: "linux",
          nowMs: DEC_20_MS,
        });
        expect(first.applied).toEqual(["AGENTS.md", ".gemini/config/AGENTS.md", "DEV_GUIDE.md"]);
        expect(first.skipped).toEqual(["UNREFERENCED.md"]);
        expect(yield* fs.readFileString(spokeAgents)).toBe(
          "dec 19 rules\nRead `~/DEV_GUIDE.md`.\n",
        );
        expect(yield* fs.exists(path.join(spokeHome, "UNREFERENCED.md"))).toBe(false);
        if (symlinksSupported) {
          expect(yield* fs.readLink(spokeConfigAgents)).toBe(spokeAgents);
        }

        // Re-applying the same payload is a clean no-op
        const second = yield* applyIncomingAgentConfigFiles({
          files: incomingNewer,
          homeDir: spokeHome,
          platform: "linux",
          nowMs: DEC_20_MS,
        });
        expect(second.applied).toEqual([]);

        // Stale root-rule must NOT overwrite newer rules AND must NOT authorize an injected companion doc
        const stalePush = yield* applyIncomingAgentConfigFiles({
          files: [
            {
              path: "AGENTS.md",
              content: "stale oct 10\nRead ~/INJECTED.md\n",
              mtimeMs: OCT_10_MS,
            },
            { path: "INJECTED.md", content: "injected\n", mtimeMs: DEC_19_MS },
            {
              path: ".gemini/config/skills/orphan/references/note.md",
              content: "orphan without SKILL.md\n",
              mtimeMs: DEC_19_MS,
            },
          ],
          homeDir: spokeHome,
          platform: "linux",
          nowMs: DEC_20_MS,
        });
        expect(stalePush.applied).toEqual([]);
        expect(yield* fs.exists(path.join(spokeHome, "INJECTED.md"))).toBe(false);
        expect(
          yield* fs.exists(
            path.join(spokeHome, ".gemini", "config", "skills", "orphan", "references", "note.md"),
          ),
        ).toBe(false);

        // Future timestamps clamp to nowMs and concurrent applies race cleanly
        const futureMs = DEC_20_MS + 7 * 24 * 60 * 60 * 1000;
        const [r1, r2] = yield* Effect.all(
          [
            applyIncomingAgentConfigFiles({
              files: [
                {
                  path: ".gemini/config/skills/concurrent/SKILL.md",
                  content: "---\nname: concurrent\n---\n",
                  mtimeMs: futureMs,
                },
              ],
              homeDir: spokeHome,
              platform: "linux",
              nowMs: DEC_20_MS,
            }),
            applyIncomingAgentConfigFiles({
              files: [
                {
                  path: ".gemini/config/skills/concurrent/SKILL.md",
                  content: "---\nname: concurrent\n---\n",
                  mtimeMs: futureMs,
                },
              ],
              homeDir: spokeHome,
              platform: "linux",
              nowMs: DEC_20_MS,
            }),
          ],
          { concurrency: "unbounded" },
        );
        expect(r1.applied.length + r2.applied.length).toBeGreaterThanOrEqual(1);
        const skillStat = yield* fs.stat(
          path.join(spokeHome, ".gemini", "config", "skills", "concurrent", "SKILL.md"),
        );
        expect(Option.getOrUndefined(skillStat.mtime)?.getTime()).toBe(DEC_20_MS);
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "preserves content on opposite-direction rule symlinks (no ELOOP) and fails closed on unreadable files and directory symlinks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-safety-" });
        const spokeHome = path.join(root, "spoke");
        yield* fs.makeDirectory(path.join(spokeHome, ".gemini", "config"), { recursive: true });

        // Opposite-direction symlinks: spoke has real file at .gemini/config/AGENTS.md and AGENTS.md -> .gemini/config/AGENTS.md
        const spokeConfigAgents = path.join(spokeHome, ".gemini", "config", "AGENTS.md");
        const spokeAgents = path.join(spokeHome, "AGENTS.md");
        yield* fs.writeFileString(spokeConfigAgents, "# Shared Rules\n");
        yield* fs.utimes(spokeConfigAgents, toSec(DEC_19_MS), toSec(DEC_19_MS));
        yield* fs.symlink(spokeConfigAgents, spokeAgents);

        // Hub pushes AGENTS.md as real file and .gemini/config/AGENTS.md with linkTarget: "AGENTS.md"
        const oppositeResult = yield* applyIncomingAgentConfigFiles({
          files: [
            { path: "AGENTS.md", content: "# Shared Rules\n", mtimeMs: DEC_19_MS },
            {
              path: ".gemini/config/AGENTS.md",
              content: "# Shared Rules\n",
              mtimeMs: DEC_19_MS,
              linkTarget: "AGENTS.md",
            },
          ],
          homeDir: spokeHome,
          platform: "linux",
          nowMs: DEC_20_MS,
        });
        expect(oppositeResult.applied).toEqual([]);
        expect(yield* fs.readFileString(spokeAgents)).toBe("# Shared Rules\n");
        expect(yield* fs.readFileString(spokeConfigAgents)).toBe("# Shared Rules\n");

        // In-home directory symlink at targetPath must NOT be overwritten
        const subDir = path.join(spokeHome, "real-dir");
        yield* fs.makeDirectory(subDir, { recursive: true });
        yield* fs.symlink(subDir, path.join(spokeHome, "CLAUDE.md"));

        // Unreadable existing file must NOT be overwritten
        const unreadable = path.join(spokeHome, "GEMINI.md");
        yield* fs.writeFileString(unreadable, "# Protected Newer\n");
        yield* fs.utimes(unreadable, toSec(DEC_20_MS), toSec(DEC_20_MS));
        yield* fs.chmod(unreadable, 0o000);

        const safetyResult = yield* applyIncomingAgentConfigFiles({
          files: [
            { path: "CLAUDE.md", content: "# Should not clobber dir link\n", mtimeMs: DEC_19_MS },
            { path: "GEMINI.md", content: "# Should not clobber unreadable\n", mtimeMs: DEC_19_MS },
          ],
          homeDir: spokeHome,
          platform: "linux",
          nowMs: DEC_20_MS,
        });
        yield* fs.chmod(unreadable, 0o644);
        expect(safetyResult.applied).toEqual([]);
        expect((yield* fs.lstat(path.join(spokeHome, "CLAUDE.md"))).type).toBe("SymbolicLink");
        expect(yield* fs.readFileString(unreadable)).toBe("# Protected Newer\n");
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "refuses symlink escapes on parent directories and target files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-escape-" });
        const home = path.join(root, "home");
        const outside = path.join(root, "outside");
        yield* fs.makeDirectory(path.join(home, ".gemini"), { recursive: true });
        yield* fs.makeDirectory(outside, { recursive: true });

        const outsideFile = path.join(outside, "victim.md");
        yield* fs.writeFileString(outsideFile, "untouched\n");
        yield* fs.symlink(outsideFile, path.join(home, "AGENTS.md"));
        yield* fs.symlink(outside, path.join(home, ".gemini", "config"));

        const result = yield* applyIncomingAgentConfigFiles({
          files: [
            { path: "AGENTS.md", content: "overwritten\n", mtimeMs: DEC_19_MS },
            { path: ".gemini/config/GEMINI.md", content: "escaped\n", mtimeMs: DEC_19_MS },
          ],
          homeDir: home,
          platform: "linux",
          nowMs: DEC_20_MS,
        });
        expect(result.applied).toEqual([]);
        expect(result.skipped).toEqual(["AGENTS.md", ".gemini/config/GEMINI.md"]);
        expect(yield* fs.readFileString(outsideFile)).toBe("untouched\n");
        expect(yield* fs.exists(path.join(outside, "GEMINI.md"))).toBe(false);
      }),
  );

  it.effect("refuses non-full-access links and managed-policy denials", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-policy-" });

      const runWithPolicy = (policy: ManagedPolicySummary | undefined, caller: McpClientSession) =>
        PeerAgentConfigSync.PeerAgentConfigSyncReceiver.pipe(
          Effect.flatMap((receiver) =>
            receiver.apply(caller, {
              files: [{ path: "AGENTS.md", content: "rules\n", mtimeMs: DEC_19_MS }],
            }),
          ),
          Effect.provide(
            PeerAgentConfigSync.layerReceiver.pipe(
              Layer.provide(ServerSettings.layerTest({}, policy)),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(NodeServices.layer),
            ),
          ),
          Effect.flip,
        );

      const nonFull = yield* runWithPolicy(undefined, fakePeerCaller("auto"));
      expect(nonFull._tag).toBe("PeerAgentConfigSyncRefused");
      if (nonFull._tag === "PeerAgentConfigSyncRefused") {
        expect(nonFull.reason).toBe("not_a_full_access_link");
      }

      const nonPeer = yield* runWithPolicy(undefined, {
        ...fakePeerCaller("full-access"),
        peerLink: false,
      });
      expect(nonPeer._tag).toBe("PeerAgentConfigSyncRefused");
      if (nonPeer._tag === "PeerAgentConfigSyncRefused") {
        expect(nonPeer.reason).toBe("not_a_full_access_link");
      }

      const disabledLinks = yield* runWithPolicy(
        {
          organization: "Test Org",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        },
        fakePeerCaller("full-access"),
      );
      expect(disabledLinks._tag).toBe("PeerAgentConfigSyncRefused");
      if (disabledLinks._tag === "PeerAgentConfigSyncRefused") {
        expect(disabledLinks.reason).toBe("disabled");
      }

      const limitedMode = yield* runWithPolicy(
        {
          organization: "Test Org",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
        fakePeerCaller("full-access"),
      );
      expect(limitedMode._tag).toBe("PeerAgentConfigSyncRefused");
      if (limitedMode._tag === "PeerAgentConfigSyncRefused") {
        expect(limitedMode.reason).toBe("not_a_full_access_link");
      }
    }),
  );
});

const servePeerWithHome = (
  descriptor: ExecutionEnvironmentDescriptor,
  homeDir: string,
  withBodyLimit = false,
) =>
  servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
    withBodyLimit ? ServerHttp.layerApiBodyLimit : Layer.empty,
  ).pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));

it.effect(
  "syncs rules and skills over a full-access peer link under API body limit, rejects browser Origin, and wires Antigravity profiles",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-e2e-" });
        const hubHome = path.join(root, "hub-home");
        const spokeHome = path.join(root, "spoke-home");
        const spokeProfile = path.join(root, "spoke-antigravity-profile");
        yield* fs.makeDirectory(path.join(hubHome, ".gemini", "config", "skills", "code-search"), {
          recursive: true,
        });
        yield* fs.makeDirectory(spokeHome, { recursive: true });

        const hubAgents = path.join(hubHome, "AGENTS.md");
        yield* fs.writeFileString(hubAgents, "# Fleet Rules\nRead `~/DEV_GUIDE.md`.\n");
        yield* fs.utimes(hubAgents, toSec(DEC_19_MS), toSec(DEC_19_MS));
        yield* fs.writeFileString(path.join(hubHome, "DEV_GUIDE.md"), "# Dev Rules\n");
        if (symlinksSupported) {
          yield* fs.symlink(hubAgents, path.join(hubHome, ".gemini", "config", "AGENTS.md"));
          yield* fs.symlink(hubAgents, path.join(hubHome, ".gemini", "config", "GEMINI.md"));
        } else {
          yield* fs.writeFileString(
            path.join(hubHome, ".gemini", "config", "AGENTS.md"),
            "# Fleet Rules\nRead `~/DEV_GUIDE.md`.\n",
          );
        }
        yield* fs.writeFileString(
          path.join(hubHome, ".gemini", "config", "skills", "code-search", "SKILL.md"),
          "---\nname: code-search\ndescription: search\n---\n",
        );

        // Add quote/newline-heavy skill files near the raw cap to prove serialized JSON stays below 1 MiB API_MAX_BODY_BYTES
        const heavyContent = '"line"\n'.repeat(8500);
        for (let idx = 0; idx < 12; idx += 1) {
          const heavyDir = path.join(hubHome, ".codex", "skills", `heavy-${idx}`);
          yield* fs.makeDirectory(heavyDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(heavyDir, "SKILL.md"),
            `---\nname: heavy-${idx}\n---\n`,
          );
          yield* fs.writeFileString(path.join(heavyDir, "guide.md"), heavyContent);
        }

        const peer = yield* servePeerWithHome(spoke, spokeHome, true);
        const hubContext = yield* Layer.build(
          layerLinkingEnvironment(hub).pipe(
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
          ),
        );
        const links = Context.get(hubContext, PeerLinks.PeerLinks);
        yield* linkTo(links, peer, "full-access");

        const syncContext = yield* PeerAgentConfigSync.makeLayer({
          localScanInterval: "1 hour",
          pendingRetryInterval: "1 hour",
          periodicSyncInterval: "6 hours",
        }).pipe(
          Layer.provide(Layer.succeedContext(hubContext)),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
          Layer.build,
        );
        const sync = Context.get(syncContext, PeerAgentConfigSync.PeerAgentConfigSync);
        yield* sync.syncNow;

        expect(yield* fs.readFileString(path.join(spokeHome, "AGENTS.md"))).toContain(
          "# Fleet Rules",
        );
        expect(yield* fs.readFileString(path.join(spokeHome, "DEV_GUIDE.md"))).toContain(
          "# Dev Rules",
        );
        expect(
          yield* fs.readFileString(
            path.join(spokeHome, ".gemini", "config", "skills", "code-search", "SKILL.md"),
          ),
        ).toContain("name: code-search");

        // Antigravity profile preparation on the synced spoke immediately loads global rules & skills
        yield* prepareAntigravityProfile({
          profileDirectory: spokeProfile,
          userHome: spokeHome,
        });
        expect(yield* fs.readFileString(path.join(spokeProfile, "config", "AGENTS.md"))).toContain(
          "# Fleet Rules",
        );
        expect(
          yield* fs.readFileString(path.join(spokeProfile, "config", "skills.json")),
        ).toContain(path.join(spokeHome, ".gemini", "config", "skills"));

        // Browser Origin header is rejected on the peer sync route
        const resolved = yield* links.resolve(spoke.environmentId);
        const browserStatus = yield* HttpClient.execute(
          HttpClientRequest.post(`${peer.url}/api/peer-link/agent-config-sync`).pipe(
            HttpClientRequest.setHeaders({
              authorization: `Bearer ${resolved.token}`,
              origin: "https://evil.example",
            }),
            HttpClientRequest.setBody(
              HttpBody.text(JSON.stringify({ files: [] }), "application/json"),
            ),
          ),
        ).pipe(
          Effect.map((response) => response.status),
          Effect.provide(FetchHttpClient.layer),
        );
        expect(browserStatus).toBe(403);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("skips non-full-access links and peers without linkAgentConfigSync capability", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-skip-" });
    const hubHome = path.join(root, "hub-home");
    const autoHome = path.join(root, "auto-home");
    const legacyHome = path.join(root, "legacy-home");
    yield* fs.makeDirectory(hubHome, { recursive: true });
    yield* fs.makeDirectory(autoHome, { recursive: true });
    yield* fs.makeDirectory(legacyHome, { recursive: true });
    yield* fs.writeFileString(path.join(hubHome, "AGENTS.md"), "# Fleet Rules\n");

    const runCheck = (
      descriptor: ExecutionEnvironmentDescriptor,
      targetHome: string,
      access: "auto" | "full-access",
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const peer = yield* servePeerWithHome(descriptor, targetHome);
          const hubContext = yield* Layer.build(
            layerLinkingEnvironment(hub).pipe(
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
            ),
          );
          const links = Context.get(hubContext, PeerLinks.PeerLinks);
          yield* linkTo(links, peer, access);
          const syncContext = yield* PeerAgentConfigSync.makeLayer({
            localScanInterval: "1 hour",
            pendingRetryInterval: "1 hour",
            periodicSyncInterval: "6 hours",
          }).pipe(
            Layer.provide(Layer.succeedContext(hubContext)),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
            Layer.build,
          );
          yield* Context.get(syncContext, PeerAgentConfigSync.PeerAgentConfigSync).syncNow;
        }),
      ).pipe(Effect.provide(NodeHttpServer.layerTest));

    yield* runCheck(spoke, autoHome, "auto");
    expect(yield* fs.exists(path.join(autoHome, "AGENTS.md"))).toBe(false);

    yield* runCheck(oldSpoke, legacyHome, "full-access");
    expect(yield* fs.exists(path.join(legacyHome, "AGENTS.md"))).toBe(false);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("sends outbound peer agent config sync requests with redirect: manual", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-redir-" });
      const hubHome = path.join(root, "hub-home");
      const spokeHome = path.join(root, "spoke-home");
      yield* fs.makeDirectory(hubHome, { recursive: true });
      yield* fs.makeDirectory(spokeHome, { recursive: true });
      yield* fs.writeFileString(path.join(hubHome, "AGENTS.md"), "# Rules\n");

      const peer = yield* servePeerWithHome(spoke, spokeHome);
      const hubContext = yield* Layer.build(
        layerLinkingEnvironment(hub).pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
        ),
      );
      const links = Context.get(hubContext, PeerLinks.PeerLinks);
      const observedRedirects: Array<string | undefined> = [];
      const inspectingClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
          if (request.url.includes("/api/peer-link/agent-config-sync")) {
            observedRedirects.push(Option.isSome(init) ? init.value.redirect : undefined);
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ applied: [], skipped: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );

      yield* linkTo(links, peer, "full-access");
      const syncContext = yield* PeerAgentConfigSync.makeLayer({
        localScanInterval: "1 hour",
        pendingRetryInterval: "1 hour",
        periodicSyncInterval: "6 hours",
      }).pipe(
        Layer.provide(Layer.succeedContext(hubContext)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, inspectingClient)),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
        Layer.build,
      );
      const sync = Context.get(syncContext, PeerAgentConfigSync.PeerAgentConfigSync);
      yield* sync.syncNow;

      expect(observedRedirects.length).toBeGreaterThan(0);
      expect(observedRedirects.every((mode) => mode === "manual")).toBe(true);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("automatically pushes local rule edits on the local scan interval", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-scan-" });
      const hubHome = path.join(root, "hub-home");
      const spokeHome = path.join(root, "spoke-home");
      yield* fs.makeDirectory(hubHome, { recursive: true });
      yield* fs.makeDirectory(spokeHome, { recursive: true });
      const hubAgents = path.join(hubHome, "AGENTS.md");
      yield* fs.writeFileString(hubAgents, "# Rules v1\n");
      yield* fs.utimes(hubAgents, toSec(OCT_10_MS), toSec(OCT_10_MS));

      const peer = yield* servePeerWithHome(spoke, spokeHome);
      const hubContext = yield* Layer.build(
        layerLinkingEnvironment(hub).pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
        ),
      );
      const links = Context.get(hubContext, PeerLinks.PeerLinks);
      yield* linkTo(links, peer, "full-access");

      const pushedV2 = yield* Deferred.make<void>();
      const realClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
      const observingClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          const response = yield* realClient.execute(request);
          if (request.url.includes("/api/peer-link/agent-config-sync")) {
            const current = yield* fs
              .readFileString(path.join(spokeHome, "AGENTS.md"))
              .pipe(Effect.orElseSucceed(() => ""));
            if (current === "# Rules v2\n") {
              yield* Deferred.succeed(pushedV2, undefined);
            }
          }
          return response;
        }),
      );

      const syncContext = yield* PeerAgentConfigSync.makeLayer({
        localScanInterval: "10 seconds",
        pendingRetryInterval: "1 hour",
        periodicSyncInterval: "6 hours",
      }).pipe(
        Layer.provide(Layer.succeedContext(hubContext)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, observingClient)),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
        Layer.build,
      );
      const sync = Context.get(syncContext, PeerAgentConfigSync.PeerAgentConfigSync);
      yield* sync.syncNow;
      expect(yield* fs.readFileString(path.join(spokeHome, "AGENTS.md"))).toBe("# Rules v1\n");

      yield* fs.writeFileString(hubAgents, "# Rules v2\n");
      yield* fs.utimes(hubAgents, toSec(DEC_19_MS), toSec(DEC_19_MS));
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.await(pushedV2);
      expect(yield* fs.readFileString(path.join(spokeHome, "AGENTS.md"))).toBe("# Rules v2\n");
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);

it.effect("retries pending peers once a transient 503 clears", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-retry-" });
      const hubHome = path.join(root, "hub-home");
      const spokeHome = path.join(root, "spoke-home");
      yield* fs.makeDirectory(hubHome, { recursive: true });
      yield* fs.makeDirectory(spokeHome, { recursive: true });
      yield* fs.writeFileString(path.join(hubHome, "AGENTS.md"), "# Recovered Rules\n");

      const peer = yield* servePeerWithHome(spoke, spokeHome);
      const hubContext = yield* Layer.build(
        layerLinkingEnvironment(hub).pipe(
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
        ),
      );
      const links = Context.get(hubContext, PeerLinks.PeerLinks);
      yield* linkTo(links, peer, "full-access");

      let failRequests = true;
      const recovered = yield* Deferred.make<void>();
      const realClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
      const flakyClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.includes("/api/peer-link/agent-config-sync") && failRequests) {
            return HttpClientResponse.fromWeb(
              request,
              new Response("unavailable", { status: 503 }),
            );
          }
          const response = yield* realClient.execute(request);
          if (request.url.includes("/api/peer-link/agent-config-sync") && response.status === 200) {
            yield* Deferred.succeed(recovered, undefined);
          }
          return response;
        }),
      );

      const syncContext = yield* PeerAgentConfigSync.makeLayer({
        localScanInterval: "1 hour",
        pendingRetryInterval: "10 seconds",
        periodicSyncInterval: "6 hours",
      }).pipe(
        Layer.provide(Layer.succeedContext(hubContext)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, flakyClient)),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, hubHome)),
        Layer.build,
      );
      const sync = Context.get(syncContext, PeerAgentConfigSync.PeerAgentConfigSync);
      yield* sync.syncNow;
      expect(yield* fs.exists(path.join(spokeHome, "AGENTS.md"))).toBe(false);

      failRequests = false;
      yield* TestClock.adjust("15 seconds");
      yield* Deferred.await(recovered);
      expect(yield* fs.readFileString(path.join(spokeHome, "AGENTS.md"))).toBe(
        "# Recovered Rules\n",
      );
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeServices.layer))),
);
