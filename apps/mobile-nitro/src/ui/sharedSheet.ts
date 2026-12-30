import type { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";
import type { ViewController } from "nitro-ui-renderer";

import { appAtomRegistry } from "../state/registry.ts";
import {
  makeSharedSheetCoordinator,
  runSharedSheetDismiss,
  type SharedSheetOwner,
} from "./sharedSheetState.ts";

export const activeSheetOwnerAtom = Atom.make<SharedSheetOwner | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:active-sheet-owner"),
);

const coordinator = makeSharedSheetCoordinator({ stacked: Platform.OS === "ios" });

export function presentSharedSheet(
  owner: string,
  kit: Pick<T3UIKit, "presentSheet">,
  content: ViewController,
  title: string,
  searchPlaceholder: string,
  fitsContent: boolean,
  onSearchTextChanged: (text: string) => void,
  onDismiss: () => void,
  onConfirm?: () => void,
): number {
  const claimed = coordinator.claim(owner);
  appAtomRegistry.set(activeSheetOwnerAtom, claimed);
  kit.presentSheet(
    content,
    title,
    searchPlaceholder,
    fitsContent,
    onSearchTextChanged,
    () => {
      runSharedSheetDismiss(
        coordinator,
        owner,
        claimed.token,
        (top) => appAtomRegistry.set(activeSheetOwnerAtom, top),
        onDismiss,
      );
    },
    onConfirm,
  );
  return claimed.token;
}

export function isSharedSheetPresented(owner: string, token?: number): boolean {
  return coordinator.has(owner, token);
}

export function dismissSharedSheet(
  owner: string,
  kit: Pick<T3UIKit, "dismissSheet">,
  token?: number,
): boolean {
  const result = coordinator.dismiss(owner, token);
  if (!result.changed) return false;
  appAtomRegistry.set(activeSheetOwnerAtom, result.top);
  kit.dismissSheet();
  return true;
}
