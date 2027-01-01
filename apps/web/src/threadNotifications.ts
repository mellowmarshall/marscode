import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-react";

import approvalUrl from "./assets/notification-approval.mp3";
import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";
import { isElectron } from "./env";

export type NotificationSoundKind = "completion" | "input" | "approval";

const NOTIFICATION_SOUND_URLS: Readonly<Record<NotificationSoundKind, string>> = {
  completion: completionUrl,
  input: inputUrl,
  approval: approvalUrl,
};

type NotificationMode = ClientSettings["notificationMode"];
export const NOTIFICATION_MODE_LABELS = {
  off: msg({ context: "notification setting, no notifications or sound" })`Off`,
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationMode, string | Msg>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: EnvironmentId, threadId: ThreadId): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number) {
  const bridge = window.desktopBridge;
  let image: string | null = null;
  if (count > 0 && (!bridge || bridge.getClientPlatform() === "win32")) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context) {
      context.fillStyle = "#e5484d";
      context.beginPath();
      context.arc(32, 32, 28, 0, Math.PI * 2);
      context.fill();
      context.fillStyle = "white";
      context.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(count > 9 ? "9+" : String(count), 32, 34);
      image = canvas.toDataURL("image/png");
    }
  }
  if (!bridge) {
    if (image) {
      if (!badgeFavicon) {
        originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        originalFavicon?.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = image;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
  }
  void bridge?.setNotificationBadge({ count, image }).catch(() => undefined);
}

let audioContext: AudioContext | undefined;
let preloaded = false;
const buffers = new Map<string, Promise<AudioBuffer>>();
/** When each sound's current playback ends, on the audio context's clock. */
const playingUntil = new Map<string, number>();
/** Coalescing window (ms epoch) for the HTMLAudioElement fallback path. */
const fallbackPlayingUntilMs = new Map<string, number>();
const FALLBACK_COALESCE_MS = 900;
const AUDIO_RESUME_TIMEOUT_MS = 300;

function loadNotificationBuffer(url: string): Promise<AudioBuffer> {
  let buffer = buffers.get(url);
  if (!buffer) {
    buffer = fetch(url)
      .then((response) => response.arrayBuffer())
      .then((data) => (audioContext ?? new OfflineAudioContext(1, 1, 48_000)).decodeAudioData(data))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, buffer);
  }
  return buffer;
}

/** Called from a gesture so browsers allow later background playback. */
export function unlockNotificationAudio() {
  // Firefox's dom.webaudio.enabled=false removes AudioContext.
  if (typeof AudioContext === "undefined") return;
  // Chromium's audio process starts with the first AudioContext and stays until the app quits, so
  // desktop, which needs no gesture, waits for the first alert.
  if (!isElectron) {
    audioContext ??= new AudioContext();
    void audioContext.resume().catch(() => undefined);
  }
  if (preloaded) return;
  preloaded = true;
  // Fetch and decode during interaction so the first alert is ready when the thread finishes.
  for (const url of Object.values(NOTIFICATION_SOUND_URLS)) {
    void loadNotificationBuffer(url).catch(() => undefined);
  }
}

async function playFallbackAudioElement(url: string, shouldPlay: () => boolean): Promise<void> {
  if (typeof Audio === "undefined" || !shouldPlay()) return;
  const now = Date.now();
  if (now < (fallbackPlayingUntilMs.get(url) ?? 0)) return;
  fallbackPlayingUntilMs.set(url, now + FALLBACK_COALESCE_MS);
  try {
    const audio = new Audio(url);
    audio.preload = "auto";
    audio.currentTime = 0;
    await audio.play();
  } catch {
    fallbackPlayingUntilMs.delete(url);
  }
}

function isAudioContextRunning(context: AudioContext): boolean {
  return context.state === "running";
}

async function tryResumeAudioContext(context: AudioContext): Promise<boolean> {
  if (isAudioContextRunning(context)) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resumed = await Promise.race([
      context.resume().then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), AUDIO_RESUME_TIMEOUT_MS);
      }),
    ]);
    return resumed && isAudioContextRunning(context);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function playNotificationSound(
  kind: NotificationSoundKind,
  shouldPlay: () => boolean,
) {
  if (!shouldPlay()) return;
  const url = NOTIFICATION_SOUND_URLS[kind];
  if (typeof AudioContext !== "undefined" && (isElectron || audioContext !== undefined)) {
    try {
      const decoded = await loadNotificationBuffer(url);
      if (!shouldPlay()) return;
      const context = (audioContext ??= new AudioContext());
      if (await tryResumeAudioContext(context)) {
        if (!shouldPlay() || context.state !== "running") return;
        // Coalesce same-sound bursts after decode to avoid clipping; each sound kind keeps its own slot.
        if (context.currentTime < (playingUntil.get(url) ?? 0)) return;
        const source = context.createBufferSource();
        source.buffer = decoded;
        source.connect(context.destination);
        source.start();
        playingUntil.set(url, context.currentTime + decoded.duration);
        return;
      }
    } catch {
      // Fall through to HTMLAudioElement fallback below; failed buffer loads retry on next alert.
    }
  }
  await playFallbackAudioElement(url, shouldPlay);
}
