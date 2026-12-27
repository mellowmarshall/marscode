// oxlint-disable effecttsgo/global-timers -- Authenticated PeerLink HTTP routes for forwarding ship-queue CLI commands to a controller environment.
import {
  PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE,
  PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE,
  PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES,
  PEER_LINK_SHIP_QUEUE_MAX_SUBMIT_BODY_BYTES,
  PEER_LINK_SHIP_QUEUE_RESUME_ROUTE,
  PEER_LINK_SHIP_QUEUE_STATUS_ROUTE,
  PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE,
  PEER_LINK_SHIP_QUEUE_WATCH_ROUTE,
} from "@t3tools/contracts/peerLink";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerShipQueueReceiver from "./PeerShipQueueReceiver.ts";
import { makePeerCiWorkerRoutes } from "./shipQueueCiHttp.ts";
import { makeSpokeLifecycleRoutes } from "./shipQueueSpokeHttp.ts";

const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);
const PING_INTERVAL_MS = 20_000;
const NO_STORE = { "cache-control": "no-store" };
const NDJSON_HEADERS = {
  "cache-control": "no-store, no-transform",
  "x-accel-buffering": "no",
  "x-content-type-options": "nosniff",
} as const;

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const jsonError = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

const withLinkExpiry = (
  response: HttpServerResponse.HttpServerResponse,
  linkExpiresAt: DateTime.Utc | undefined,
) =>
  linkExpiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(
        response,
        McpInvocationContext.LINK_EXPIRES_AT_HEADER,
        DateTime.formatIso(linkExpiresAt),
      );

const admitFullAccessLink = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) {
    return jsonError(403, "This route does not accept browser requests.");
  }
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const verify = auth.authenticateMcpClient(request).pipe(Effect.option);
  const client = yield* verify;
  if (client._tag === "None") {
    return jsonError(401, "Only a linked environment's session is accepted here.");
  }
  if (!client.value.peerLink) {
    return jsonError(403, "Only a peer link session is accepted here.");
  }
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return jsonError(403, "Linked environments are disabled by policy.");
  }
  const maxRuntimeMode = settings.managedPolicy?.limits?.maxRuntimeMode;
  if (
    client.value.access !== "full-access" ||
    (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
  ) {
    return jsonError(403, "Only a full-access peer link may use ship-queue forwarding.");
  }
  const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
  if (current === null) {
    return jsonError(
      503,
      "Ship Queue settings are unavailable on this controller; refusing inbound forwarding.",
    );
  }
  if (!current.plugins.shipQueue.enabled) {
    return jsonError(503, "Ship Queue is disabled on this controller.");
  }
  const envOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const selfId = envOpt._tag === "Some" ? yield* envOpt.value.getEnvironmentId : undefined;
  const controllerPeerId = current?.plugins.shipQueue.controllerPeerId ?? null;
  if (controllerPeerId && controllerPeerId !== selfId) {
    return jsonError(
      409,
      "This environment forwards ship-queue commands to another controller and refuses inbound forwarding to prevent loops.",
    );
  }
  return {
    caller: client.value,
    linkExpiresAt: client.value.linkExpiresAt,
    revoked: verify.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: (cur) => cur._tag === "None",
      }),
    ),
  };
});

function isMaxBodySizeError(error: unknown, depth = 0): boolean {
  if (!error || depth > 4) return false;
  if (typeof error === "string") return /max ?body|too large|exceeds|limit/i.test(error);
  if (typeof error !== "object") return false;
  const rec = error as {
    readonly _tag?: unknown;
    readonly reason?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
  };
  if (rec._tag === "MaxBodySize" || rec.reason === "MaxBodySize") return true;
  if (typeof rec.message === "string" && /max ?body|too large|exceeds|limit/i.test(rec.message)) {
    return true;
  }
  return isMaxBodySizeError(rec.reason, depth + 1) || isMaxBodySizeError(rec.cause, depth + 1);
}

const readJsonObject = Effect.fn("ShipQueuePeerHttp.readJsonObject")(function* (maxBytes: number) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const declaredLength = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return jsonError(413, "Request body too large.");
  }
  const textResult = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.map((text) => ({ ok: true as const, text })),
    Effect.catch((error) =>
      Effect.succeed({
        ok: false as const,
        status: isMaxBodySizeError(error) ? 413 : 400,
        message: isMaxBodySizeError(error)
          ? "Request body too large."
          : "Unable to read request body.",
      }),
    ),
  );
  if (!textResult.ok) return jsonError(textResult.status, textResult.message);
  if (Buffer.byteLength(textResult.text, "utf8") > maxBytes) {
    return jsonError(413, "Request body too large.");
  }
  const parsed = yield* decodeUnknownJson(textResult.text).pipe(Effect.option);
  if (
    Option.isNone(parsed) ||
    !parsed.value ||
    typeof parsed.value !== "object" ||
    Array.isArray(parsed.value)
  ) {
    return jsonError(400, "Expected JSON object body.");
  }
  return parsed.value as Record<string, unknown>;
});

function ndjsonStreamResponse<TEvent extends Record<string, unknown>>(input: {
  readonly linkExpiresAt: DateTime.Utc | undefined;
  readonly abortOnClose: boolean;
  readonly revoked?: Effect.Effect<unknown, never> | undefined;
  readonly run: (
    write: (event: TEvent | { readonly type: "ping" }) => void,
    signal: AbortSignal,
  ) => Promise<void>;
}): HttpServerResponse.HttpServerResponse {
  const encoder = new TextEncoder();
  const abortController = new AbortController();
  let cleanupFn: (() => void) | null = null;
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const finish = () => {
        if (closed) return;
        closed = true;
        clearInterval(pingTimer);
        if (input.abortOnClose) abortController.abort();
        try {
          controller.close();
        } catch {}
      };
      cleanupFn = finish;
      const write = (event: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          finish();
        }
      };
      const pingTimer = setInterval(() => write({ type: "ping" }), PING_INTERVAL_MS);
      pingTimer.unref();
      void input
        .run(write as (event: TEvent | { readonly type: "ping" }) => void, abortController.signal)
        .catch((err) => {
          write({
            type: "stderr",
            text: `ship-queue: ${err instanceof Error ? err.message : String(err)}\n`,
          });
          write({ type: "exit", code: 1 });
        })
        .finally(finish);
    },
    cancel() {
      cleanupFn?.();
      cleanupFn = null;
    },
  });

  const baseStream = Stream.fromReadableStream({
    evaluate: () => webStream,
    onError: () => undefined,
  }).pipe(Stream.catch(() => Stream.empty));
  const stream = input.revoked ? baseStream.pipe(Stream.interruptWhen(input.revoked)) : baseStream;

  return withLinkExpiry(
    HttpServerResponse.stream(
      stream.pipe(
        Stream.ensuring(
          Effect.sync(() => {
            cleanupFn?.();
            cleanupFn = null;
          }),
        ),
      ),
      {
        contentType: "application/x-ndjson",
        headers: NDJSON_HEADERS,
      },
    ),
    input.linkExpiresAt,
  );
}

function makeSubmitRoute(receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"]) {
  return HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SUBMIT_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      const review = body.review;
      if (
        typeof body.repo !== "string" ||
        typeof body.branch !== "string" ||
        typeof body.headSha !== "string" ||
        typeof body.title !== "string" ||
        typeof body.body !== "string" ||
        typeof body.noStart !== "boolean" ||
        typeof body.skipPreflight !== "boolean" ||
        typeof body.bundleBase64 !== "string" ||
        !review ||
        typeof review !== "object" ||
        Array.isArray(review)
      ) {
        return withLinkExpiry(jsonError(400, "Invalid submit payload."), admitted.linkExpiresAt);
      }
      const rev = review as Record<string, unknown>;
      if (
        (rev.source !== "file" && rev.source !== "thread" && rev.source !== "body") ||
        typeof rev.log !== "string"
      ) {
        return withLinkExpiry(
          jsonError(400, "Invalid submit review payload."),
          admitted.linkExpiresAt,
        );
      }
      const rawOrigin =
        typeof body.senderEnvironmentId === "string" ? body.senderEnvironmentId.trim() : "";
      const originEnvironmentId = rawOrigin || `peer-session:${admitted.caller.sessionId}`;
      const result = yield* Effect.promise(() =>
        receiver.submit(
          {
            repo: body.repo as string,
            branch: body.branch as string,
            ...(typeof body.baseBranch === "string" ? { baseBranch: body.baseBranch } : {}),
            headSha: body.headSha as string,
            title: body.title as string,
            body: body.body as string,
            review: {
              source: rev.source as "file" | "thread" | "body",
              log: rev.log as string,
              ...(typeof rev.threadId === "string" ? { threadId: rev.threadId } : {}),
            },
            ...(typeof body.session === "string" ? { session: body.session } : {}),
            ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
            originEnvironmentId,
            originSessionId: admitted.caller.sessionId,
            noStart: body.noStart as boolean,
            skipPreflight: body.skipPreflight as boolean,
            bundleBase64: body.bundleBase64 as string,
          },
          admitted.caller.label,
        ),
      );
      return withLinkExpiry(
        HttpServerResponse.jsonUnsafe(
          {
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            ...(result.jobId ? { jobId: result.jobId } : {}),
          },
          { status: result.httpStatus, headers: NO_STORE },
        ),
        admitted.linkExpiresAt,
      );
    }),
  );
}

function makeStatusRoute(receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"]) {
  return HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_STATUS_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      if (
        typeof body.json !== "boolean" ||
        typeof body.all !== "boolean" ||
        !Array.isArray(body.ids) ||
        !body.ids.every((id) => typeof id === "string")
      ) {
        return withLinkExpiry(jsonError(400, "Invalid status payload."), admitted.linkExpiresAt);
      }
      const result = yield* Effect.promise(() =>
        receiver.status({
          json: body.json as boolean,
          all: body.all as boolean,
          ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
          ids: body.ids as string[],
        }),
      );
      return withLinkExpiry(
        HttpServerResponse.jsonUnsafe(
          {
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
          },
          { status: result.httpStatus, headers: NO_STORE },
        ),
        admitted.linkExpiresAt,
      );
    }),
  );
}

function makeCancelRoute(receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"]) {
  return HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      if (typeof body.jobId !== "string") {
        return withLinkExpiry(jsonError(400, "Invalid cancel payload."), admitted.linkExpiresAt);
      }
      const result = yield* Effect.promise(() => receiver.cancel(body.jobId as string));
      return withLinkExpiry(
        HttpServerResponse.jsonUnsafe(
          { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
          { status: result.httpStatus, headers: NO_STORE },
        ),
        admitted.linkExpiresAt,
      );
    }),
  );
}

function makeWatchRoute(receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"]) {
  return HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_WATCH_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      if (typeof body.jobId !== "string") {
        return withLinkExpiry(jsonError(400, "Invalid watch payload."), admitted.linkExpiresAt);
      }
      return ndjsonStreamResponse({
        linkExpiresAt: admitted.linkExpiresAt,
        abortOnClose: true,
        revoked: admitted.revoked,
        run: (write, signal) => receiver.watch(body.jobId as string, write, signal),
      });
    }),
  );
}

function makeResumeRoute(receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"]) {
  return HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_RESUME_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      if (typeof body.jobId !== "string" || typeof body.reason !== "string") {
        return withLinkExpiry(jsonError(400, "Invalid resume payload."), admitted.linkExpiresAt);
      }
      return ndjsonStreamResponse({
        linkExpiresAt: admitted.linkExpiresAt,
        abortOnClose: true,
        revoked: admitted.revoked,
        run: (write, signal) =>
          receiver.resume(
            {
              jobId: body.jobId as string,
              reason: body.reason as string,
              ...(body.verb === "override" || body.verb === "resume" ? { verb: body.verb } : {}),
            },
            write,
            signal,
          ),
      });
    }),
  );
}

function makeDeployRoute(receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"]) {
  return HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitFullAccessLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_SMALL_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      if (typeof body.where !== "string" || typeof body.json !== "boolean") {
        return withLinkExpiry(jsonError(400, "Invalid deploy payload."), admitted.linkExpiresAt);
      }
      return ndjsonStreamResponse({
        linkExpiresAt: admitted.linkExpiresAt,
        abortOnClose: false,
        run: (write) =>
          receiver.deploy(
            {
              where: body.where as string,
              ...(typeof body.env === "string" ? { env: body.env } : {}),
              ...(typeof body.sha === "string" ? { sha: body.sha } : {}),
              ...(typeof body.runId === "string" ? { runId: body.runId } : {}),
              ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
              ...(typeof body.actor === "string" ? { actor: body.actor } : {}),
              json: body.json as boolean,
            },
            admitted.caller.label,
            write,
          ),
      });
    }),
  );
}

/** Authenticated PeerLink HTTP routes for forwarding ship-queue CLI commands to this controller. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const receiver = yield* PeerShipQueueReceiver.PeerShipQueueReceiver;
    return Layer.mergeAll(
      makeSubmitRoute(receiver),
      makeStatusRoute(receiver),
      makeCancelRoute(receiver),
      makeWatchRoute(receiver),
      makeResumeRoute(receiver),
      makeDeployRoute(receiver),
      makeSpokeLifecycleRoutes(receiver, {
        admitFullAccessLink,
        readJsonObject,
        jsonError,
        withLinkExpiry,
      }),
      makePeerCiWorkerRoutes(receiver, {
        readJsonObject,
        jsonError,
        withLinkExpiry,
        ndjsonStreamResponse,
      }),
    );
  }),
);
