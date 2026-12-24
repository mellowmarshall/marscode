import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerNpmReleaseInput } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";

import { reachOutdatedHost } from "./outdatedHostUpdate.ts";
import { openOutdatedHostClient } from "./outdatedHostSocket.ts";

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
