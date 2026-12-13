/** React hooks that load one run's MRP cards and the workspace's discovered card JSON files. */
import { msg } from "gt-react";
import { useEffect, useState } from "react";

import { m } from "~/i18n/messages";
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

function useKeyedFetch<T>(
  client: MrpClient,
  key: string | null,
  load: Loader<T>,
): MrpFetchState<T> {
  const [state, setState] = useState<Keyed<T> | null>(null);
  const [nonce, setNonce] = useState(0);
  const requestKey = key === null ? null : `${key}#${nonce}`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads MRP card JSON from the external `/api/devtools/mrp` endpoints
  useEffect(() => {
    if (requestKey === null) return;
    const controller = new AbortController();
    void load(client, requestKey.slice(0, requestKey.lastIndexOf("#")), controller.signal).then(
      (res) => {
        if (controller.signal.aborted) return;
        setState({
          owner: client,
          key: requestKey,
          data: res.ok ? res.data : null,
          error: res.ok ? null : (res.error ?? m(msg("Unable to load cards"))),
        });
      },
    );
    return () => controller.abort();
  }, [client, requestKey, load]);

  const current = state && state.owner === client && state.key === requestKey ? state : null;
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
): MrpFetchState<MrpRunCardsResponse> {
  return useKeyedFetch(client, enabled ? runId : null, loadRunCards);
}

export function useMrpWorkspaceCards(
  client: MrpClient,
  enabled: boolean,
): MrpFetchState<MrpWorkspaceCardsResponse> {
  return useKeyedFetch(client, enabled ? "cards" : null, loadWorkspaceCards);
}
