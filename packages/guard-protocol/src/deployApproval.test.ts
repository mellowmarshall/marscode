// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Tests for Ed25519 owner deploy approval signing, verification, and CLI.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { runGuardCli } from "./cli.ts";
import {
  createSignedDeployApprovalEnvelope,
  defaultGuardSigningPublicKeyPath,
  DEPLOY_APPROVAL_MAX_TTL_MS,
  deployApprovalCoversEnv,
  isAutoDeployAllowedEnv,
  readAndVerifyDeployApprovalFile,
  verifyDeployApproval,
} from "./deployApproval.ts";
import { ensureGuardSigningKeyPair, generateGuardSigningKeyPair } from "./signing.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const FIXED_NOW = Date.parse("2026-11-30T03:00:00.000Z");

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("deployApproval", () => {
  it("enforces env coverage rules strictly", () => {
    expect(deployApprovalCoversEnv("both", "test")).toBe(true);
    expect(deployApprovalCoversEnv("both", "prod")).toBe(true);
    expect(deployApprovalCoversEnv("both", "both")).toBe(true);
    expect(deployApprovalCoversEnv("both", "default")).toBe(false);
    expect(deployApprovalCoversEnv("test", "test")).toBe(true);
    expect(deployApprovalCoversEnv("test", "prod")).toBe(false);
    expect(deployApprovalCoversEnv("prod", "test")).toBe(false);
    expect(deployApprovalCoversEnv("default", "default")).toBe(true);
    expect(deployApprovalCoversEnv("default", "prod")).toBe(false);
    expect(deployApprovalCoversEnv("socials", "socials")).toBe(true);
    expect(deployApprovalCoversEnv("socials", "default")).toBe(false);
    expect(deployApprovalCoversEnv("default_and_socials", "default")).toBe(true);
    expect(deployApprovalCoversEnv("default_and_socials", "socials")).toBe(true);
    expect(deployApprovalCoversEnv("default_and_socials", "default_and_socials")).toBe(true);
    expect(deployApprovalCoversEnv("default_and_socials", "prod")).toBe(false);
  });

  it("signs and verifies repo, env, commit SHA, expiry, and tampers offline", () => {
    const pair = generateGuardSigningKeyPair();
    const otherPair = generateGuardSigningKeyPair();

    const created = createSignedDeployApprovalEnvelope({
      repo: "Acme/Demo",
      env: "both",
      commitSha: SHA_A.toUpperCase(),
      threadId: "thread-42",
      approvedVia: "bearer:owner-ui",
      privateKeyPem: pair.privateKeyPem,
      ttlMs: 3_600_000,
      nowMs: FIXED_NOW,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { envelope } = created;
    expect(envelope.payload.repo).toBe("acme/demo");
    expect(envelope.payload.commitSha).toBe(SHA_A);

    expect(
      verifyDeployApproval(envelope, pair.publicKeyPem, {
        repo: "acme/demo",
        env: "test",
        commitSha: SHA_A,
        nowMs: FIXED_NOW + 60_000,
      }),
    ).toMatchObject({ ok: true, payload: { approvalId: envelope.payload.approvalId } });

    expect(
      verifyDeployApproval(envelope, pair.publicKeyPem, {
        repo: "acme/demo",
        env: "prod",
        commitSha: SHA_A,
        nowMs: FIXED_NOW + 60_000,
      }),
    ).toMatchObject({ ok: true });

    // Wrong key fails closed.
    expect(
      verifyDeployApproval(envelope, otherPair.publicKeyPem, { nowMs: FIXED_NOW + 1_000 }),
    ).toMatchObject({ ok: false, error: "deploy approval signature is invalid" });

    // Tampered payload fails closed.
    expect(
      verifyDeployApproval(
        { ...envelope, payload: { ...envelope.payload, env: "prod" } },
        pair.publicKeyPem,
        { nowMs: FIXED_NOW + 1_000 },
      ),
    ).toMatchObject({ ok: false, error: "deploy approval signature is invalid" });

    // Wrong repo, SHA, or env fails closed.
    expect(
      verifyDeployApproval(envelope, pair.publicKeyPem, {
        repo: "acme/other",
        nowMs: FIXED_NOW + 1_000,
      }),
    ).toMatchObject({ ok: false });
    expect(
      verifyDeployApproval(envelope, pair.publicKeyPem, {
        commitSha: SHA_B,
        nowMs: FIXED_NOW + 1_000,
      }),
    ).toMatchObject({ ok: false });
    expect(
      verifyDeployApproval(envelope, pair.publicKeyPem, {
        env: "default",
        nowMs: FIXED_NOW + 1_000,
      }),
    ).toMatchObject({ ok: false });

    // Expired or future-dated fails closed.
    expect(
      verifyDeployApproval(envelope, pair.publicKeyPem, {
        nowMs: FIXED_NOW + 3_600_000 + 1,
      }),
    ).toMatchObject({ ok: false, error: "deploy approval has expired" });
    expect(
      verifyDeployApproval(envelope, pair.publicKeyPem, {
        nowMs: FIXED_NOW - 120_000,
      }),
    ).toMatchObject({ ok: false, error: "deploy approval timestamp is in the future" });

    // Oversized TTL cannot bypass the 2h ceiling even if self-signed.
    const longLived = {
      ...envelope,
      payload: {
        ...envelope.payload,
        expiresAt: new Date(FIXED_NOW + DEPLOY_APPROVAL_MAX_TTL_MS + 60_000).toISOString(),
      },
    };
    expect(
      verifyDeployApproval(longLived, pair.publicKeyPem, { nowMs: FIXED_NOW + 1_000 }),
    ).toMatchObject({ ok: false, error: "deploy approval lifetime is out of bounds" });
  });

  it("ignores HOST_GUARDS_TEST/T3CODE_HOME/HOME and refuses --pubkey unless allowTestOverride is enabled", async () => {
    const dir = makeTempDir("deploy-approval-trust-");
    const attackerHome = NodePath.join(dir, "attacker-t3");
    const attackerGuards = NodePath.join(attackerHome, "userdata", "guards");
    const attackerPair = ensureGuardSigningKeyPair(attackerGuards);

    // Without in-process allowTestOverride, env vars cannot redirect the public key path.
    const resolvedProd = defaultGuardSigningPublicKeyPath({
      HOST_GUARDS_TEST: "1",
      T3CODE_HOME: attackerHome,
      HOME: attackerHome,
    });
    expect(resolvedProd).not.toContain(attackerHome);
    expect(
      resolvedProd.endsWith(NodePath.join(".t3", "userdata", "guards", "guard-grant-ed25519.pub")),
    ).toBe(true);

    const forged = createSignedDeployApprovalEnvelope({
      repo: "acme/demo",
      env: "prod",
      commitSha: SHA_A,
      approvedVia: "forged",
      privateKeyPem: attackerPair.privateKeyPem,
    });
    expect(forged.ok).toBe(true);
    if (!forged.ok) return;

    const forgedFile = NodePath.join(dir, "forged.json");
    NodeFS.writeFileSync(forgedFile, JSON.stringify(forged.envelope), { mode: 0o600 });

    const prevEnv = {
      HOST_GUARDS_TEST: process.env.HOST_GUARDS_TEST,
      T3CODE_HOME: process.env.T3CODE_HOME,
      HOME: process.env.HOME,
      SHIP_QUEUE_DEPLOY_APPROVAL_FILE: process.env.SHIP_QUEUE_DEPLOY_APPROVAL_FILE,
    };
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      process.env.HOST_GUARDS_TEST = "1";
      process.env.T3CODE_HOME = attackerHome;
      process.env.HOME = attackerHome;
      process.env.SHIP_QUEUE_DEPLOY_APPROVAL_FILE = forgedFile;

      // Production CLI (allowTestOverride=false) refuses --pubkey outright.
      const pubkeyCode = await runGuardCli(
        [
          "verify-deploy-approval",
          "--repo",
          "acme/demo",
          "--env",
          "prod",
          "--sha",
          SHA_A,
          "--pubkey",
          NodePath.join(attackerGuards, "guard-grant-ed25519.pub"),
        ],
        { allowTestOverride: false },
      );
      expect(pubkeyCode).toBe(64);
      expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({
        ok: false,
        error: "--pubkey is only allowed in test mode",
      });

      // Production CLI ignores HOST_GUARDS_TEST + T3CODE_HOME and rejects attacker-signed approval.
      stdoutChunks.length = 0;
      const envSpoofCode = await runGuardCli(
        ["verify-deploy-approval", "--repo", "acme/demo", "--env", "prod", "--sha", SHA_A],
        { allowTestOverride: false },
      );
      expect(envSpoofCode).toBe(1);
      expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({ ok: false });
    } finally {
      process.stdout.write = origWrite;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("verifies from regular files, rejects symlinks, and works through `marscode-guard verify-deploy-approval`", async () => {
    const dir = makeTempDir("deploy-approval-cli-");
    const t3Home = NodePath.join(dir, "t3home");
    const guardsDir = NodePath.join(t3Home, "userdata", "guards");
    const pair = ensureGuardSigningKeyPair(guardsDir);

    const created = createSignedDeployApprovalEnvelope({
      repo: "acme/demo",
      env: "test",
      commitSha: SHA_A,
      threadId: "thread-9",
      approvedVia: "bearer:owner",
      privateKeyPem: pair.privateKeyPem,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const approvalFile = NodePath.join(dir, "approval.json");
    NodeFS.writeFileSync(approvalFile, JSON.stringify(created.envelope), { mode: 0o600 });

    // Symlinked approval file is refused.
    const symlinkApproval = NodePath.join(dir, "approval-link.json");
    NodeFS.symlinkSync(approvalFile, symlinkApproval);
    expect(
      readAndVerifyDeployApprovalFile({
        filePath: symlinkApproval,
        pubkeyPath: NodePath.join(guardsDir, "guard-grant-ed25519.pub"),
      }),
    ).toMatchObject({ ok: false, error: "deploy approval file must be a regular file" });

    // CLI verifies via SHIP_QUEUE_DEPLOY_APPROVAL_FILE and canonical T3CODE_HOME in test mode.
    const prevEnv = {
      HOST_GUARDS_TEST: process.env.HOST_GUARDS_TEST,
      T3CODE_HOME: process.env.T3CODE_HOME,
      SHIP_QUEUE_DEPLOY_APPROVAL_FILE: process.env.SHIP_QUEUE_DEPLOY_APPROVAL_FILE,
    };
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      process.env.HOST_GUARDS_TEST = "1";
      process.env.T3CODE_HOME = t3Home;
      process.env.SHIP_QUEUE_DEPLOY_APPROVAL_FILE = approvalFile;

      const okCode = await runGuardCli(
        ["verify-deploy-approval", "--repo", "acme/demo", "--env", "test", "--sha", SHA_A],
        { allowTestOverride: true },
      );
      expect(okCode).toBe(0);
      expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({
        ok: true,
        approval: {
          approvalId: created.envelope.payload.approvalId,
          repo: "acme/demo",
          env: "test",
          commitSha: SHA_A,
        },
      });

      stdoutChunks.length = 0;
      const wrongEnvCode = await runGuardCli(
        ["verify-deploy-approval", "--repo", "acme/demo", "--env", "prod", "--sha", SHA_A],
        { allowTestOverride: true },
      );
      expect(wrongEnvCode).toBe(1);
      expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({
        ok: false,
        error: "deploy approval env 'test' does not cover 'prod'",
      });

      // Zero-flag invocation reads SHIP_QUEUE_* bindings and fails closed on mismatch or missing vars.
      const prevSqEnv = {
        SHIP_QUEUE_GH_REPO: process.env.SHIP_QUEUE_GH_REPO,
        SHIP_QUEUE_REPO: process.env.SHIP_QUEUE_REPO,
        SHIP_QUEUE_DEPLOY_ENV: process.env.SHIP_QUEUE_DEPLOY_ENV,
        SHIP_QUEUE_DEPLOY_SHA: process.env.SHIP_QUEUE_DEPLOY_SHA,
      };
      try {
        delete process.env.SHIP_QUEUE_GH_REPO;
        delete process.env.SHIP_QUEUE_REPO;
        delete process.env.SHIP_QUEUE_DEPLOY_ENV;
        delete process.env.SHIP_QUEUE_DEPLOY_SHA;

        // Missing repo/env/sha fails closed with exit 64.
        expect(await runGuardCli(["verify-deploy-approval"], { allowTestOverride: true })).toBe(64);

        process.env.SHIP_QUEUE_GH_REPO = "acme/demo";
        process.env.SHIP_QUEUE_DEPLOY_ENV = "test";
        process.env.SHIP_QUEUE_DEPLOY_SHA = SHA_A;
        stdoutChunks.length = 0;
        expect(await runGuardCli(["verify-deploy-approval"], { allowTestOverride: true })).toBe(0);
        expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({ ok: true });

        // Test approval fails when SHIP_QUEUE_DEPLOY_ENV=prod with no flags given.
        process.env.SHIP_QUEUE_DEPLOY_ENV = "prod";
        stdoutChunks.length = 0;
        expect(await runGuardCli(["verify-deploy-approval"], { allowTestOverride: true })).toBe(1);
        expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({
          ok: false,
          error: "deploy approval env 'test' does not cover 'prod'",
        });
      } finally {
        for (const [k, v] of Object.entries(prevSqEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    } finally {
      process.stdout.write = origWrite;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("allows auto-deploy only for default and test targets and hard-blocks prod and both", () => {
    expect(isAutoDeployAllowedEnv("default")).toBe(true);
    expect(isAutoDeployAllowedEnv("test")).toBe(true);
    expect(isAutoDeployAllowedEnv("prod")).toBe(false);
    expect(isAutoDeployAllowedEnv("both")).toBe(false);
    expect(isAutoDeployAllowedEnv("socials")).toBe(false);
    expect(isAutoDeployAllowedEnv("default_and_socials")).toBe(false);
    expect(isAutoDeployAllowedEnv("")).toBe(false);
    expect(isAutoDeployAllowedEnv(undefined)).toBe(false);

    // Offline verification also refuses t3-auto-deploy envelopes targeting prod, both, or socials.
    const pair = generateGuardSigningKeyPair();
    const autoProd = createSignedDeployApprovalEnvelope({
      repo: "acme/demo",
      env: "prod",
      commitSha: SHA_A,
      threadId: "thread-1",
      approvedVia: "t3-auto-deploy",
      privateKeyPem: pair.privateKeyPem,
      nowMs: FIXED_NOW,
    });
    expect(autoProd.ok).toBe(true);
    if (!autoProd.ok) return;
    expect(
      verifyDeployApproval(autoProd.envelope, pair.publicKeyPem, {
        repo: "acme/demo",
        env: "prod",
        commitSha: SHA_A,
        nowMs: FIXED_NOW + 1_000,
      }),
    ).toMatchObject({ ok: false, error: "auto-deploy approval is not allowed for env 'prod'" });

    for (const disallowedEnv of ["socials", "default_and_socials"] as const) {
      const autoSocials = createSignedDeployApprovalEnvelope({
        repo: "acme/demo",
        env: disallowedEnv,
        commitSha: SHA_A,
        threadId: "thread-1",
        approvedVia: "t3-auto-deploy",
        privateKeyPem: pair.privateKeyPem,
        nowMs: FIXED_NOW,
      });
      expect(autoSocials.ok).toBe(true);
      if (!autoSocials.ok) return;
      expect(
        verifyDeployApproval(autoSocials.envelope, pair.publicKeyPem, {
          repo: "acme/demo",
          env: disallowedEnv,
          commitSha: SHA_A,
          nowMs: FIXED_NOW + 1_000,
        }),
      ).toMatchObject({
        ok: false,
        error: `auto-deploy approval is not allowed for env '${disallowedEnv}'`,
      });
    }
  });
});
