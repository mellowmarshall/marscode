import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { makeWsRpcProtocolClient, PING_TIMEOUT } from "../rpc/protocol.ts";
import type { PreparedConnection } from "./model.ts";

const SOCKET_OPEN_TIMEOUT = "15 seconds";

/**
 * The normal session refuses to open against an outdated host, so this opens a bare socket for
 * the RPCs whose wire shape has not changed across protocol versions.
 */
export const openOutdatedHostClient = Effect.fn("clientRuntime.connection.openOutdatedHostClient")(
  function* (prepared: PreparedConnection) {
    const webSocketConstructor = yield* Socket.WebSocketConstructor;
    const protocolContext = yield* Layer.build(
      Layer.effect(
        RpcClient.Protocol,
        RpcClient.makeProtocolSocket({
          pingTimeout: PING_TIMEOUT,
          retryTransientErrors: false,
          retryPolicy: Schedule.recurs(0),
        }),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            Socket.layerWebSocket(prepared.socketUrl, {
              openTimeout: SOCKET_OPEN_TIMEOUT,
              ...(prepared.socketHeaders ? { headers: prepared.socketHeaders } : {}),
            }).pipe(
              Layer.provide(Layer.succeed(Socket.WebSocketConstructor, webSocketConstructor)),
            ),
            RpcSerialization.layerJson,
          ),
        ),
      ),
    );
    return yield* makeWsRpcProtocolClient.pipe(Effect.provide(protocolContext));
  },
);
