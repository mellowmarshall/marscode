import {
  PEER_LINK_SHIP_QUEUE_APPROVAL_DECIDE_ROUTE,
  PEER_LINK_SHIP_QUEUE_LOG_ROUTE,
  PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES,
  PEER_LINK_SHIP_QUEUE_SPOKE_STATE_ROUTE,
} from "@t3tools/contracts/peerLink";
import type { DeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import type { GuardGrantScope } from "@t3tools/guard-protocol/protocol";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type * as PeerShipQueueReceiver from "./PeerShipQueueReceiver.ts";

const NO_STORE = { "cache-control": "no-store" };
const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
const VALID_SCOPES = new Set<GuardGrantScope>(["once", "bundle", "task"]);

function derivePeerApprovedVia(caller: {
  readonly sessionId: string;
  readonly label: string;
}): string {
  const safeLabel = caller.label
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  const safeActor = safeLabel || caller.sessionId.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 24);
  return safeActor ? `t3-peer-approval:${safeActor}` : "t3-peer-approval";
}
const VALID_DEPLOY_ENVS = new Set<DeployApprovalEnv>([
  "default",
  "test",
  "prod",
  "both",
  "socials",
  "default_and_socials",
]);

export interface ShipQueuePeerHttpHelpers {
  readonly admitFullAccessLink: Effect.Effect<
    | HttpServerResponse.HttpServerResponse
    | {
        readonly caller: { readonly sessionId: string; readonly label: string };
        readonly linkExpiresAt: DateTime.Utc | undefined;
      },
    never,
    | EnvironmentAuth.EnvironmentAuth
    | ServerSettings.ServerSettingsService
    | HttpServerRequest.HttpServerRequest
  >;
  readonly readJsonObject: (
    maxBytes: number,
  ) => Effect.Effect<
    HttpServerResponse.HttpServerResponse | Record<string, unknown>,
    never,
    HttpServerRequest.HttpServerRequest
  >;
  readonly jsonError: (status: number, error: string) => HttpServerResponse.HttpServerResponse;
  readonly withLinkExpiry: (
    response: HttpServerResponse.HttpServerResponse,
    linkExpiresAt: DateTime.Utc | undefined,
  ) => HttpServerResponse.HttpServerResponse;
}

export function makeSpokeLifecycleRoutes(
  receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"],
  helpers: ShipQueuePeerHttpHelpers,
) {
  const spokeStateRoute = HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_SPOKE_STATE_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* helpers.admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* helpers.readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      const rawTracked = body.trackedJobIds;
      if (
        rawTracked !== undefined &&
        (!Array.isArray(rawTracked) || !rawTracked.every((id) => typeof id === "string"))
      ) {
        return helpers.withLinkExpiry(
          helpers.jsonError(400, "Invalid spoke-state payload."),
          admitted.linkExpiresAt,
        );
      }
      const state = yield* Effect.promise(() =>
        receiver.spokeState({
          originSessionId: admitted.caller.sessionId,
          ...(rawTracked ? { trackedJobIds: rawTracked as ReadonlyArray<string> } : {}),
        }),
      );
      return helpers.withLinkExpiry(
        HttpServerResponse.jsonUnsafe(state, { status: 200, headers: NO_STORE }),
        admitted.linkExpiresAt,
      );
    }),
  );

  const approvalDecideRoute = HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_APPROVAL_DECIDE_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* helpers.admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* helpers.readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      if (
        typeof body.requestId !== "string" ||
        !body.requestId.trim() ||
        (body.decision !== "approve" && body.decision !== "deny")
      ) {
        return helpers.withLinkExpiry(
          helpers.jsonError(400, "Invalid approval decision payload."),
          admitted.linkExpiresAt,
        );
      }
      const scope =
        typeof body.scope === "string" && VALID_SCOPES.has(body.scope as GuardGrantScope)
          ? (body.scope as GuardGrantScope)
          : undefined;
      const deployEnv =
        typeof body.deployEnv === "string" &&
        VALID_DEPLOY_ENVS.has(body.deployEnv as DeployApprovalEnv)
          ? (body.deployEnv as DeployApprovalEnv)
          : undefined;
      const result = yield* Effect.promise(() =>
        receiver.decideApproval({
          originSessionId: admitted.caller.sessionId,
          requestId: body.requestId as string,
          resolve: {
            decision: body.decision as "approve" | "deny",
            ...(scope ? { scope } : {}),
            ...(deployEnv ? { deployEnv } : {}),
            ...(body.setAuto === true ? { setAuto: true } : {}),
            ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
            approvedVia: derivePeerApprovedVia(admitted.caller),
          },
        }),
      );
      return helpers.withLinkExpiry(
        HttpServerResponse.jsonUnsafe(
          {
            found: result.found,
            ok: result.ok,
            ...(result.error ? { error: result.error } : {}),
          },
          { status: result.httpStatus, headers: NO_STORE },
        ),
        admitted.linkExpiresAt,
      );
    }),
  );

  const jobLogRoute = HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_LOG_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* helpers.admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* helpers.readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      if (typeof body.jobId !== "string" || !body.jobId.trim()) {
        return helpers.withLinkExpiry(
          helpers.jsonError(400, "Invalid log payload."),
          admitted.linkExpiresAt,
        );
      }
      const result = yield* Effect.promise(() =>
        receiver.readJobLog({
          jobId: body.jobId as string,
          ...(typeof body.includeLive === "boolean" ? { includeLive: body.includeLive } : {}),
        }),
      );
      return helpers.withLinkExpiry(
        HttpServerResponse.jsonUnsafe(
          { logState: result.logState, logTail: result.logTail },
          { status: result.httpStatus, headers: NO_STORE },
        ),
        admitted.linkExpiresAt,
      );
    }),
  );

  return Layer.mergeAll(spokeStateRoute, approvalDecideRoute, jobLogRoute);
}
