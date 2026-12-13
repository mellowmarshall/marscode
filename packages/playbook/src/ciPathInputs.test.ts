import { describe, expect, it } from "vite-plus/test";
import {
  compileCheckInputs,
  forbidEntryProblem,
  forbidsCheck,
  isEquivalentPlainForbidMigration,
  parsePlainPathInput,
} from "./ciPathInputs.ts";

describe("plain path input declarations", () => {
  it("matches exact files and directory prefixes without regex", () => {
    const exact = parsePlainPathInput("Cargo.toml")!;
    expect(exact("Cargo.toml")).toBe(true);
    expect(exact("CargoXtoml")).toBe(false);
    expect(exact("sub/Cargo.toml")).toBe(false);

    const dir = parsePlainPathInput("crates/runtime/")!;
    expect(dir("crates/runtime/src/lib.rs")).toBe(true);
    expect(dir("crates/runtime-extra/src/lib.rs")).toBe(false);
    expect(dir("other/crates/runtime/src/lib.rs")).toBe(false);
  });

  it("matches extension and basename selectors cleanly", () => {
    const anyExt = parsePlainPathInput("*.sh")!;
    expect(anyExt("deploy.sh")).toBe(true);
    expect(anyExt("scripts/deploy.sh")).toBe(true);
    expect(anyExt(".sh")).toBe(false);
    expect(anyExt("scripts/deploy.sh.bak")).toBe(false);

    const compoundExt = parsePlainPathInput("**/*.d.ts")!;
    expect(compoundExt("types/index.d.ts")).toBe(true);
    expect(compoundExt("types/index.ts")).toBe(false);

    const dirExt = parsePlainPathInput("sql/*.sql")!;
    expect(dirExt("sql/init.sql")).toBe(true);
    expect(dirExt("sql/postgres/init.sql")).toBe(false);

    const subtreeExt = parsePlainPathInput("apps/api/**/*.ts")!;
    expect(subtreeExt("apps/api/index.ts")).toBe(true);
    expect(subtreeExt("apps/api/src/index.ts")).toBe(true);
    expect(subtreeExt("apps/api-v2/index.ts")).toBe(false);

    const base = parsePlainPathInput("**/package.json")!;
    expect(base("package.json")).toBe(true);
    expect(base("apps/api/package.json")).toBe(true);
    expect(base("apps/api/my-package.json")).toBe(false);
  });

  it("rejects empty, match-all, traversal, unsupported glob, and malformed check inputs", () => {
    expect(compileCheckInputs([])).toBe("inputs must be a non-empty array of path declarations");
    expect(compileCheckInputs(["../secrets.env"])).toMatch(/path traversal/);
    expect(compileCheckInputs(["a/../b.ts"])).toMatch(/path traversal/);
    for (const badGlob of ["*", "**", "**/*", "apps/web/*", "src/*", "apps/**", "foo*"]) {
      expect(compileCheckInputs([badGlob]), `expected '${badGlob}' to be refused`).toMatch(
        /unsupported '\*' glob syntax/,
      );
    }
    expect(compileCheckInputs(["\\d+"])).toMatch(/not a valid path declaration or legacy regex/);
    for (const matchAll of [".", "^", ".*", "x?", "a|."]) {
      expect(compileCheckInputs([matchAll])).toMatch(/matches paths that no input names/);
    }
    const plain = compileCheckInputs(["Cargo.toml", "crates/", "*.sh", "**/package.json"]);
    expect(Array.isArray(plain)).toBe(true);
    if (Array.isArray(plain)) {
      expect(plain.some((m) => m("Cargo.toml"))).toBe(true);
      expect(plain.some((m) => m("crates/a/Cargo.toml"))).toBe(true);
    }
    const rootOnly = compileCheckInputs(["Cargo.toml", "src/"]);
    expect(Array.isArray(rootOnly)).toBe(true);
    if (Array.isArray(rootOnly)) {
      expect(rootOnly.some((m) => m("crates/a/Cargo.toml"))).toBe(false);
      expect(rootOnly.some((m) => m("packages/x/src/a.ts"))).toBe(false);
    }
    const legacy = compileCheckInputs(["^apps/web/", "^apps/[^/]+/tsconfig\\.json$"]);
    expect(Array.isArray(legacy)).toBe(true);
    if (Array.isArray(legacy)) {
      expect(legacy.some((m) => m("apps/api/tsconfig.json"))).toBe(true);
    }
  });
});

describe("probe forbid declarations", () => {
  it("matches exact names literally and plain prefixes without regex", () => {
    expect(forbidsCheck("unit.a", "unit.a")).toBe(true);
    expect(forbidsCheck("unit.a", "unitXa")).toBe(false);
    expect(forbidsCheck("e2e-*", "e2e-web")).toBe(true);
    expect(forbidsCheck("e2e-*", "web-e2e-1")).toBe(false);
    expect(forbidsCheck("api: *", "api: unit")).toBe(true);
    expect(forbidsCheck("e2e-.*", "e2e-web")).toBe(true);
  });

  it("validates plain exact names, prefixes, and legacy regexes", () => {
    expect(forbidEntryProblem("typecheck")).toBeNull();
    expect(forbidEntryProblem("unit.a")).toBeNull();
    expect(forbidEntryProblem("e2e-*")).toBeNull();
    expect(forbidEntryProblem("api: *")).toBeNull();
    expect(forbidEntryProblem("e2e-.*")).toBeNull();
    expect(forbidEntryProblem("   ")).toMatch(/blank/);
    expect(forbidEntryProblem("*")).toMatch(/not a valid/);
    expect(forbidEntryProblem("(unclosed")).toMatch(/not a valid/);
    expect(forbidEntryProblem("\\d+")).toMatch(/ERE escape/);
  });

  it("recognizes equivalent legacy .* to plain * forbid migrations only", () => {
    expect(isEquivalentPlainForbidMigration("e2e-.*", ["e2e-*"])).toBe(true);
    expect(isEquivalentPlainForbidMigration("api: .*", ["api: *"])).toBe(true);
    expect(isEquivalentPlainForbidMigration(".*", ["*"])).toBe(false);
    expect(isEquivalentPlainForbidMigration("v1.0-.*", ["v1.0-*"])).toBe(false);
    expect(isEquivalentPlainForbidMigration("tools:(a|b).*", ["tools:(a|b)*"])).toBe(false);
    expect(isEquivalentPlainForbidMigration("e2e-.*", ["other-*"])).toBe(false);
  });
});
