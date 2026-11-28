// An exact tool pin a repo declares (`pnpm@9.15.0`, `node@=24.1.0`) that no CI host has: the
// catalog installs one version of each tool, so routing names the pin and what the hosts have,
// instead of a bare `ci_host_missing_tool`.
import type { CiHostsManifest } from "./ciHosts.ts";
import { parseToolSpec, versionMatchesRange } from "./ciToolVersion.ts";

/** A full version, bare or with `=`: the pin forms that name one release. */
const EXACT_PIN_RE = /^=?(\d+\.\d+\.\d+)$/;

/** Each exact pin no probed host meets, with the versions the hosts have; empty when every pin is met. */
export function unmatchedExactPins(
  specs: ReadonlyArray<string>,
  manifest: CiHostsManifest,
  probesByHost: Readonly<Record<string, Readonly<Record<string, string>> | null>>,
): ReadonlyArray<string> {
  const out: string[] = [];
  for (const spec of specs) {
    const parsed = parseToolSpec(spec, manifest.toolchain);
    if (!parsed.ok || !EXACT_PIN_RE.test(parsed.range)) continue;
    const have = new Set<string>();
    let met = false;
    for (const probe of Object.values(probesByHost)) {
      const version = probe?.[parsed.name];
      if (!version || version === "missing") continue;
      have.add(version);
      if (versionMatchesRange(version, parsed.range)) met = true;
    }
    // No probed host has the tool at all: routing's own missing-tool reason says that.
    if (!met && have.size > 0) {
      const versions = [...have].toSorted().join(",");
      out.push(
        `ci_tool_pin_unmatched pin=${spec} hosts_have=${versions} (no CI host has ${parsed.name} ${parsed.range.replace(/^=/, "")}: the catalog, infra/ci-host/ci-hosts.json, installs one version of each tool; declare a range the catalog meets, such as ${parsed.name}@${manifest.toolchain[parsed.name]?.version ?? "*"})`,
      );
    }
  }
  return out;
}
