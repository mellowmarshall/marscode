import type { DesktopStartupStatus } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import indexHtml from "../../index.html?raw";
import { fakeTimers } from "../../test/render";
import { formatStartupStatusMessage, mountBootStartupStatus } from "./bootStatus";

function mountBootDom() {
  const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
  const styles = Array.from(parsed.querySelectorAll("style")).map((style) => {
    const clone = document.createElement("style");
    clone.textContent = style.textContent;
    document.head.append(clone);
    return clone;
  });
  const bootShellSource = parsed.getElementById("boot-shell");
  if (!bootShellSource) {
    throw new Error("apps/web/index.html is missing #boot-shell");
  }
  const bootShell = document.importNode(bootShellSource, true);
  document.body.append(bootShell);
  const statusEl = bootShell.querySelector("#boot-shell-status") as HTMLElement;
  const textEl = bootShell.querySelector("#boot-shell-status-text") as HTMLElement;
  return {
    bootShell,
    statusEl,
    textEl,
    [Symbol.dispose]: () => {
      bootShell.remove();
      for (const style of styles) style.remove();
    },
  };
}

describe("bootStatus", () => {
  it("formats startup phases consistently", () => {
    expect(
      formatStartupStatusMessage({
        phase: "migrating",
        migrationCurrent: 2,
        migrationTotal: 5,
        migrationName: "116_StartupRecoveryIndexes",
      }),
    ).toBe("Upgrading database (2 of 5)…");
    expect(
      formatStartupStatusMessage({
        phase: "migrating",
        migrationCurrent: null,
        migrationTotal: null,
        migrationName: null,
      }),
    ).toBe("Upgrading database…");
    expect(
      formatStartupStatusMessage({
        phase: "recovering",
        migrationCurrent: null,
        migrationTotal: null,
        migrationName: null,
      }),
    ).toBe("Finishing startup…");
    expect(
      formatStartupStatusMessage({
        phase: "starting",
        migrationCurrent: null,
        migrationTotal: null,
        migrationName: null,
      }),
    ).toBe("Starting server…");
    expect(
      formatStartupStatusMessage({
        phase: "ready",
        migrationCurrent: null,
        migrationTotal: null,
        migrationName: null,
      }),
    ).toBeNull();
  });

  it("shows migration progress immediately and transitions to recovering then hides on ready", async () => {
    using _timers = fakeTimers();
    using dom = mountBootDom();
    let listener: ((status: DesktopStartupStatus) => void) | undefined;
    const unsubscribe = vi.fn();

    const cleanup = mountBootStartupStatus({
      delayMs: 2_000,
      bridge: {
        getLocalEnvironmentEnabled: () => true,
        getStartupStatus: async () => ({
          phase: "starting",
          migrationCurrent: null,
          migrationTotal: null,
          migrationName: null,
        }),
        onStartupStatus: (next) => {
          listener = next;
          return unsubscribe;
        },
      },
    });
    using _cleanup = { [Symbol.dispose]: cleanup };

    expect(dom.statusEl.hidden).toBe(true);
    expect(getComputedStyle(dom.statusEl).display).toBe("none");

    listener?.({
      phase: "migrating",
      migrationCurrent: 1,
      migrationTotal: 2,
      migrationName: "115_StripInheritedSubagentIssues",
    });
    expect(dom.statusEl.hidden).toBe(false);
    expect(getComputedStyle(dom.statusEl).display).toBe("flex");
    expect(dom.textEl.textContent).toBe("Upgrading database (1 of 2)…");

    // Stale initial getStartupStatus() must not overwrite pushed migration state.
    await Promise.resolve();
    expect(dom.statusEl.hidden).toBe(false);
    expect(dom.textEl.textContent).toBe("Upgrading database (1 of 2)…");

    listener?.({
      phase: "recovering",
      migrationCurrent: null,
      migrationTotal: null,
      migrationName: null,
    });
    expect(dom.statusEl.hidden).toBe(false);
    expect(getComputedStyle(dom.statusEl).display).toBe("flex");
    expect(dom.textEl.textContent).toBe("Finishing startup…");

    listener?.({
      phase: "ready",
      migrationCurrent: null,
      migrationTotal: null,
      migrationName: null,
    });
    expect(dom.statusEl.hidden).toBe(true);
    expect(getComputedStyle(dom.statusEl).display).toBe("none");
    expect(dom.textEl.textContent).toBe("");
    cleanup();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("stays hidden on fast startups and shows Starting server after the delay threshold", () => {
    using _timers = fakeTimers();
    using dom = mountBootDom();

    const cleanup = mountBootStartupStatus({
      delayMs: 2_000,
      bridge: {
        getLocalEnvironmentEnabled: () => true,
        getStartupStatus: () => new Promise<DesktopStartupStatus>(() => undefined),
        onStartupStatus: () => () => undefined,
      },
    });
    using _cleanup = { [Symbol.dispose]: cleanup };

    vi.advanceTimersByTime(1_999);
    expect(dom.statusEl.hidden).toBe(true);

    vi.advanceTimersByTime(1);
    expect(dom.statusEl.hidden).toBe(false);
    expect(dom.textEl.textContent).toBe("Starting server…");
  });

  it("stays hidden when the local environment is disabled", () => {
    using _timers = fakeTimers();
    using dom = mountBootDom();

    const cleanup = mountBootStartupStatus({
      delayMs: 1_000,
      bridge: {
        getLocalEnvironmentEnabled: () => false,
      },
    });
    using _cleanup = { [Symbol.dispose]: cleanup };

    vi.advanceTimersByTime(5_000);
    expect(dom.statusEl.hidden).toBe(true);
  });

  it("suppresses boot-shell-status while boot-shell-progress is visible and hands off cleanly to recovering", async () => {
    using _timers = fakeTimers();
    using dom = mountBootDom();
    const progressEl = dom.bootShell.querySelector("#boot-shell-progress") as HTMLElement;
    let listener: ((status: DesktopStartupStatus) => void) | undefined;

    const cleanup = mountBootStartupStatus({
      delayMs: 2_000,
      bridge: {
        getLocalEnvironmentEnabled: () => true,
        getDatabaseMigrationProgress: async () => ({ current: 1, total: 3, long: false }),
        getStartupStatus: async () => ({
          phase: "migrating",
          migrationCurrent: 1,
          migrationTotal: 3,
          migrationName: "116_Test",
        }),
        onStartupStatus: (next) => {
          listener = next;
          return () => undefined;
        },
      },
    });
    using _cleanup = { [Symbol.dispose]: cleanup };

    // Upstream progress bar shows during migration: boot-shell-status must stay hidden (no duplicate text).
    progressEl.hidden = false;
    listener?.({
      phase: "migrating",
      migrationCurrent: 2,
      migrationTotal: 3,
      migrationName: "116_Test",
    });
    vi.advanceTimersByTime(3_000);
    expect(dom.statusEl.hidden).toBe(true);
    expect(dom.textEl.textContent).toBe("");

    // Recovering status arriving while progress bar is still visible waits until progress hides.
    listener?.({
      phase: "recovering",
      migrationCurrent: null,
      migrationTotal: null,
      migrationName: null,
    });
    expect(dom.statusEl.hidden).toBe(true);

    // Once upstream hides #boot-shell-progress, #boot-shell-status immediately displays Finishing startup….
    progressEl.hidden = true;
    await Promise.resolve();
    expect(dom.statusEl.hidden).toBe(false);
    expect(dom.textEl.textContent).toBe("Finishing startup…");
  });
});
