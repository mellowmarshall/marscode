/**
 * Slots for the Fleet console's side-by-side tables (host load, localhosts). Each panel fills its
 * column and scrolls its own rows, so the console itself never scrolls on a wide screen.
 */
import type { ComponentProps, ReactNode } from "react";

import { cn } from "~/lib/utils";

const SHEEN = "shadow-xs inset-shadow-2xs inset-shadow-foreground/8";

function Root({ className, ...props }: ComponentProps<"section">) {
  return (
    <section
      className={cn(
        "@container flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card",
        SHEEN,
        className,
      )}
      {...props}
    />
  );
}

function Header({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-border/75 px-3 py-1.5",
        className,
      )}
      {...props}
    />
  );
}

function Title({ className, ...props }: ComponentProps<"h2">) {
  return (
    <h2
      className={cn(
        "flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

/** A table row's column template; header and rows pass the same `className` grid. */
function Columns({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      role="row"
      className={cn(
        "grid shrink-0 items-center gap-x-3 border-b border-border/75 bg-muted/60 px-3 py-1.5 text-3xs font-medium tracking-wider text-muted-foreground uppercase dark:bg-code [&>*:not(:first-child)]:text-right",
        className,
      )}
      {...props}
    />
  );
}

function Body({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn("min-h-0 flex-1 divide-y divide-border/75 overflow-y-auto", className)}
      {...props}
    />
  );
}

function Group({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 bg-muted/40 px-3 py-1 text-3xs font-semibold tracking-wider text-muted-foreground uppercase dark:bg-code/70",
        className,
      )}
      {...props}
    />
  );
}

function Empty({
  className,
  icon,
  children,
  ...props
}: ComponentProps<"div"> & { readonly icon?: ReactNode }) {
  return (
    <div
      className={cn(
        "flex min-h-28 flex-1 flex-col items-center justify-center gap-2.5 px-4 py-7 text-center text-xs text-muted-foreground",
        className,
      )}
      {...props}
    >
      {icon ? (
        <span
          aria-hidden
          className={cn(
            "flex size-9 items-center justify-center rounded-full border border-border/60 bg-muted/30 text-muted-foreground/70 [&_svg]:size-4",
            SHEEN,
          )}
        >
          {icon}
        </span>
      ) : null}
      <span className="max-w-xs text-pretty">{children}</span>
    </div>
  );
}

type LoadTone = "warn" | "bad" | undefined;

function loadTone(share: number | null): LoadTone {
  if (share === null) return undefined;
  if (share >= 0.8) return "bad";
  if (share >= 0.5) return "warn";
  return undefined;
}

/** A load value led by a short bar showing its share of the host (0..1). */
function Meter({ text, share }: { readonly text: string; readonly share: number | null }) {
  const tone = loadTone(share);
  return (
    <div className="flex min-w-0 items-center justify-end gap-2">
      {share !== null ? (
        <span className="hidden h-1.5 w-9 shrink-0 overflow-hidden rounded-full bg-muted/80 dark:bg-code @lg:block">
          <span
            className={cn(
              "block h-full rounded-full bg-linear-to-r transition-[width] duration-500 ease-out motion-reduce:transition-none",
              tone === "bad"
                ? "from-destructive/55 to-destructive"
                : tone === "warn"
                  ? "from-warning/55 to-warning"
                  : "from-info/45 to-info",
            )}
            style={{ width: `${Math.min(100, Math.round(share * 100))}%` }}
          />
        </span>
      ) : null}
      <span
        className={cn(
          "font-mono text-sm tabular-nums",
          tone === "bad"
            ? "font-semibold text-destructive-foreground"
            : tone === "warn"
              ? "font-semibold text-warning-foreground"
              : "text-foreground",
        )}
      >
        {text}
      </span>
    </div>
  );
}

export const FleetPanel = { Root, Header, Title, Columns, Body, Group, Empty, Meter };
