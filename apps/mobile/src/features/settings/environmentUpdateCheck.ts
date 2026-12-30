import {
  errorDisplayMessage,
  MarkedText,
  messageFromError,
  translatableMessage,
} from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerNpmRelease, ServerNpmReleaseInput } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, msg } from "gt-react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { findEnvironmentUpdate } from "./environment-maintenance";

export interface EnvironmentReleaseCheck {
  readonly fromVersion: string;
  readonly targetVersion: string | null;
}

export class EnvironmentUpdateCheckError extends Schema.TaggedError<EnvironmentUpdateCheckError>()(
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

export interface EnvironmentReleaseSource {
  readonly readServer: () => Promise<{
    readonly serverVersion: string;
    readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "releaseFeedLookup">;
  }>;
  readonly readFeedRelease: (
    spec: ServerNpmReleaseInput["spec"],
  ) => Promise<ServerNpmRelease | null>;
}

/**
 * Asks one environment's server for the newest release its update feed offers. The atom is not
 * kept alive, so leaving the screen interrupts the lookup. An outdated server only reports its
 * version and capabilities through a separate description request.
 */
export const environmentReleaseCheckAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.fn((source: EnvironmentReleaseSource) =>
    Effect.gen(function* () {
      const server = yield* Effect.tryPromise({ try: source.readServer, catch: asError });
      const fromVersion = server.serverVersion;
      const targetVersion = yield* Effect.tryPromise({
        try: () => findEnvironmentUpdate(server, source.readFeedRelease),
        catch: asError,
      }).pipe(
        Effect.timeoutOrElse({
          duration: "20 seconds",
          orElse: () =>
            Effect.fail(
              new EnvironmentUpdateCheckError({
                ...translatableMessage(msg("Checking for updates timed out. Try again.")),
              }),
            ),
        }),
      );
      return { fromVersion, targetVersion } satisfies EnvironmentReleaseCheck;
    }),
  ).pipe(Atom.withLabel(`mobile:environment-release-check:${environmentId}`)),
);

export const readConnectedFeedRelease =
  (environmentId: EnvironmentId) => (spec: ServerNpmReleaseInput["spec"]) =>
    Effect.runPromise(
      AtomRegistry.getResult(
        appAtomRegistry,
        serverEnvironment.npmRelease({ environmentId, input: { spec } }),
        { suspendOnWaiting: true },
      ),
    );

export const findConnectedEnvironmentUpdate = (
  environmentId: EnvironmentId,
  server: {
    readonly serverVersion: string;
    readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "releaseFeedLookup">;
  },
) =>
  Effect.runPromise(
    Effect.tryPromise({
      try: () => findEnvironmentUpdate(server, readConnectedFeedRelease(environmentId)),
      catch: asError,
    }).pipe(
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
  );

export function releaseCheckValue(
  result: AsyncResult.AsyncResult<EnvironmentReleaseCheck, Error>,
): EnvironmentReleaseCheck | null {
  return AsyncResult.getOrElse(result, () => null);
}

export function releaseCheckError(
  result: AsyncResult.AsyncResult<EnvironmentReleaseCheck, Error>,
  m: M,
): string | null {
  if (!AsyncResult.isFailure(result) || result.waiting) return null;
  return errorDisplayMessage(Option.getOrNull(AsyncResult.error(result)), m);
}
