export interface SharedSheetOwner {
  readonly owner: string;
  readonly token: number;
}

export interface SharedSheetChange {
  readonly changed: boolean;
  readonly top: SharedSheetOwner | null;
}

export interface SharedSheetRelease extends SharedSheetChange {
  readonly notify: boolean;
}

export interface SharedSheetCoordinator {
  readonly getCurrent: () => SharedSheetOwner | null;
  readonly claim: (owner: string) => SharedSheetOwner;
  readonly release: (owner: string, token?: number) => SharedSheetRelease;
  readonly dismiss: (owner: string, token?: number) => SharedSheetChange;
  readonly has: (owner: string, token?: number) => boolean;
  readonly owns: (owner: string, token?: number) => boolean;
}

const MAX_AWAITING_DISMISS = 16;

export function makeSharedSheetCoordinator(options?: {
  readonly stacked?: boolean;
}): SharedSheetCoordinator {
  const stacked = options?.stacked ?? false;
  let nextToken = 0;
  let stack: Array<SharedSheetOwner> = [];
  const awaitingDismiss = new Map<number, string>();

  const getCurrent = (): SharedSheetOwner | null => stack.at(-1) ?? null;
  const recordAwaitingDismiss = (entry: SharedSheetOwner): void => {
    awaitingDismiss.set(entry.token, entry.owner);
    if (awaitingDismiss.size > MAX_AWAITING_DISMISS) {
      const oldest = awaitingDismiss.keys().next().value;
      if (oldest !== undefined) awaitingDismiss.delete(oldest);
    }
  };

  return {
    getCurrent,
    claim(owner: string): SharedSheetOwner {
      const entry = { owner, token: ++nextToken };
      if (stacked) {
        stack = [...stack, entry];
      } else {
        for (const displaced of stack) {
          if (displaced.owner !== owner) {
            recordAwaitingDismiss(displaced);
          }
        }
        stack = [entry];
      }
      for (const [token, pendingOwner] of awaitingDismiss) {
        if (pendingOwner === owner) awaitingDismiss.delete(token);
      }
      return entry;
    },
    release(owner: string, token?: number): SharedSheetRelease {
      if (token !== undefined && awaitingDismiss.get(token) === owner) {
        awaitingDismiss.delete(token);
        return { changed: false, notify: true, top: getCurrent() };
      }
      let index = -1;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        const entry = stack[i]!;
        if (entry.owner !== owner) continue;
        if (token !== undefined && entry.token !== token) continue;
        index = i;
        break;
      }
      if (index < 0) return { changed: false, notify: false, top: getCurrent() };
      stack = stacked ? stack.slice(0, index) : [];
      return { changed: true, notify: true, top: getCurrent() };
    },
    dismiss(owner: string, token?: number): SharedSheetChange {
      const top = getCurrent();
      if (top === null || top.owner !== owner) return { changed: false, top };
      if (token !== undefined && top.token !== token) return { changed: false, top };
      stack = stack.slice(0, -1);
      recordAwaitingDismiss(top);
      return { changed: true, top: getCurrent() };
    },
    has(owner: string, token?: number): boolean {
      return stack.some(
        (entry) => entry.owner === owner && (token === undefined || entry.token === token),
      );
    },
    owns(owner: string, token?: number): boolean {
      const top = getCurrent();
      if (top === null || top.owner !== owner) return false;
      return token === undefined || top.token === token;
    },
  };
}

export function runSharedSheetDismiss(
  coordinator: SharedSheetCoordinator,
  owner: string,
  token: number,
  onOwnerChanged: (top: SharedSheetOwner | null) => void,
  onDismiss: () => void,
): boolean {
  const result = coordinator.release(owner, token);
  if (result.changed) onOwnerChanged(result.top);
  if (!result.notify) return false;
  onDismiss();
  return true;
}
