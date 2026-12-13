import { type EnvironmentId, type ServerNpmReleaseInput, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { reachOutdatedHost } from "./outdatedHostUpdate.ts";
import { openOutdatedHostClient } from "./outdatedHostSocket.ts";

/** The release an outdated host's update feed offers, read over a bare socket. */
export const lookUpOutdatedHostRelease = Effect.fn(
  "clientRuntime.connection.lookUpOutdatedHostRelease",
)(function* (environmentId: EnvironmentId, input: ServerNpmReleaseInput) {
  const { prepared } = yield* reachOutdatedHost(environmentId);
  return yield* Effect.scoped(
    openOutdatedHostClient(prepared).pipe(
      Effect.flatMap((client) => client[WS_METHODS.serverGetNpmRelease](input)),
    ),
  );
});
