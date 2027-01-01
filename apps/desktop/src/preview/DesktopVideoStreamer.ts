import { BrowserWindow, session } from "electron";

import { holdGuestBackgroundThrottlingOff } from "../window/backgroundThrottling.ts";

const SHARED_VIDEO_PARTITION = "t3code-preview-video";

interface ActiveVideoStream {
  readonly streamId: string;
  readonly webContents: Electron.WebContents;
  readonly window: BrowserWindow;
  readonly expectedOrigin: string;
  closed: boolean;
}

const parseLoopbackEncoderOrigin = (rawUrl: string): string | null => {
  const parsed = URL.parse(rawUrl);
  if (parsed === null || parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    return null;
  }
  return parsed.origin;
};

const matchesEncoderFrame = (
  requestFrame: Electron.WebFrameMain | null | undefined,
  window: BrowserWindow,
): boolean => {
  if (!requestFrame || window.isDestroyed()) return false;
  const mainFrame = window.webContents.mainFrame;
  if (!mainFrame) return false;
  return (
    requestFrame === mainFrame ||
    (requestFrame.frameTreeNodeId !== undefined &&
      requestFrame.frameTreeNodeId === mainFrame.frameTreeNodeId)
  );
};

/**
 * Manages hidden isolated Electron `BrowserWindow` instances that capture a desktop
 * preview tab's `WebContents` via Chromium's zero-copy `setDisplayMediaRequestHandler`
 * and encode H.264/VP8 frames using native WebCodecs `VideoEncoder` directly into the
 * local server's loopback WebSocket bridge.
 */
export class DesktopVideoStreamer {
  private readonly streams = new Map<string, ActiveVideoStream>();
  private sharedSession: Electron.Session | null = null;

  start(input: {
    readonly streamId: string;
    readonly webContents: Electron.WebContents;
    readonly encoderUrl: string;
    readonly onFailed: (reason: string) => void;
  }): boolean {
    this.stop(input.streamId);
    const expectedOrigin = parseLoopbackEncoderOrigin(input.encoderUrl);
    if (expectedOrigin === null) {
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

    const encoderSession = session.fromPartition(SHARED_VIDEO_PARTITION, { cache: false });
    this.ensureDisplayMediaHandler(encoderSession);

    const win = new BrowserWindow({
      show: false,
      width: 32,
      height: 32,
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        partition: SHARED_VIDEO_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, url) => {
      if (url !== input.encoderUrl) event.preventDefault();
    });
    win.webContents.on("will-redirect", (event) => {
      event.preventDefault();
    });

    const entry: ActiveVideoStream = {
      streamId: input.streamId,
      webContents: input.webContents,
      window: win,
      expectedOrigin,
      closed: false,
    };
    this.streams.set(input.streamId, entry);
    this.setGuestThrottlingHold(input.webContents, input.streamId, true);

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
      fail("Desktop video encoder window closed.");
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
    this.setGuestThrottlingHold(entry.webContents, streamId, false);
    if (this.streams.size === 0 && this.sharedSession !== null) {
      try {
        this.sharedSession.setDisplayMediaRequestHandler(null);
      } catch {}
      this.sharedSession = null;
    }
    try {
      if (!entry.window.isDestroyed()) {
        entry.window.destroy();
      }
    } catch {}
  }

  stopAll(): void {
    for (const streamId of this.streams.keys()) {
      this.stop(streamId);
    }
  }

  private ensureDisplayMediaHandler(encoderSession: Electron.Session): void {
    if (this.sharedSession === encoderSession) return;
    this.sharedSession = encoderSession;
    encoderSession.setDisplayMediaRequestHandler((request, callback) => {
      const origin = request.securityOrigin ? URL.parse(request.securityOrigin)?.origin : null;
      let matched: ActiveVideoStream | undefined;
      if (origin !== null) {
        for (const candidate of this.streams.values()) {
          if (
            !candidate.closed &&
            candidate.expectedOrigin === origin &&
            matchesEncoderFrame(request.frame, candidate.window)
          ) {
            matched = candidate;
            break;
          }
        }
      }
      if (!matched || matched.webContents.isDestroyed()) {
        callback({});
        return;
      }
      callback({ video: matched.webContents.mainFrame });
      if (typeof matched.webContents.invalidate === "function") {
        matched.webContents.invalidate();
      }
    });
  }

  private setGuestThrottlingHold(wc: Electron.WebContents, streamId: string, held: boolean): void {
    if (wc.isDestroyed()) return;
    try {
      holdGuestBackgroundThrottlingOff(wc, `video-stream:${streamId}`, held);
    } catch {}
  }
}
