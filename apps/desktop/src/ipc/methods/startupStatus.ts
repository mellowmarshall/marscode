import { DesktopStartupStatusSchema } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getStartupStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_STARTUP_STATUS_CHANNEL,
  payload: Schema.Void,
  result: DesktopStartupStatusSchema,
  handler: Effect.fn("desktop.ipc.startupStatus.get")(function* () {
    const { primaryBackendStartupStatus } = yield* DesktopState.DesktopState;
    return yield* SubscriptionRef.get(primaryBackendStartupStatus);
  }),
});

export const installStartupStatusForwarding = Effect.fn(
  "desktop.ipc.startupStatus.installForwarding",
)(function* () {
  const { primaryBackendStartupStatus } = yield* DesktopState.DesktopState;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  yield* SubscriptionRef.changes(primaryBackendStartupStatus).pipe(
    Stream.drop(1),
    Stream.runForEach((status) =>
      electronWindow.sendAll(IpcChannels.STARTUP_STATUS_CHANNEL, status),
    ),
    Effect.forkScoped,
  );
});
