import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseChannelOf,
  releaseAssetUrl,
  updateFeedFileName,
} from "@t3tools/shared/cliRelease";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror } from "../policy/managedUpdates.ts";
import { isExactServiceVersion } from "./serviceProtocol.ts";

const FEED_READ_TIMEOUT = Duration.seconds(15);

const decodeFeedFile = Schema.decodeEffect(
  fromYaml(
    Schema.Struct({
      version: Schema.String,
      databaseMigration: Schema.optional(Schema.Int),
    }),
  ),
);

export interface ReleaseFeed {
  readonly feedUrl: string;
  readonly name: string;
}

export function resolveReleaseFeed(
  document: ManagedPolicyDocument | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): ReleaseFeed | undefined {
  const mirror = managedUpdateMirror(document);
  if (mirror !== undefined) {
    return { feedUrl: mirror.feedUrl, name: `${mirror.organization}'s update mirror` };
  }
  const baseUrl = environment[CLI_RELEASE_BASE_URL_ENV]?.trim();
  return baseUrl ? { feedUrl: baseUrl, name: "the update feed" } : undefined;
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

export const unpublishedFeedVersionMessage = (feed: ReleaseFeed, version: string) =>
  `${sentence(feed.name)} does not publish t3@${version} for this machine.`;

export const unpublishedFeedChannelMessage = (feed: ReleaseFeed, channel: string) =>
  `${sentence(feed.name)} does not publish a ${channel} release for this machine.`;

export class FeedReleaseError extends Schema.TaggedError<FeedReleaseError>()("FeedReleaseError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export const readFeedVersion = Effect.fn("cloud.feed_release.read")(function* (
  feed: ReleaseFeed,
  channel: "latest" | "nightly",
) {
  const httpClient = yield* HttpClient.HttpClient;
  const fileName = updateFeedFileName(
    channel,
    yield* HostProcess.Platform,
    yield* HostProcess.Architecture,
  );
  const unreadable = new FeedReleaseError({
    reason: `Could not read ${fileName} from ${feed.name}.`,
  });
  const body = yield* Effect.gen(function* () {
    const response = yield* httpClient.get(releaseAssetUrl(feed.feedUrl, fileName));
    if (response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) return yield* unreadable;
    return yield* response.text;
  }).pipe(
    Effect.mapError(() => unreadable),
    Effect.timeoutOrElse({ duration: FEED_READ_TIMEOUT, orElse: () => Effect.fail(unreadable) }),
  );
  if (body === null) return null;
  const { version, databaseMigration } = yield* decodeFeedFile(body).pipe(
    Effect.mapError(() => unreadable),
  );
  if (!isExactServiceVersion(version)) return yield* unreadable;
  const track = channel === "nightly" ? "nightly" : "stable";
  if (cliReleaseChannelOf(version) !== track) {
    return yield* new FeedReleaseError({
      reason: `${fileName} from ${feed.name} names no ${track} version.`,
    });
  }
  return databaseMigration === undefined ? { version } : { version, databaseMigration };
});

const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

export class FeedRelease extends Context.Service<
  FeedRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/feedRelease") {}

export const make = Effect.fn("FeedRelease.make")(function* () {
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const httpClient = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const feed = resolveReleaseFeed(policy.document, yield* HostProcess.Environment);
  return FeedRelease.of({
    get: Effect.fn("FeedRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release track." }),
        ),
      );
      if (feed === undefined) {
        return yield* new ServerNpmReleaseError({
          reason: "This server has no update feed configured.",
        });
      }
      return yield* readFeedVersion(feed, spec).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, architecture),
        Effect.mapError((error) => new ServerNpmReleaseError({ reason: error.reason })),
      );
    }),
  });
});

export const layer = Layer.effect(FeedRelease, make());
