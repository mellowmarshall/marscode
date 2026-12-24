import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openThreadHandoffDialog, threadHandoffDialog } from "~/state/threadHandoff";
import { guestShareDialog, openGuestShareDialog } from "./guestShareDialogState";
import { retainThreadOverlaysForThread } from "./threadOverlayRetention";

it("closes the guest share and handoff dialogs when the route leaves their thread", () => {
  appAtomRegistry.reset();
  const threadA = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  const threadB = { ...threadA, threadId: ThreadId.make("other-thread") };
  openGuestShareDialog(threadA);
  openThreadHandoffDialog(threadA);

  retainThreadOverlaysForThread(scopedThreadKey(threadA));
  expect(appAtomRegistry.get(guestShareDialog.atom)?.threadRef).toEqual(threadA);
  expect(appAtomRegistry.get(threadHandoffDialog.atom)?.threadRef).toEqual(threadA);

  retainThreadOverlaysForThread(scopedThreadKey(threadB));
  expect(appAtomRegistry.get(guestShareDialog.atom)).toBeNull();
  expect(appAtomRegistry.get(threadHandoffDialog.atom)).toBeNull();
  appAtomRegistry.reset();
});
