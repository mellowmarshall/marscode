import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerNpmRelease, ServerNpmReleaseInput } from "@t3tools/contracts/server";
import { cliReleaseChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { getMessages, msg } from "gt-react-native";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

export async function findEnvironmentUpdate(
  server: {
    readonly serverVersion: string;
    readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "releaseFeedLookup">;
  },
  readFeedRelease: (spec: ServerNpmReleaseInput["spec"]) => Promise<ServerNpmRelease | null>,
) {
  if (server.capabilities.releaseFeedLookup !== true) {
    throw new Error(
      (await getMessages())(
        msg("This server cannot check its update feed. Update T3 Code on that machine."),
      ),
    );
  }
  const channel = cliReleaseChannelOf(server.serverVersion);
  const release =
    channel === "preview"
      ? null
      : await readFeedRelease(channel === "nightly" ? "nightly" : "latest");
  if (release === null)
    throw new Error((await getMessages())(msg`No ${{ channel }} release was found.`));
  return compareSemverVersions(release.version, server.serverVersion) > 0 ? release.version : null;
}
