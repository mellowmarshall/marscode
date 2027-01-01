import { BrowserWindow, session } from "electron";

interface ActiveVideoStream {
  readonly streamId: string;
  readonly webContents: Electron.WebContents;
  readonly window: BrowserWindow;
  closed: boolean;
}

const isLoopbackEncoderUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
};

/**
 * Manages hidden isolated Electron `BrowserWindow` instances that capture a desktop
 * preview tab's `WebContents` via Chromium's zero-copy `setDisplayMediaRequestHandler`
 * and encode H.264/VP8 frames using native WebCodecs `VideoEncoder` directly into the
 * local server's loopback WebSocket bridge.
 */
export class DesktopVideoStreamer {
  private readonly streams = new Map<string, ActiveVideoStream>();
  private readonly unthrottledCounts = new WeakMap<Electron.WebContents, number>();

  start(input: {
    readonly streamId: string;
    readonly webContents: Electron.WebContents;
    readonly encoderUrl: string;
    readonly onFailed: (reason: string) => void;
  }): boolean {
    this.stop(input.streamId);
    if (!isLoopbackEncoderUrl(input.encoderUrl)) {
      input.onFailed("Refused non-loopback video encoder URL.");
      return false;
    }
    if (input.webContents.isDestroyed()) {
      input.onFailed("Preview tab webContents is destroyed.");
      return false;
    }
    if (typeof BrowserWindow !== "function" || typeof session?.fromPartition !== "function") {
      input.onFailed("Electron BrowserWindow is unavailable.");
      return false;
    }

    const partition = `t3code-preview-video-${input.streamId}`;
    const encoderSession = session.fromPartition(partition, { cache: false });
    encoderSession.setDisplayMediaRequestHandler((_request, callback) => {
      if (input.webContents.isDestroyed()) {
        callback({});
        return;
      }
      callback({ video: input.webContents.mainFrame });
      if (typeof input.webContents.invalidate === "function") {
        input.webContents.invalidate();
      }
    });

    const win = new BrowserWindow({
      show: false,
      width: 32,
      height: 32,
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    const entry: ActiveVideoStream = {
      streamId: input.streamId,
      webContents: input.webContents,
      window: win,
      closed: false,
    };
    this.streams.set(input.streamId, entry);
    this.holdUnthrottled(input.webContents);

    const fail = (reason: string) => {
      if (entry.closed) return;
      this.stop(input.streamId);
      input.onFailed(reason);
    };

    win.webContents.once("render-process-gone", (_event, details) => {
      fail(`Desktop video encoder exited (${details.reason}).`);
    });
    win.webContents.once("did-fail-load", (_event, code, description) => {
      fail(`Desktop video encoder failed to load (${code}: ${description}).`);
    });
    win.once("closed", () => {
      if (!entry.closed) {
        this.streams.delete(input.streamId);
        entry.closed = true;
        this.releaseUnthrottled(entry.webContents);
      }
    });

    // Warm the guest compositor once so a hidden webview begins producing frames immediately.
    void input.webContents.capturePage().catch(() => undefined);
    void win.loadURL(input.encoderUrl).catch((cause: unknown) => {
      fail(cause instanceof Error ? cause.message : String(cause));
    });
    return true;
  }

  stop(streamId: string): void {
    const entry = this.streams.get(streamId);
    if (!entry) return;
    this.streams.delete(streamId);
    if (entry.closed) return;
    entry.closed = true;
    this.releaseUnthrottled(entry.webContents);
    try {
      if (!entry.window.isDestroyed()) {
        entry.window.webContents.session.setDisplayMediaRequestHandler(null);
        entry.window.destroy();
      }
    } catch {}
  }

  stopAll(): void {
    for (const streamId of this.streams.keys()) {
      this.stop(streamId);
    }
  }

  private holdUnthrottled(wc: Electron.WebContents): void {
    const count = this.unthrottledCounts.get(wc) ?? 0;
    this.unthrottledCounts.set(wc, count + 1);
    if (count === 0 && !wc.isDestroyed()) {
      try {
        wc.setBackgroundThrottling(false);
      } catch {}
    }
  }

  private releaseUnthrottled(wc: Electron.WebContents): void {
    const count = this.unthrottledCounts.get(wc) ?? 0;
    if (count <= 1) {
      this.unthrottledCounts.delete(wc);
      if (!wc.isDestroyed()) {
        try {
          wc.setBackgroundThrottling(true);
        } catch {}
      }
    } else {
      this.unthrottledCounts.set(wc, count - 1);
    }
  }
}
