/** React hooks that load one run's MRP cards and the workspace's discovered card JSON files. */
import { mSource as m, msg } from "gt-react";
import { useEffect, useState } from "react";

import type { DevtoolsFetchResult } from "../../devtools/devtoolsClient";
import type { MrpClient } from "./mrpClient";
import type { MrpRunCardsResponse, MrpWorkspaceCardsResponse } from "./mrpTypes";

export interface MrpFetchState<T> {
  readonly data: T | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly reload: () => void;
}

interface Keyed<T> {
  readonly owner: MrpClient;
  readonly key: string;
  readonly data: T | null;
  readonly error: string | null;
}

type Loader<T> = (
  client: MrpClient,
  key: string,
  signal: AbortSignal,
) => Promise<DevtoolsFetchResult<T>>;

export interface MrpKeyedFetchOptions {
  /** Re-fetch interval in ms while mounted; null/undefined disables polling. */
  readonly pollMs?: number | null | undefined;
}

function useKeyedFetch<T>(
  client: MrpClient,
  key: string | null,
  load: Loader<T>,
  options: MrpKeyedFetchOptions = {},
): MrpFetchState<T> {
  const [state, setState] = useState<Keyed<T> | null>(null);
  const [nonce, setNonce] = useState(0);
  const pollMs = options.pollMs ?? null;
  const requestKey = key === null ? null : `${key}#${nonce}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads MRP card JSON from the external `/api/devtools/mrp` endpoints (polling only when requested)
  useEffect(() => {
    if (requestKey === null) return;
    const baseKey = requestKey.slice(0, requestKey.lastIndexOf("#"));
    let activeController: AbortController | null = null;
    const runFetch = () => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      void load(client, baseKey, controller.signal).then((res) => {
        if (controller.signal.aborted) return;
        setState((prev) => {
          const prevData = prev && prev.owner === client && prev.key === baseKey ? prev.data : null;
          return {
            owner: client,
            key: baseKey,
            data: res.ok ? res.data : prevData,
            error: res.ok ? null : (res.error ?? m(msg("Unable to load cards"))),
          };
        });
      });
    };
    runFetch();
    const timer =
      pollMs !== null && pollMs > 0
        ? setInterval(() => {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
            runFetch();
          }, pollMs)
        : null;
    return () => {
      activeController?.abort();
      if (timer !== null) clearInterval(timer);
    };
  }, [client, load, pollMs, requestKey]);

  const current = state && state.owner === client && state.key === key ? state : null;
  return {
    data: current?.data ?? null,
    loading: key !== null && current === null,
    error: current?.error ?? null,
    reload: () => setNonce((n) => n + 1),
  };
}

const loadRunCards: Loader<MrpRunCardsResponse> = (client, runId, signal) =>
  client.fetchRunCards(runId, signal);
const loadWorkspaceCards: Loader<MrpWorkspaceCardsResponse> = (client, _key, signal) =>
  client.fetchWorkspaceCards(signal);

export function useMrpRunCards(
  client: MrpClient,
  runId: string | null,
  enabled: boolean,
  options?: MrpKeyedFetchOptions,
): MrpFetchState<MrpRunCardsResponse> {
  return useKeyedFetch(client, enabled ? runId : null, loadRunCards, options);
}

export function useMrpWorkspaceCards(
  client: MrpClient,
  enabled: boolean,
): MrpFetchState<MrpWorkspaceCardsResponse> {
  return useKeyedFetch(client, enabled ? "cards" : null, loadWorkspaceCards);
}
