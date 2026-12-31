import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { getMessages } from "gt-react";
import type { CSSProperties } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { Sidebar, SidebarProvider } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { SidebarChromeFooter } from "./SidebarChrome";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    checkProviderUpdates: vi.fn(async () => undefined),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../ProviderUpdatesAction", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ProviderUpdatesAction")>()),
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
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePullRequestsSupported: () => true,
  useIssuesSupported: () => true,
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: (localUpdateVersion: string | null) => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: localUpdateVersion,
        providerCount: mocks.rows.reduce((count, row) => count + row.providers.length, 0),
        rows: mocks.rows,
        machines: [],
        restarts: [],
        uncheckedProvidersNote: null,
      };
    },
  };
});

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

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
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

describe("SidebarUpdatePill update everything", () => {
  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { isElectron: true, hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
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

    expect(mocks.checkProviderUpdates).not.toHaveBeenCalled();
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

    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));
    expect(failingCheck).toHaveBeenCalledTimes(2);
    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Checking for more…"));
  });
});

describe("SidebarUpdatePill install", () => {
  it("moves the release notes into the install dialog when a screen reader opens it", async () => {
    using _bridge = stubGlobal("desktopBridge", { getLocalEnvironmentBootstraps: () => [] });
    setup({
      ...nightlyUpdate([
        { version: "0.0.50-nightly.2", items: ["Faster sidebar scrolling."], totalItems: 1 },
      ]),
      status: "downloaded",
      downloadedVersion: "0.0.50-nightly.2",
    });
    await using screen = await render(
      <>
        <SidebarUpdatePill />
        <ConfirmDialogHost />
      </>,
    );
    // Already loaded in the running app, where the dialog takes focus right after the press.
    await getMessages();
    await userEvent.tab();
    await expect.element(page.getByText("Faster sidebar scrolling.")).toBeVisible();

    // Screen readers turn Enter into a whole pointer press. Base UI ignores focus moves until its
    // 0 ms pointerdown timer fires, and in the app the dialog takes focus before that.
    const setTimeout = window.setTimeout;
    using _timers = vi
      .spyOn(window, "setTimeout")
      .mockImplementation(((run: () => void, ms?: number) =>
        setTimeout(run, ms || 250)) as typeof window.setTimeout);
    const button = screen.getByRole("button", { name: /restart and install/ }).element();
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, detail: 1 }));
    button.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));

    await expect.element(page.getByRole("button", { name: "Confirm" })).toHaveFocus();
    const notes = page.getByText("Faster sidebar scrolling.");
    await expect
      .element(
        page
          .getByRole("region", { name: "Update release notes" })
          .getByText("Faster sidebar scrolling."),
      )
      .toBeVisible();
    await expect.element(notes).toHaveLength(1);
  });
});

describe("SidebarChromeFooter at the narrowest sidebar", () => {
  it.each([
    ["one update button", "up-to-date", 7],
    ["the manual update notice and Update everything", "manual", 8],
  ] as const)("keeps every button inside with %s", async (_, status, count) => {
    await page.viewport(1280, 800);
    setup({ ...nightlyUpdate([]), status }, { hasUpdates: true });
    await using screen = await render(
      <SidebarProvider style={{ "--sidebar-width": "13rem" } as CSSProperties}>
        <Sidebar>
          <SidebarChromeFooter isElectron />
        </Sidebar>
      </SidebarProvider>,
    );
    const last = screen.getByRole("button", { name: "Update everything" });
    await expect.element(last).toBeVisible();
    const footer = last.element().closest('[data-sidebar="footer"]')!;
    expect(footer.querySelectorAll("button")).toHaveLength(count);
    expect(last.element().getBoundingClientRect().right).toBeLessThanOrEqual(
      footer.getBoundingClientRect().right,
    );
  });
});
