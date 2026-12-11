import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    checkProviderUpdates: vi.fn(async () => undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../ProviderUpdatesAction", () => ({
  useCheckProviderUpdates: () => mocks.checkProviderUpdates,
}));
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
// The pill only renders in the desktop app.
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));
vi.mock("./useUpdateEverything", () => ({
  useUpdateEverything: (localUpdateVersion: string | null) => ({
    hasUpdates: mocks.hasUpdates,
    summary: "Update everything",
    version: localUpdateVersion,
    providerCount: mocks.rows.reduce((count, row) => count + row.providers.length, 0),
    rows: mocks.rows,
    restarts: [],
  }),
}));

function stubDesktopBridge(bridge: DesktopBridge | undefined): Disposable {
  const previous = window.desktopBridge;
  if (bridge === undefined) delete window.desktopBridge;
  else window.desktopBridge = bridge;
  return {
    [Symbol.dispose]: () => {
      if (previous === undefined) delete window.desktopBridge;
      else window.desktopBridge = previous;
      mocks.checkProviderUpdates.mockReset();
      mocks.checkProviderUpdates.mockResolvedValue(undefined);
    },
  };
}

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50-nightly.2", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(
  update: DesktopUpdateState | null,
  {
    hasUpdates = false,
    rows = [],
  }: { hasUpdates?: boolean; rows?: ReadonlyArray<UpdateEverythingRow> } = {},
) {
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
  mocks.checkProviderUpdates.mockReset();
  mocks.checkProviderUpdates.mockResolvedValue(undefined);
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill release notes", () => {
  it("closes when the release notes stop applying", async () => {
    setup(nightlyUpdate(RELEASE_NOTES));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());

    await publish(nightlyUpdate([]));
    await vi.waitFor(() => expect(releaseNotes()).toBeNull());
  });

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(nightlyUpdate([]));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      nightlyUpdate([
        {
          version: "0.0.50-nightly.2",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
  });
});

describe("SidebarUpdatePill update everything", () => {
  it("does not refocus the update button after a pointer cancel", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect.element(cancel).toBeVisible();

    await userEvent.click(cancel);
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(document.activeElement).not.toBe(button.element());
  });

  it("returns focus to the update button after Escape", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(document.activeElement).toBe(button.element()));
  });

  it("exposes the machines as a table with each value in its column", async () => {
    const label = "DESKTOP-WORKSTATION-UPSTAIRS";
    setup(null, {
      hasUpdates: true,
      rows: [{ environmentId: null, label, app: "this-app", skipped: null, providers: ["Claude"] }],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const table = page.getByRole("table");
    await expect.element(table.getByRole("columnheader", { name: "Machine" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "T3 Code" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "Providers" })).toBeVisible();
    const row = table.getByRole("row", { name: new RegExp(label) });
    await expect.element(row.getByRole("cell", { name: label, exact: true })).toBeVisible();
    await expect.element(row.getByRole("cell", { name: "Claude", exact: true })).toBeVisible();
  });

  it("checks for desktop app updates on dialog open without disabling the pill while checking", async () => {
    let resolveAppCheck!: (value: {
      readonly checked: boolean;
      readonly state: DesktopUpdateState;
    }) => void;
    const appCheckPromise = new Promise<{
      readonly checked: boolean;
      readonly state: DesktopUpdateState;
    }>((resolve) => {
      resolveAppCheck = resolve;
    });
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checking: DesktopUpdateState = {
      ...upToDate,
      status: "checking",
    };
    const checkForUpdate = vi.fn(() => {
      void publish(checking);
      return appCheckPromise;
    });
    using _bridge = stubDesktopBridge({ checkForUpdate } as unknown as DesktopBridge);

    setup(upToDate, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Workstation",
          app: null,
          skipped: null,
          providers: ["Codex"],
        },
      ],
    });

    await using screen = await render(<SidebarUpdatePill />);
    const pillButton = screen.getByRole("button", { name: "Update everything" });
    const pillElement = pillButton.element();
    await userEvent.click(pillButton);

    expect(mocks.checkProviderUpdates).toHaveBeenCalledTimes(1);
    expect(mocks.checkProviderUpdates).toHaveBeenCalledWith({ quiet: true });
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    await expect.element(page.getByText(/Checking for more…/)).toBeVisible();
    await vi.waitFor(() => expect(mocks.update?.status).toBe("checking"));
    expect(pillElement.getAttribute("aria-disabled")).toBeNull();
    expect(pillElement.querySelector(".lucide-circle-arrow-up")).not.toBeNull();

    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(pillButton.element().getAttribute("aria-disabled")).toBeNull();

    await userEvent.click(pillButton);
    await expect.element(page.getByText(/Checking for more…/)).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledTimes(1);

    const available = nightlyUpdate([]);
    await publish(available);
    await act(async () => {
      resolveAppCheck({ checked: true, state: available });
      await appCheckPromise;
    });

    await expect.element(page.getByText("0.0.50-nightly.2")).toBeVisible();
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Checking for more…"));
  });

  it("re-checks desktop updates on dialog open when an older update is already available or downloaded", async () => {
    let resolveAvailableCheck!: (value: {
      readonly checked: boolean;
      readonly state: DesktopUpdateState;
    }) => void;
    const availableCheckPromise = new Promise<{
      readonly checked: boolean;
      readonly state: DesktopUpdateState;
    }>((resolve) => {
      resolveAvailableCheck = resolve;
    });
    const staleAvailable = nightlyUpdate([]);
    const newerAvailable: DesktopUpdateState = {
      ...staleAvailable,
      availableVersion: "0.0.50-nightly.3",
    };
    const checkForUpdate = vi.fn().mockImplementationOnce(() => availableCheckPromise);
    using _bridge = stubDesktopBridge({ checkForUpdate } as unknown as DesktopBridge);

    setup(staleAvailable, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Workstation",
          app: "this-app",
          skipped: null,
          providers: ["Codex"],
        },
      ],
    });

    await using screen = await render(<SidebarUpdatePill />);
    const pillButton = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(pillButton);

    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    await expect.element(page.getByText("0.0.50-nightly.2")).toBeVisible();
    await expect.element(page.getByText(/Checking for more…/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeEnabled();

    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());

    await userEvent.click(pillButton);
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();

    await publish(newerAvailable);
    await act(async () => {
      resolveAvailableCheck({ checked: true, state: newerAvailable });
      await availableCheckPromise;
    });

    await expect.element(page.getByText("0.0.50-nightly.3")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeEnabled();
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Checking for more…"));

    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());

    const downloadedStale: DesktopUpdateState = {
      ...staleAvailable,
      status: "downloaded",
      downloadedVersion: "0.0.50-nightly.2",
    };
    await publish(downloadedStale);
    checkForUpdate.mockImplementationOnce(async () => {
      await publish(newerAvailable);
      return { checked: true, state: newerAvailable };
    });

    await userEvent.click(pillButton);
    expect(checkForUpdate).toHaveBeenCalledTimes(2);
    await expect.element(page.getByText("0.0.50-nightly.3")).toBeVisible();
  });

  it("skips desktop checks when disabled, re-checks on retryable errors, and swallows check errors quietly", async () => {
    const desktopCheck = vi.fn(async () => ({ checked: true, state: nightlyUpdate([]) }));
    using _bridge = stubDesktopBridge({
      checkForUpdate: desktopCheck,
    } as unknown as DesktopBridge);
    using toastAddSpy = vi.spyOn(toastManager, "add");

    setup(
      { ...nightlyUpdate([]), enabled: false, status: "disabled", availableVersion: null },
      {
        hasUpdates: true,
        rows: [
          {
            environmentId: null,
            label: "Workstation",
            app: null,
            skipped: null,
            providers: ["Codex"],
          },
        ],
      },
    );

    await using screen = await render(<SidebarUpdatePill />);
    const openAndClose = async () => {
      await userEvent.click(screen.getByRole("button", { name: "Update everything" }));
      await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Cancel" }));
      await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    };

    await openAndClose();
    expect(desktopCheck).not.toHaveBeenCalled();

    await publish({
      ...nightlyUpdate([]),
      status: "error",
      errorContext: "download",
      availableVersion: "0.0.50-nightly.2",
      canRetry: true,
    });
    await openAndClose();
    expect(desktopCheck).toHaveBeenCalledTimes(1);

    const failingCheck = vi.fn(async () => {
      throw new Error("feed unreachable");
    });
    window.desktopBridge = { checkForUpdate: failingCheck } as unknown as DesktopBridge;
    await publish({ ...nightlyUpdate([]), status: "up-to-date", availableVersion: null });

    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));
    expect(failingCheck).toHaveBeenCalledTimes(1);
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Checking for more…"));
    expect(toastAddSpy).not.toHaveBeenCalled();
  });
});
