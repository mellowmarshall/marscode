import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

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

  it.effect.skipIf(!symlinksSupported)(
    "repairs broken in-home rule symlinks when linkTarget is present and caches local skill manifest checks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-broken-link-" });
        yield* fs.makeDirectory(path.join(home, ".gemini", "config"), { recursive: true });
        yield* fs.writeFileString(path.join(home, "AGENTS.md"), "# Canonical\n");
        // Broken symlink pointing to a missing in-home target
        yield* fs.symlink(
          path.join(home, "MISSING.md"),
          path.join(home, ".gemini", "config", "AGENTS.md"),
        );

        // Pre-existing local skill manifest with multiple incoming companion files (exercises local manifest cache)
        const skillDir = path.join(home, ".gemini", "config", "skills", "cached-skill");
        yield* fs.makeDirectory(skillDir, { recursive: true });
        yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), "# Local skill\n");

        const result = yield* applyIncomingAgentConfigFiles({
          files: [
            {
              path: ".gemini/config/AGENTS.md",
              content: "# Canonical\n",
              mtimeMs: DEC_19_MS,
              linkTarget: "AGENTS.md",
            },
            {
              path: ".gemini/config/skills/cached-skill/ref1.md",
              content: "# Ref 1\n",
              mtimeMs: DEC_19_MS,
            },
            {
              path: ".gemini/config/skills/cached-skill/ref2.md",
              content: "# Ref 2\n",
              mtimeMs: DEC_19_MS,
            },
          ],
          homeDir: home,
          platform: "linux",
          nowMs: DEC_20_MS,
        });

        expect(result.applied).toEqual([
          ".gemini/config/AGENTS.md",
          ".gemini/config/skills/cached-skill/ref1.md",
          ".gemini/config/skills/cached-skill/ref2.md",
        ]);
        expect(yield* fs.readLink(path.join(home, ".gemini", "config", "AGENTS.md"))).toBe(
          path.join(home, "AGENTS.md"),
        );
      }),
  );
});
