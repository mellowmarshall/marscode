import { describe, expect, it } from "vite-plus/test";

import {
  matchesRootProvisionCommand,
  parseGuardRootProvisionSpec,
} from "./rootProvisionRequest.ts";

describe("parseGuardRootProvisionSpec", () => {
  it("parses, deduplicates, and sanitizes valid root-provision specs", () => {
    const parsed = parseGuardRootProvisionSpec({
      source: "tool-drift-scheduler",
      host: "ci-arm\u202e",
      os: "linux",
      arch: "aarch64",
      tools: ["webkit2gtk-4.1", "webkit2gtk-4.1", "xvfb"],
      optionalTools: ["webkit2gtk-4.1", "not-in-tools"],
      affectedRepos: ["example-app", "example-app"],
      whyNow: "example-app has 0 satisfying CI hosts\n(ci-x86: off).",
      commands: ["ssh ci-arm /usr/bin/sudo -n /usr/bin/apt-get install -y libwebkit2gtk-4.1-dev"],
      automatedRoot: true,
      cooldownMinutes: 60,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.rootProvision).toEqual({
      source: "tool-drift-scheduler",
      host: "ci-arm",
      os: "linux",
      arch: "aarch64",
      tools: ["webkit2gtk-4.1", "xvfb"],
      optionalTools: ["webkit2gtk-4.1"],
      affectedRepos: ["example-app"],
      whyNow: "example-app has 0 satisfying CI hosts (ci-x86: off).",
      commands: ["ssh ci-arm /usr/bin/sudo -n /usr/bin/apt-get install -y libwebkit2gtk-4.1-dev"],
      automatedRoot: true,
      cooldownMinutes: 60,
    });
  });

  it("rejects malformed specs and out-of-range cooldowns", () => {
    expect(parseGuardRootProvisionSpec(null).ok).toBe(false);
    expect(
      parseGuardRootProvisionSpec({
        source: "unknown",
        host: "ci-arm",
        tools: ["jq"],
        affectedRepos: [],
        whyNow: "missing",
        commands: ["sudo /usr/bin/apt-get install -y jq"],
        automatedRoot: false,
      }).ok,
    ).toBe(false);
    expect(
      parseGuardRootProvisionSpec({
        source: "cli-provision",
        host: "ci-arm",
        tools: ["jq"],
        affectedRepos: [],
        whyNow: "missing",
        commands: ["sudo /usr/bin/apt-get install -y jq"],
        automatedRoot: false,
        cooldownMinutes: 0,
      }).ok,
    ).toBe(false);
  });

  it("checks command argv parity against host and tool set", () => {
    const parsed = parseGuardRootProvisionSpec({
      source: "cli-drift-reconcile",
      host: "ci-arm",
      tools: ["webkit2gtk-4.1", "xvfb"],
      affectedRepos: ["example-app"],
      whyNow: "example-app has 0 satisfying CI hosts.",
      commands: ["ssh ci-arm /usr/bin/sudo -n /usr/bin/apt-get install -y libwebkit2gtk-4.1-dev"],
      automatedRoot: true,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(
      matchesRootProvisionCommand(parsed.rootProvision, [
        "ship-queue",
        "hosts",
        "root-provision",
        "ci-arm",
        "40975cfcfccf",
        "xvfb",
        "webkit2gtk-4.1",
      ]),
    ).toBe(true);
    expect(
      matchesRootProvisionCommand(parsed.rootProvision, [
        "ship-queue",
        "hosts",
        "root-provision",
        "other-host",
        "40975cfcfccf",
        "webkit2gtk-4.1",
        "xvfb",
      ]),
    ).toBe(false);
    expect(
      matchesRootProvisionCommand(parsed.rootProvision, [
        "ship-queue",
        "hosts",
        "root-provision",
        "ci-arm",
        "40975cfcfccf",
        "webkit2gtk-4.1",
      ]),
    ).toBe(false);
    expect(
      matchesRootProvisionCommand(parsed.rootProvision, [
        "ship-queue",
        "hosts",
        "root-provision",
        "ci-arm ",
        "40975cfcfccf",
        "webkit2gtk-4.1",
        "xvfb",
      ]),
    ).toBe(false);
  });
});
