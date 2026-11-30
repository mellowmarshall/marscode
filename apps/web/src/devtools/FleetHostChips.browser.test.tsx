import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import "./fleetDeck.css";
import { render } from "../../test/render";
import { DeckHeaderStrip } from "./DeckHeaderStrip";
import { mergeFleetHosts } from "./devdeckTypes";

// The owner's default desktop window (`DEFAULT_MAIN_WINDOW_SIZE`); the Fleet console sits beside
// the 16rem thread sidebar.
const WINDOW = { width: 1100, height: 780 };
const CONSOLE_WIDTH = WINDOW.width - 256;

// Long names, multi-day uptimes and two-digit loads: the widest chip text a fleet shows.
const REMOTES = [
  { name: "build-host-linux-01", uptime_s: 1_234_567, load1: 12.34 },
  { name: "build-host-linux-02", uptime_s: 456_789, load1: 4.56 },
  { name: "gpu-workstation-03", uptime_s: 98_765, load1: 10.5 },
  { name: "laptop-dev-04", uptime_s: 801_234, load1: 0.07 },
];

const hosts = mergeFleetHosts({
  localHost: { name: "queue-host-local", uptime_s: 3_134_249, load1: 1.15, cpus: 10 },
  localServers: [],
  localSessions: [],
  localAlerts: [],
  localWorktrees: null,
  nodes: Object.fromEntries(
    REMOTES.map((h) => [h.name, { status: "online", host: { ...h, cpus: 8 } }]),
  ),
  hostsReport: {
    report: {
      hosts: [
        { name: "queue-host-local", ssh: null, ci_off: false },
        ...REMOTES.map((h) => ({ name: h.name, ssh: h.name, ci_off: false })),
      ],
    },
  },
  shipPanel: null,
});

describe("Fleet host chips at the default window size", () => {
  it("shows every host's name, uptime and load in full beside its CI switch", async () => {
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(WINDOW.width, WINDOW.height);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    await using _screen = await render(
      <div data-fd="root" style={{ width: CONSOLE_WIDTH }}>
        <DeckHeaderStrip
          hosts={hosts}
          selectedHost={hosts[0] ?? null}
          busyKeys={new Set()}
          onSelectHost={() => {}}
          onToggleCi={() => {}}
          onCheckHosts={() => {}}
          onRunStorageReport={() => {}}
          onStartCleanupReview={() => {}}
        />
      </div>,
    );

    await expect.element(page.getByText("12.34", { exact: true })).toBeVisible();
    const chips = Array.from(document.querySelectorAll<HTMLElement>('[data-fd="host-badge"]'));
    expect(chips).toHaveLength(5);
    expect(document.querySelectorAll('[role="switch"]')).toHaveLength(5);

    for (const chip of chips) {
      const chipBox = chip.getBoundingClientRect();
      const name = chip.querySelector<HTMLElement>('[data-fd="host-name"]')!;
      const meta = chip.querySelector<HTMLElement>('[data-fd="host-meta"]')!;
      for (const el of [name, meta]) {
        // Nothing is clipped or ellipsized: the text fits its box, and the box fits the chip.
        expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth + 1);
        expect(getComputedStyle(el).textOverflow).not.toBe("ellipsis");
        const box = el.getBoundingClientRect();
        expect(box.right).toBeLessThanOrEqual(chipBox.right + 0.5);
      }
      for (const part of Array.from(meta.children)) {
        const partBox = part.getBoundingClientRect();
        expect(partBox.right).toBeLessThanOrEqual(chipBox.right + 0.5);
      }
      expect(meta.textContent).toMatch(/^up \d+[dhm][^·]*·load \d+\.\d{2}$/);
    }

    const metaText = chips.map((chip) => chip.querySelector('[data-fd="host-meta"]')!.textContent);
    expect(metaText).toContain("up 14d 6h·load 12.34");
    expect(chips.map((chip) => chip.querySelector('[data-fd="host-name"]')!.textContent)).toEqual(
      expect.arrayContaining(["build-host-linux-01", "gpu-workstation-03"]),
    );
  });

  it("adaptively fills wide 4K viewports with host cards and telemetry gauges", async () => {
    const previous = { width: window.innerWidth, height: window.innerHeight };
    const wideWidth = 2400;
    await page.viewport(wideWidth, 1000);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
    };
    const wideHosts = mergeFleetHosts({
      localHost: {
        name: "workstation-01",
        uptime_s: 360_000,
        load1: 2.1,
        cpus: 16,
        cpu_pct: 42,
        mem: { used: 32 * 1024 ** 3, total: 64 * 1024 ** 3 },
        disks: [
          { mount: "/", used: 100 * 1024 ** 3, total: 500 * 1024 ** 3 },
          { mount: "/data", used: 400 * 1024 ** 3, total: 1000 * 1024 ** 3 },
        ],
      },
      localServers: [],
      localSessions: [],
      localAlerts: [],
      localWorktrees: null,
      nodes: {
        "builder-02": {
          status: "online",
          host: {
            name: "builder-02",
            uptime_s: 120_000,
            load1: 1.2,
            cpus: 8,
            cpu_pct: 18,
            mem: { used: 8 * 1024 ** 3, total: 32 * 1024 ** 3 },
          },
        },
        "builder-03": {
          status: "online",
          host: {
            name: "builder-03",
            uptime_s: 90_000,
            load1: 0.5,
            cpus: 8,
            cpu_pct: 5,
            mem: { used: 4 * 1024 ** 3, total: 32 * 1024 ** 3 },
          },
        },
      },
      hostsReport: {
        report: {
          hosts: [
            { name: "workstation-01", ssh: null, ci_off: false },
            { name: "builder-02", ssh: "builder-02", ci_off: false },
            { name: "builder-03", ssh: "builder-03", ci_off: false },
          ],
        },
      },
      shipPanel: null,
    });
    await using _screen = await render(
      <div data-fd="root" style={{ width: wideWidth }}>
        <DeckHeaderStrip
          hosts={wideHosts}
          selectedHost={wideHosts[0] ?? null}
          busyKeys={new Set()}
          onSelectHost={() => {}}
          onToggleCi={() => {}}
          onCheckHosts={() => {}}
          onRunStorageReport={() => {}}
          onStartCleanupReview={() => {}}
        />
      </div>,
    );

    await expect.element(page.getByText("workstation-01", { exact: true })).toBeVisible();
    const hostGrid = document.querySelector<HTMLElement>('[data-fd="host-grid"]')!;
    const chips = Array.from(hostGrid.querySelectorAll<HTMLElement>('[data-fd="host-badge"]'));
    expect(chips).toHaveLength(3);
    const gridBox = hostGrid.getBoundingClientRect();
    const rightmostChip = Math.max(...chips.map((c) => c.getBoundingClientRect().right));
    // auto-fit expands the 3 hosts across the full wide header instead of leaving empty tracks.
    expect(rightmostChip).toBeGreaterThan(gridBox.right - 20);
    // Wide host cards also reveal inline CPU/Mem stats cleanly.
    const firstStats = chips[0]?.querySelector<HTMLElement>('[data-fd="host-stats"]');
    expect(firstStats && getComputedStyle(firstStats).display).toBe("flex");

    const gaugesGrid = document.querySelector<HTMLElement>('[data-fd="gauges"]')!;
    const gauges = Array.from(gaugesGrid.querySelectorAll<HTMLElement>('[data-fd="gauge"]'));
    expect(gauges.length).toBeGreaterThanOrEqual(4);
    const gaugesBox = gaugesGrid.getBoundingClientRect();
    const rightmostGauge = Math.max(...gauges.map((g) => g.getBoundingClientRect().right));
    expect(rightmostGauge).toBeGreaterThan(gaugesBox.right - 20);
  });
});
