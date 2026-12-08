import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { ShieldQuestionIcon } from "lucide-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings } from "../hooks/useSettings";
import { m } from "~/i18n/messages";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  threadNotificationTag,
} from "../threadNotifications";
import { readGuardNotificationMode } from "./devtoolsPreferences";

const alertedKeys = new Set<string>();
const MAX_ALERTED_KEYS = 250;

function markAlerted(key: string): boolean {
  if (alertedKeys.has(key)) return false;
  alertedKeys.add(key);
  while (alertedKeys.size > MAX_ALERTED_KEYS) {
    const first = alertedKeys.values().next().value;
    if (first === undefined) break;
    alertedKeys.delete(first);
  }
  return true;
}

export function notifyThreadApproval(input: {
  readonly alertKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly title: string;
  readonly body: string;
  readonly isGuard: boolean;
  readonly isViewingThread: boolean;
  readonly onOpenThread: (envId: EnvironmentId, tid: ThreadId) => void;
}): void {
  if (!markAlerted(input.alertKey)) return;

  const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
  const guardPref = input.isGuard ? readGuardNotificationMode() : "follow";
  if (guardPref === "off") return;

  const shouldPlaySound =
    guardPref === "always" || (guardPref !== "silent" && hasNotificationSound(notificationMode));
  if (shouldPlaySound) {
    void playNotificationSound("approval", () => {
      const currentMode = getClientSettings().notificationMode;
      const currentGuard = input.isGuard ? readGuardNotificationMode() : "follow";
      return currentGuard === "always"
        ? true
        : currentGuard === "follow" && hasNotificationSound(currentMode);
    });
  }

  const visibleAndFocused =
    typeof document !== "undefined" &&
    document.visibilityState === "visible" &&
    document.hasFocus();

  if (visibleAndFocused) {
    if (inAppNotificationsEnabled && !input.isViewingThread) {
      const toastId = toastManager.add({
        type: "warning",
        title: input.title,
        description: input.threadTitle || input.body,
        data: {
          hideCopyButton: true,
          leadingIcon: (
            <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
          ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            input.onOpenThread(input.environmentId, input.threadId);
          },
        },
      });
    }
    return;
  }

  if (guardPref !== "silent") {
    void window.desktopBridge?.setWindowAttention?.(true).catch(() => undefined);
  }

  const shouldShowDesktop =
    guardPref === "always" || guardPref === "silent"
      ? true
      : hasDesktopNotifications(notificationMode);

  if (
    shouldShowDesktop &&
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    try {
      const notice = new Notification(input.title, {
        body: input.threadTitle ? `${input.threadTitle}: ${input.body}` : input.body,
        tag: threadNotificationTag(input.environmentId, input.threadId),
        silent: true,
      });
      notice.addEventListener("click", () => {
        notice.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        input.onOpenThread(input.environmentId, input.threadId);
      });
    } catch {
      // ignore browser notification failures
    }
  }
}

export function notifySystemApproval(input: {
  readonly alertKey: string;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly body: string;
}): void {
  if (!markAlerted(input.alertKey)) return;

  const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
  const guardPref = readGuardNotificationMode();
  if (guardPref === "off") return;

  const shouldPlaySound =
    guardPref === "always" || (guardPref !== "silent" && hasNotificationSound(notificationMode));
  if (shouldPlaySound) {
    void playNotificationSound("approval", () => {
      const currentMode = getClientSettings().notificationMode;
      const currentGuard = readGuardNotificationMode();
      return currentGuard === "always"
        ? true
        : currentGuard === "follow" && hasNotificationSound(currentMode);
    });
  }

  const visibleAndFocused =
    typeof document !== "undefined" &&
    document.visibilityState === "visible" &&
    document.hasFocus();

  if (visibleAndFocused) {
    if (inAppNotificationsEnabled) {
      toastManager.add({
        type: "warning",
        title: input.title,
        description: input.body,
        data: {
          hideCopyButton: true,
          leadingIcon: (
            <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
          ),
        },
      });
    }
    return;
  }

  if (guardPref !== "silent") {
    void window.desktopBridge?.setWindowAttention?.(true).catch(() => undefined);
  }

  const shouldShowDesktop =
    guardPref === "always" || guardPref === "silent"
      ? true
      : hasDesktopNotifications(notificationMode);

  if (
    shouldShowDesktop &&
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    try {
      const notice = new Notification(input.title, {
        body: input.body,
        tag: `t3-system-approval:${input.environmentId}`,
        silent: true,
      });
      notice.addEventListener("click", () => {
        notice.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
      });
    } catch {
      // ignore browser notification failures
    }
  }
}

export function resolveNavigationThreadId(
  threadList: ReadonlyArray<{
    readonly id: ThreadId;
    readonly lineage: {
      readonly parentThreadId: ThreadId | null;
      readonly relationshipToParent: string | null;
    };
  }>,
  thread: {
    readonly id: ThreadId;
    readonly lineage: {
      readonly parentThreadId: ThreadId | null;
      readonly relationshipToParent: string | null;
    };
  },
): ThreadId {
  let cur = thread;
  const seen = new Set<ThreadId>([cur.id]);
  while (cur.lineage.relationshipToParent === "subagent" && cur.lineage.parentThreadId !== null) {
    const parent = threadList.find((t) => t.id === cur.lineage.parentThreadId);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    cur = parent;
  }
  return cur.id;
}
