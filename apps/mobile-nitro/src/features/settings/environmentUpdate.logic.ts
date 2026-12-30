import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerNpmRelease, ServerNpmReleaseInput } from "@t3tools/contracts/server";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";

export type EnvironmentFeedReleaseLookup = (
  spec: ServerNpmReleaseInput["spec"],
) => Promise<ServerNpmRelease | null>;

export type EnvironmentFeedUpdateResult =
  | { readonly _tag: "Found"; readonly version: string | null }
  | { readonly _tag: "UnsupportedFeedLookup" }
  | { readonly _tag: "ReleaseNotFound"; readonly channel: string };

/**
 * Asks the server for the newest release its update feed offers on the server's track.
 * Never queries upstream GitHub releases directly so fork servers stay on their own feed.
 */
export async function findEnvironmentFeedUpdate(
  server: {
    readonly serverVersion: string;
    readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "releaseFeedLookup">;
  },
  readFeedRelease: EnvironmentFeedReleaseLookup,
): Promise<EnvironmentFeedUpdateResult> {
  if (server.capabilities.releaseFeedLookup !== true) {
    return { _tag: "UnsupportedFeedLookup" };
  }
  const channel = cliReleaseChannelOf(server.serverVersion);
  const release =
    channel === "preview"
      ? null
      : await readFeedRelease(channel === "nightly" ? "nightly" : "latest");
  if (release === null) {
    return { _tag: "ReleaseNotFound", channel };
  }
  return {
    _tag: "Found",
    version:
      compareSemverVersions(release.version, server.serverVersion) > 0 ? release.version : null,
  };
}
