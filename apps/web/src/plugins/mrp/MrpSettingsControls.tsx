/** Presentational controls for MRP settings: run-root editor, poll-interval picker, detected-runs badge. */
import { useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import type { MrpClient } from "./mrpClient";
import { MRP_POLL_INTERVAL_OPTIONS } from "./mrpTypes";

function formatInterval(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${ms / 1000}s`;
}

export function MrpRunRootsEditor({
  roots,
  disabled = false,
  onChange,
}: {
  readonly roots: ReadonlyArray<string>;
  readonly disabled?: boolean;
  readonly onChange: (roots: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  if (disabled) {
    return (
      <p data-testid="mrp-run-roots-multi-env" className="pt-2 text-2xs text-muted-foreground">
        {gt`Run directories are specific to each machine. Select one environment to edit.`}
      </p>
    );
  }
  const addRoot = () => {
    const value = draft.trim();
    setDraft("");
    if (!value || roots.includes(value)) return;
    onChange([...roots, value]);
  };
  return (
    <div className="space-y-2 pt-2">
      {roots.length > 0 ? (
        <ul className="flex flex-col gap-1" aria-label={gt`Run roots`}>
          {roots.map((root) => (
            <li
              key={root}
              data-testid="mrp-run-root"
              className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background/60 px-2 py-1"
            >
              <span className="truncate font-mono text-2xs text-foreground">{root}</span>
              <Button
                size="icon-micro"
                variant="ghost-destructive"
                aria-label={gt`Remove ${{ root }}`}
                onClick={() => onChange(roots.filter((r) => r !== root))}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-2xs text-muted-foreground">{gt`No run roots configured.`}</p>
      )}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          addRoot();
        }}
      >
        <Input
          size="compact"
          value={draft}
          placeholder={gt`/path/to/runs`}
          aria-label={gt`New run root`}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <Button type="submit" size="compact" variant="outline" disabled={!draft.trim()}>
          <PlusIcon />
          {gt`Add`}
        </Button>
      </form>
    </div>
  );
}

export function MrpPollIntervalPicker({
  value,
  mixed = false,
  onChange,
}: {
  readonly value: number;
  readonly mixed?: boolean;
  readonly onChange: (ms: number) => void;
}) {
  const gt = useGT();
  return (
    <div role="group" aria-label={gt`Poll interval`} className="flex items-center gap-1">
      {MRP_POLL_INTERVAL_OPTIONS.map((ms) => {
        const active = !mixed && value === ms;
        return (
          <Button
            key={ms}
            size="compact"
            variant={active ? "outline" : "ghost"}
            aria-pressed={active}
            onClick={() => onChange(ms)}
          >
            {formatInterval(ms)}
          </Button>
        );
      })}
    </div>
  );
}

/** Live count of runs the server detects for the given client; refetches when `refreshKey` changes. */
export function MrpDetectedRuns({
  client,
  refreshKey,
}: {
  readonly client: MrpClient | null;
  readonly refreshKey: string;
}) {
  const gt = useGT();
  const [detected, setDetected] = useState<{
    readonly owner: MrpClient;
    readonly key: string;
    readonly runs: number | null;
    readonly live: number;
  } | null>(null);
  const info =
    detected && detected.owner === client && detected.key === refreshKey ? detected : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the server's discovered runs for the selected environment
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    void client.fetchRuns(controller.signal).then((res) => {
      if (controller.signal.aborted) return;
      const runs = res.ok && Array.isArray(res.data?.runs) ? res.data.runs : null;
      setDetected({
        owner: client,
        key: refreshKey,
        runs: runs ? runs.length : null,
        live: runs ? runs.filter((r) => r.status === "live").length : 0,
      });
    });
    return () => controller.abort();
  }, [client, refreshKey]);

  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs">
      <span className="font-medium text-foreground">{gt`Detected runs`}</span>
      <span data-testid="mrp-detected-runs">
        {!client ? (
          <Badge size="sm" variant="outline">
            {gt`Select an environment`}
          </Badge>
        ) : info === null ? (
          <Badge size="sm" variant="outline">
            {gt`Checking…`}
          </Badge>
        ) : info.runs === null ? (
          <Badge size="sm" variant="outline">
            {gt`Unavailable on this host`}
          </Badge>
        ) : (
          <Badge size="sm" variant={info.live > 0 ? "success" : "secondary"}>
            {gt`${{ runs: info.runs }} runs · ${{ live: info.live }} live`}
          </Badge>
        )}
      </span>
    </div>
  );
}
