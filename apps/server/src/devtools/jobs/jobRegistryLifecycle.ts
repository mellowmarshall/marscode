// oxlint-disable effecttsgo/global-timers -- Bounded grace-window teardown controller for JobRegistry bridges.

export interface BridgeTeardownGraceOptions {
  readonly graceMs: number;
  readonly hasActiveSubscribers: () => boolean;
  readonly onTeardown: () => void;
}

/**
 * Keeps job bridges warm across brief SSE mux reconnects while guaranteeing teardown if a
 * connecting stream aborts before subscribing.
 */
export class BridgeTeardownGrace {
  private readonly graceMs: number;
  private readonly hasActiveSubscribers: () => boolean;
  private readonly onTeardown: () => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingConnects = 0;
  private bridgesActive = false;

  constructor(options: BridgeTeardownGraceOptions) {
    this.graceMs = options.graceMs;
    this.hasActiveSubscribers = options.hasActiveSubscribers;
    this.onTeardown = options.onTeardown;
  }

  markBridgesActive(): void {
    this.cancel();
    this.bridgesActive = true;
  }

  markBridgesStopped(): void {
    this.cancel();
    this.bridgesActive = false;
  }

  beginConnect(): void {
    this.pendingConnects += 1;
    this.cancel();
  }

  endConnect(): void {
    this.pendingConnects = Math.max(0, this.pendingConnects - 1);
  }

  schedule(): void {
    this.cancel();
    if (this.hasActiveSubscribers() || this.pendingConnects > 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.hasActiveSubscribers() || this.pendingConnects > 0) return;
      this.bridgesActive = false;
      this.onTeardown();
    }, this.graceMs);
    this.timer.unref();
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

export async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref();
    }),
  ]);
  if (timer !== null) clearTimeout(timer);
}
