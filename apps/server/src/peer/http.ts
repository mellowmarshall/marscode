import {
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerAgentConfigSync from "./PeerAgentConfigSync.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerMcpSync from "./PeerMcpSync.ts";
import * as PeerProviderSync from "./PeerProviderSync.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const providerSyncReceiver = yield* PeerProviderSync.PeerProviderSyncReceiver;
    const mcpSyncReceiver = yield* PeerMcpSync.PeerMcpSyncReceiver;
    const agentConfigSyncReceiver = yield* PeerAgentConfigSync.PeerAgentConfigSyncReceiver;
    const authenticatePeerLinkRequest = Effect.fn("environment.peerLink.authenticate")(
      function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* noStore;
        if (request.headers.origin !== undefined) {
          return yield* new EnvironmentHttpForbiddenError({
            message: "This route does not accept browser requests.",
          });
        }
        const caller = yield* auth.authenticateMcpClient(request).pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
            Effect.fail(
              new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
            Effect.fail(
              new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              }),
            ),
          ),
        );
        if (caller.linkExpiresAt !== undefined) {
          const expiresAtIso = DateTime.formatIso(caller.linkExpiresAt);
          yield* HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(
              HttpServerResponse.setHeader(
                response,
                McpInvocationContext.LINK_EXPIRES_AT_HEADER,
                expiresAtIso,
              ),
            ),
          );
        }
        return caller;
      },
    );
    return handlers
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const caller = yield* authenticatePeerLinkRequest();
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () =>
              Effect.fail(
                new EnvironmentHttpUnauthorizedError({
                  message: "Only a linked environment's session is accepted here.",
                }),
              ),
            ),
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      )
      .handle(
        "providerSync",
        Effect.fn("environment.peerLink.providerSync")(function* (args) {
          const caller = yield* authenticatePeerLinkRequest();
          return yield* providerSyncReceiver.apply(caller, args.payload).pipe(
            Effect.catchTags({
              PeerProviderSyncRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
          );
        }),
      )
      .handle(
        "mcpSync",
        Effect.fn("environment.peerLink.mcpSync")(function* (args) {
          const caller = yield* authenticatePeerLinkRequest();
          return yield* mcpSyncReceiver.apply(caller, args.payload).pipe(
            Effect.catchTags({
              PeerMcpSyncRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
          );
        }),
      )
      .handle(
        "agentConfigSync",
        Effect.fn("environment.peerLink.agentConfigSync")(function* (args) {
          const caller = yield* authenticatePeerLinkRequest();
          return yield* agentConfigSyncReceiver.apply(caller, args.payload).pipe(
            Effect.catchTags({
              PeerAgentConfigSyncRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
          );
        }),
      );
  }),
);
