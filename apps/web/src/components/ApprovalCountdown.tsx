import { msg, useMessages } from "gt-react";

import { useLiveClockMs } from "../devtools/liveClock";
import { m, type MessageResolver } from "../i18n/messages";
import { cn } from "../lib/utils";

interface FormattedApprovalCountdown {
  readonly label: string;
  readonly expired: boolean;
  readonly remainingMs: number;
}

export function formatApprovalCountdown(
  expiresAt: string | null | undefined,
  nowMs: number,
  resolve: MessageResolver = m,
): FormattedApprovalCountdown | null {
  if (!expiresAt) return null;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return null;
  const remainingMs = expMs - nowMs;
  if (remainingMs <= 0) {
    return { label: resolve(msg("Expired")), expired: true, remainingMs: 0 };
  }
  const totalSeconds = Math.ceil(remainingMs / 1_000);
  if (totalSeconds >= 3_600) {
    const hours = Math.floor(totalSeconds / 3_600);
    const minutes = Math.floor((totalSeconds % 3_600) / 60);
    return {
      label: resolve(msg("{hours}h {minutes}m"), { hours, minutes }),
      expired: false,
      remainingMs,
    };
  }
  if (totalSeconds >= 60) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return {
      label: resolve(msg("{minutes}m {seconds}s"), { minutes, seconds }),
      expired: false,
      remainingMs,
    };
  }
  return {
    label: resolve(msg("{count}s"), { count: totalSeconds }),
    expired: false,
    remainingMs,
  };
}

export function ApprovalCountdown({
  expiresAt,
  className,
}: {
  readonly expiresAt: string | null | undefined;
  readonly className?: string | undefined;
}) {
  const messages = useMessages();
  const hasExpiry = Boolean(expiresAt);
  const nowMs = useLiveClockMs(hasExpiry);
  const formatted = formatApprovalCountdown(expiresAt, nowMs, messages);
  if (!formatted) return null;
  return (
    <span
      data-testid="approval-countdown"
      data-expired={formatted.expired ? "true" : undefined}
      className={cn("font-mono tabular-nums whitespace-nowrap", className)}
    >
      {formatted.label}
    </span>
  );
}
