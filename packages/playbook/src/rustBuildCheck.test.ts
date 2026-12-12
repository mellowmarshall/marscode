// oxlint-disable effecttsgo/node-builtin-import -- Real git and filesystem tests for static Rust build-hygiene enforcement.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { checkRustBuildHygiene } from "./rustBuildCheck.ts";

const tmpDirs: string[] = [];

function sh(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function makeGitRepo(files: Record<string, string>): { dir: string; baseSha: string } {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pb-rust-build-"));
  tmpDirs.push(dir);
  sh(dir, ["init", "-q", "-b", "main"]);
  sh(dir, ["config", "user.name", "Test"]);
  sh(dir, ["config", "user.email", "test@example.invalid"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = NodePath.join(dir, rel);
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, content, "utf8");
  }
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-q", "-m", "base"]);
  return { dir, baseSha: sh(dir, ["rev-parse", "HEAD"]) };
}

const VALID_CARGO_TOML = `[workspace]
members = ["crates/app"]

[profile.dev]
debug = "line-tables-only"

[profile.dev.package."*"]
debug = false
`;

afterEach(() => {
  for (const dir of tmpDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("checkRustBuildHygiene", () => {
  it("skips non-Rust repositories without adding a check entry", () => {
    const { dir, baseSha } = makeGitRepo({ "package.json": '{"name":"web"}\n' });
    expect(checkRustBuildHygiene(dir, { contracts: {} }, baseSha)).toBeNull();
  });

  it("passes a clean Rust workspace with dev/dep debug caps, no sccache, no target-dir override, and flat test binary count", () => {
    const { dir, baseSha } = makeGitRepo({
      "Cargo.toml": VALID_CARGO_TOML,
      "crates/app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\n',
      "crates/app/tests/suite.rs": "fn main() {}\n",
      "scripts/ci.sh":
        '#!/usr/bin/env bash\n# unset RUSTC_WRAPPER if sccache\nif [ "${RUSTC_WRAPPER:-}" = sccache ]; then unset RUSTC_WRAPPER; fi\nif [ $RUSTC_WRAPPER = sccache ]; then :; fi\n',
    });
    // Adding a submodule under tests/suite/ or a unit-test file under src/tests/ does not add a standalone integration binary.
    const subMod = NodePath.join(dir, "crates/app/tests/suite/cases.rs");
    NodeFS.mkdirSync(NodePath.dirname(subMod), { recursive: true });
    NodeFS.writeFileSync(subMod, "// module inside suite\n");
    const unitMod = NodePath.join(dir, "crates/app/src/tests/unit_case.rs");
    NodeFS.mkdirSync(NodePath.dirname(unitMod), { recursive: true });
    NodeFS.writeFileSync(unitMod, "// unit test module inside src/tests\n");

    expect(checkRustBuildHygiene(dir, { contracts: {} }, baseSha)).toBeNull();
  });

  it("fails when [profile.dev] or [profile.dev.package.*] debug settings are missing or loosened", () => {
    const { dir, baseSha } = makeGitRepo({
      "Cargo.toml": `[workspace]
members = ["crates/app"]

[profile.test.package."*"]
debug = true
`,
    });
    const res = checkRustBuildHygiene(dir, { contracts: {} }, baseSha);
    expect(res?.status).toBe("FAIL");
    expect(res?.check).toBe("rust-build");
    expect(res?.errors?.join("\n")).toContain("[profile.dev]");
    expect(res?.errors?.join("\n")).toContain('[profile.dev.package."*"]');
    expect(res?.errors?.join("\n")).toContain('[profile.test.package."*"]');
  });

  it("fails on sccache in playbook.json, .cargo/config.toml, .tree-guard.conf, or scripts and on .cargo/config.toml target-dir", () => {
    const { dir, baseSha } = makeGitRepo({
      "Cargo.toml": VALID_CARGO_TOML,
      ".cargo/config.toml": '[build]\ntarget-dir = "target"\nrustc-wrapper = "sccache"\n',
      ".tree-guard.conf": "ship_ci_tool=cargo sccache\n",
      "scripts/run.sh": "#!/usr/bin/env bash\nexport RUSTC_WRAPPER=/usr/bin/sccache\n",
      "scripts/run.py": 'import os\nos.environ["RUSTC_WRAPPER"] = "sccache"\n',
    });
    const res = checkRustBuildHygiene(
      dir,
      { contracts: { tools: { tools: ["cargo", "sccache"] } } },
      baseSha,
    );
    expect(res?.status).toBe("FAIL");
    const joined = res?.errors?.join("\n") ?? "";
    expect(joined).toContain("build.target-dir");
    expect(joined).toContain("build.rustc-wrapper");
    expect(joined).toContain("playbook.json");
    expect(joined).toContain(".tree-guard.conf");
    expect(joined).toContain("scripts/run.sh");
    expect(joined).toContain("scripts/run.py");
  });

  it("ratchets standalone tests/*.rs integration test binaries against baseSha", () => {
    const { dir, baseSha } = makeGitRepo({
      "Cargo.toml": VALID_CARGO_TOML,
      "crates/app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\n',
      "crates/app/tests/existing.rs": "// existing\n",
    });
    NodeFS.writeFileSync(
      NodePath.join(dir, "crates/app/tests/brand_new_bin.rs"),
      "// new standalone test binary\n",
    );
    const res = checkRustBuildHygiene(dir, { contracts: {} }, baseSha);
    expect(res?.status).toBe("FAIL");
    expect(res?.summary).toContain("grew from 1 to 2");
    expect(res?.summary).toContain("crates/app/tests/brand_new_bin.rs");

    // Replacing one standalone binary with another keeps the count flat and passes.
    NodeFS.rmSync(NodePath.join(dir, "crates/app/tests/existing.rs"));
    expect(checkRustBuildHygiene(dir, { contracts: {} }, baseSha)).toBeNull();
  });

  it("checks depth-1 manifests when no root Cargo.toml exists", () => {
    const { dir, baseSha } = makeGitRepo({
      "server/Cargo.toml": '[package]\nname = "srv"\nversion = "0.1.0"\n',
    });
    const res = checkRustBuildHygiene(dir, { contracts: {} }, baseSha);
    expect(res?.status).toBe("FAIL");
    expect(res?.files).toContain("server/Cargo.toml");
  });
});
