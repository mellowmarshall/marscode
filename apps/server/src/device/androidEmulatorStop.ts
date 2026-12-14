import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { DeviceHostReady } from "./DeviceHost.ts";

const SIGNAL_TIMEOUT = Duration.seconds(10);
const EXIT_POLL_INTERVAL = Duration.millis(1_500);
const TERMINATE_GRACE = Duration.seconds(30);
const KILL_GRACE = Duration.seconds(6);
const EMULATOR_PORT = /^emulator-(\d+)$/;

const SIGNAL_EMULATOR = `pids=$(ps -axww -o pid=,args= | awk -v port="$1" '$2 ~ /(^|\\/)qemu-system[^\\/]*$/ { for (i = 2; i < NF; i++) if ($i == "-port" && $(i + 1) == port) { print $1; break } }')
[ -n "$pids" ] || exit 3
kill -s "$2" $pids`;

export const forceStopAndroidEmulator = Effect.fn("forceStopAndroidEmulator")(function* (
  run: DeviceHostReady["run"],
  serial: string,
  exited: Effect.Effect<boolean>,
) {
  const port = EMULATOR_PORT.exec(serial)?.[1];
  if (port === undefined) return false;
  const signal = (name: "TERM" | "KILL") =>
    run("sh", ["-c", SIGNAL_EMULATOR, "sh", port, name], {
      timeoutMs: Duration.toMillis(SIGNAL_TIMEOUT),
    }).pipe(Effect.map(({ code }) => code === 0));
  const exitedWithin = Effect.fnUntraced(function* (grace: Duration.Duration) {
    const deadlineMs = (yield* Clock.currentTimeMillis) + Duration.toMillis(grace);
    while (true) {
      if (yield* exited) return true;
      if ((yield* Clock.currentTimeMillis) >= deadlineMs) return false;
      yield* Effect.sleep(EXIT_POLL_INTERVAL);
    }
  });
  if (!(yield* signal("TERM"))) return false;
  if (yield* exitedWithin(TERMINATE_GRACE)) return true;
  yield* Effect.logWarning("Android emulator outlasted SIGTERM; sending SIGKILL", { serial });
  yield* signal("KILL");
  return yield* exitedWithin(KILL_GRACE);
});
