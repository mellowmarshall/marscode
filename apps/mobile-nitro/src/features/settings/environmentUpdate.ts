import { MarkedText, messageFromError, translatableMessage } from "@t3tools/client-runtime/errors";
import {
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerNpmReleaseInput } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { checkOutdatedServerRelease, serverEnvironment } from "../../state/server.ts";
import { findEnvironmentFeedUpdate } from "./environmentUpdate.logic.ts";

class EnvironmentUpdateCheckError extends Schema.TaggedError<EnvironmentUpdateCheckError>()(
  "EnvironmentUpdateCheckError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const asError = (cause: unknown) =>
  new EnvironmentUpdateCheckError({
    ...(cause instanceof Error
      ? messageFromError(cause)
      : translatableMessage(msg("Could not check for updates."))),
    cause,
  });

export interface EnvironmentUpdateCheckInput {
  readonly environmentId: EnvironmentId;
  readonly server: {
    readonly serverVersion: string;
    readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "releaseFeedLookup">;
  };
  readonly outdated: boolean;
}

const readConnectedFeedRelease =
  (environmentId: EnvironmentId) => (spec: ServerNpmReleaseInput["spec"]) =>
    Effect.runPromise(
      AtomRegistry.getResult(
        appAtomRegistry,
        serverEnvironment.npmRelease({ environmentId, input: { spec } }),
        { suspendOnWaiting: true },
      ),
    );

const readOutdatedFeedRelease =
  (environmentId: EnvironmentId) => async (spec: ServerNpmReleaseInput["spec"]) => {
    const release = await runAtomCommand(
      appAtomRegistry,
      checkOutdatedServerRelease,
      { environmentId, input: { spec } },
      { reportFailure: false },
    );
    if (release._tag === "Success") return release.value;
    throw squashAtomCommandFailure(release);
  };

const findEnvironmentUpdate = Effect.fn("NitroSettings.findEnvironmentUpdate")(function* (
  input: EnvironmentUpdateCheckInput,
) {
  const readFeedRelease = input.outdated
    ? readOutdatedFeedRelease(input.environmentId)
    : readConnectedFeedRelease(input.environmentId);
  const result = yield* Effect.tryPromise({
    try: () => findEnvironmentFeedUpdate(input.server, readFeedRelease),
    catch: asError,
  });
  switch (result._tag) {
    case "Found":
      return result.version;
    case "UnsupportedFeedLookup":
      return yield* new EnvironmentUpdateCheckError({
        ...translatableMessage(
          msg("This server cannot check its update feed. Update T3 Code on that machine."),
        ),
      });
    case "ReleaseNotFound":
      return yield* new EnvironmentUpdateCheckError({
        ...translatableMessage(msg`No ${{ channel: result.channel }} release was found.`),
      });
  }
});

export const checkEnvironmentUpdate = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:settings:check-environment-update",
  concurrency: {
    mode: "singleFlight",
    key: ({ environmentId, server, outdated }: EnvironmentUpdateCheckInput) =>
      `${environmentId}:${server.serverVersion}:${outdated ? "outdated" : "connected"}`,
  },
  execute: (input: EnvironmentUpdateCheckInput) =>
    findEnvironmentUpdate(input).pipe(
      Effect.timeoutOrElse({
        duration: "20 seconds",
        orElse: () =>
          Effect.fail(
            new EnvironmentUpdateCheckError({
              ...translatableMessage(msg("Checking for updates timed out. Try again.")),
            }),
          ),
      }),
    ),
});
