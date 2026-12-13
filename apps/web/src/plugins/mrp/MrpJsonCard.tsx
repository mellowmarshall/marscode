/** Collapsible structured key/value viewer for one MRP card JSON value, with a raw JSON toggle. */
import { useGT } from "gt-react";
import { BracesIcon, ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";

const MAX_DEPTH = 3;
const MAX_ROWS = 80;
const MAX_RAW_CHARS = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatScalar(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return String(value);
    return Number.isInteger(value) ? value.toLocaleString("en-US") : String(value);
  }
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function isScalarArray(value: ReadonlyArray<unknown>): boolean {
  return value.every((item) => item === null || typeof item !== "object");
}

function Rows({
  value,
  depth,
}: {
  readonly value: Record<string, unknown>;
  readonly depth: number;
}) {
  const gt = useGT();
  const entries = Object.entries(value);
  return (
    <dl
      className={cn(
        "grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5",
        depth > 0 && "border-l border-border/60 pl-2",
      )}
    >
      {entries.slice(0, MAX_ROWS).map(([key, item]) => {
        let rendered: ReactNode;
        if (isRecord(item)) {
          rendered =
            depth + 1 >= MAX_DEPTH ? (
              <span className="text-muted-foreground">{gt`${{ n: Object.keys(item).length }} keys`}</span>
            ) : (
              <Rows value={item} depth={depth + 1} />
            );
        } else if (Array.isArray(item)) {
          rendered =
            isScalarArray(item) && item.length <= 16 ? (
              <span className="break-words">[{item.map(formatScalar).join(", ")}]</span>
            ) : (
              <span className="text-muted-foreground">{gt`[${{ n: item.length }} items]`}</span>
            );
        } else {
          rendered = <span className="break-words text-foreground">{formatScalar(item)}</span>;
        }
        return (
          <div key={key} className="col-span-2 grid grid-cols-subgrid">
            <dt className="truncate text-muted-foreground">{key}</dt>
            <dd className="min-w-0">{rendered}</dd>
          </div>
        );
      })}
      {entries.length > MAX_ROWS ? (
        <div className="col-span-2 text-muted-foreground">
          {gt`+${{ n: entries.length - MAX_ROWS }} more keys (see Raw JSON)`}
        </div>
      ) : null}
    </dl>
  );
}

function rawJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2) ?? "null";
  return text.length > MAX_RAW_CHARS ? `${text.slice(0, MAX_RAW_CHARS)}\n…` : text;
}

export function MrpJsonCard({
  title,
  subtitle,
  value,
  testId,
  defaultOpen = false,
  children,
}: {
  readonly title: string;
  readonly subtitle?: string | null | undefined;
  readonly value: unknown;
  readonly testId: string;
  readonly defaultOpen?: boolean;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(defaultOpen);
  const [raw, setRaw] = useState(false);
  return (
    <section
      data-testid={testId}
      className="overflow-hidden rounded-xl border border-border bg-card text-xs shadow-xs inset-shadow-2xs inset-shadow-foreground/8"
    >
      <div className="flex min-w-0 items-center gap-1 px-2.5 py-1.5 transition-colors hover:bg-muted/25">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
          />
          <span className="truncate font-medium text-foreground">{title}</span>
          {subtitle ? (
            <span className="truncate font-mono text-3xs text-muted-foreground">{subtitle}</span>
          ) : null}
        </button>
        {open ? (
          <Button
            size="micro"
            variant={raw ? "outline" : "ghost"}
            aria-pressed={raw}
            data-testid={`${testId}-raw-toggle`}
            onClick={() => setRaw(!raw)}
          >
            <BracesIcon />
            {gt`Raw JSON`}
          </Button>
        ) : null}
      </div>
      {open ? (
        <div className="border-t border-border/70 px-2.5 py-2 font-mono text-2xs">
          {raw ? (
            <pre
              data-testid={`${testId}-raw`}
              className="max-h-96 overflow-auto rounded-md bg-muted/40 p-2 whitespace-pre-wrap break-words dark:bg-code"
            >
              {rawJson(value)}
            </pre>
          ) : (
            (children ??
            (isRecord(value) ? (
              <Rows value={value} depth={0} />
            ) : (
              <span className="break-words">{formatScalar(value)}</span>
            )))
          )}
        </div>
      ) : null}
    </section>
  );
}
