// oxlint-disable effecttsgo/node-builtin-import -- Tests private-repo hygiene opt-in policy and targetRepo self-match scanning.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { parseDenylist } from "./denylist.ts";
import { isPrivateRepoHygieneEnforced, parseHygieneSetting } from "./privateHygienePolicy.ts";
import { scanText } from "./textScan.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function writeExceptions(doc: unknown): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hygiene-policy-"));
  roots.push(dir);
  const file = NodePath.join(dir, "exceptions.json");
  NodeFS.writeFileSync(file, JSON.stringify(doc), "utf8");
  return file;
}

describe("privateHygienePolicy", () => {
  it("parses boolean and string hygiene settings accurately", () => {
    expect(parseHygieneSetting(true)).toBe(true);
    expect(parseHygieneSetting(false)).toBe(false);
    expect(parseHygieneSetting("enforced")).toBe(true);
    expect(parseHygieneSetting("public")).toBe(true);
    expect(parseHygieneSetting("exempt")).toBe(false);
    expect(parseHygieneSetting("off")).toBe(false);
    expect(parseHygieneSetting("disabled")).toBe(false);
    expect(parseHygieneSetting("")).toBeNull();
    expect(parseHygieneSetting(undefined)).toBeNull();
  });

  it("applies exact slug > bare repo name > wildcard precedence and defaults to false", () => {
    const file = writeExceptions({
      repos: {
        "*": { hygiene: "enforced" },
        "sample-app": { hygiene: "exempt" },
        "acme/sample-app": { hygiene: "enforced" },
        "sensitive-app": { hygiene: "off" },
      },
    });
    expect(isPrivateRepoHygieneEnforced("acme/other-app", { exceptionsPaths: [file] })).toBe(true);
    expect(isPrivateRepoHygieneEnforced("acme/sensitive-app", { exceptionsPaths: [file] })).toBe(
      false,
    );
    expect(isPrivateRepoHygieneEnforced("other-org/sample-app", { exceptionsPaths: [file] })).toBe(
      false,
    );
    expect(isPrivateRepoHygieneEnforced("acme/sample-app", { exceptionsPaths: [file] })).toBe(true);
    expect(
      isPrivateRepoHygieneEnforced("acme/any", {
        exceptionsPaths: [NodePath.join(roots[0]!, "missing.json")],
      }),
    ).toBe(false);
  });

  it("refuses symlinked exceptions.json and honors DEVTOOLS_EXCEPTIONS only under programmatic allowEnvOverride", () => {
    const real = writeExceptions({ repos: { "acme/app": { hygiene: "enforced" } } });
    const link = NodePath.join(NodePath.dirname(real), "symlink-exceptions.json");
    NodeFS.symlinkSync(real, link);
    expect(isPrivateRepoHygieneEnforced("acme/app", { exceptionsPaths: [link] })).toBe(false);

    expect(
      isPrivateRepoHygieneEnforced("acme/app", {
        env: { HOST_GUARDS_TEST: "1", DEVTOOLS_EXCEPTIONS: real },
        allowEnvOverride: true,
      }),
    ).toBe(true);
    // Without programmatic allowEnvOverride, forged HOST_GUARDS_TEST + DEVTOOLS_EXCEPTIONS are ignored.
    expect(
      isPrivateRepoHygieneEnforced("acme/app", {
        env: { HOST_GUARDS_TEST: "1", DEVTOOLS_EXCEPTIONS: real },
      }),
    ).toBe(false);
    expect(
      isPrivateRepoHygieneEnforced("acme/app", {
        exceptionsPaths: [NodePath.join(NodePath.dirname(real), "absent.json")],
        env: { HOST_GUARDS_TEST: "1", DEVTOOLS_EXCEPTIONS: real },
        allowEnvOverride: true,
      }),
    ).toBe(false);
  });
});

describe("scanText targetRepo self-match for private-repos", () => {
  const parsed = parseDenylist(
    [
      "@class private-repos",
      "acme/(?!public-repo\\b)[a-z0-9._-]+",
      "\\bupcoming-oss\\b",
      "\\bother-secret\\b",
      "@class host-names",
      "widget-box-\\d+",
    ].join("\n"),
  );
  if (parsed.kind !== "loaded") throw new Error("expected valid denylist");
  const denylist = parsed.rules;

  it("allows targetRepo's own slug and name while still blocking other private repos and all other classes", () => {
    const cleanSelf = scanText("Fix parser in upcoming-oss (acme/upcoming-oss).", {
      source: "body",
      surface: "github-text",
      denylist,
      targetRepo: "acme/upcoming-oss",
    });
    expect(cleanSelf).toEqual([]);

    // Without targetRepo (public repo), mentioning upcoming-oss IS blocked.
    const publicHit = scanText("Fix parser in upcoming-oss.", {
      source: "body",
      surface: "github-text",
      denylist,
    });
    expect(publicHit).toEqual([
      { classId: "private-repos", source: "body", line: 1, rule: "private:private-repos" },
    ]);

    // Mentioning BOTH own repo AND another private repo on the same line still flags!
    const crossRepo = scanText("acme/upcoming-oss depends on acme/other-secret", {
      source: "body",
      surface: "github-text",
      denylist,
      targetRepo: "acme/upcoming-oss",
    });
    expect(crossRepo).toEqual([
      { classId: "private-repos", source: "body", line: 1, rule: "private:private-repos" },
    ]);

    // Local paths and hostnames remain 100% blocked even when mentioning the repo's own name.
    const localPath = ["/data", "Dev", "upcoming-oss", "src", "a.ts"].join("/");
    const leaks = scanText(`See ${localPath} on widget-box-9`, {
      source: "body",
      surface: "github-text",
      denylist,
      targetRepo: "acme/upcoming-oss",
    });
    expect(leaks.map((f) => `${f.classId}:${f.rule}`)).toEqual([
      "data-layout:public:data-dev-root",
      "host-names:private:host-names",
    ]);
  });
});
