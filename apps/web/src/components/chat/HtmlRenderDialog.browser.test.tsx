import {
  HTML_RENDER_DEFAULT_FONTS,
  htmlRenderTheme,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { T3_CODE_DARK_THEME_COLORS } from "@t3tools/shared/themePalettes";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

vi.mock(import("~/hooks/useHtmlRenderTheme"), async (original) => ({
  ...(await original()),
  useHtmlRenderTheme: (options?: { readonly scale?: number | undefined }) =>
    htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark", HTML_RENDER_DEFAULT_FONTS, {
      scale: options?.scale,
    }),
}));

import { HtmlRenderDialog } from "./HtmlRenderDialog";

const dialog = (
  <HtmlRenderDialog
    src="https://environment.test/page.html"
    htmlRender={{ attachmentId: "html", title: "Diagram", height: 400 }}
    onClose={() => {}}
  />
);

function frameAndCard() {
  const frames = document.querySelectorAll<HTMLIFrameElement>('[role="dialog"] iframe');
  const frame = frames[frames.length - 1]!;
  let card = frame.parentElement!;
  while (getComputedStyle(card).overflowY !== "auto") card = card.parentElement!;
  return { frame, card };
}

async function reportHeight(frame: HTMLIFrameElement, height: number) {
  await act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } },
      }),
    );
  });
}

it("fits the frame to the page's height and scrolls only the card", async () => {
  await page.viewport(1280, 800);
  await using _screen = await render(dialog);
  const { frame, card } = frameAndCard();
  await reportHeight(frame, 300);
  expect(frame.getBoundingClientRect().height).toBe(300);
  expect(card.scrollHeight).toBe(card.clientHeight);
  await reportHeight(frame, 5000);
  expect(frame.getBoundingClientRect().height).toBe(5000);
  expect(card.clientHeight).toBeLessThan(800);
  expect(card.scrollHeight).toBeGreaterThan(card.clientHeight);
});

interface ScalingMetrics {
  readonly scale: string;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly rectHeight: number;
  readonly label: { readonly width: number; readonly height: number };
  readonly svg: { readonly width: number; readonly height: number };
}

const PROBE_SCRIPT = `addEventListener("message",function(e){if(!e.data||!e.data.probe)return;var r=document.documentElement,b=function(i){var x=document.getElementById(i).getBoundingClientRect();return{width:x.width,height:x.height};};parent.postMessage({probeResult:{scale:getComputedStyle(r).getPropertyValue("--t3-scale").trim(),scrollHeight:r.scrollHeight,clientHeight:r.clientHeight,scrollWidth:r.scrollWidth,clientWidth:r.clientWidth,rectHeight:r.getBoundingClientRect().height,label:b("label"),svg:b("chart")}},"*");});parent.postMessage({probeReady:true},"*");`;

function scalingPage() {
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><head><title>Diagram</title></head><body>` +
      `<span id="label" style="font-size:12px">Legend label</span>` +
      `<p>${"A paragraph that reflows to the popout's width at every zoom level. ".repeat(6)}</p>` +
      `<svg id="chart" viewBox="0 0 600 240" width="600" height="240" style="display:block;max-width:100%"><rect x="20" y="60" width="120" height="170" fill="var(--chart-1)"/><text x="20" y="30" font-size="12" fill="currentColor">Axis</text></svg>` +
      `<script>${PROBE_SCRIPT}</script></body></html>`,
  );
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
}

function probe(frame: HTMLIFrameElement) {
  return new Promise<ScalingMetrics>((resolve) => {
    const send = () => frame.contentWindow?.postMessage({ probe: true }, "*");
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow) return;
      if (event.data?.probeReady) {
        send();
        return;
      }
      if (!event.data?.probeResult) return;
      frame.removeEventListener("load", send);
      window.removeEventListener("message", onMessage);
      resolve(event.data.probeResult as ScalingMetrics);
    };
    window.addEventListener("message", onMessage);
    frame.addEventListener("load", send);
    send();
  });
}

async function settled(frame: HTMLIFrameElement, scale: string) {
  let metrics = await probe(frame);
  await vi.waitFor(
    async () => {
      metrics = await probe(frame);
      expect(metrics.scale).toBe(scale);
      expect(Math.abs(frame.getBoundingClientRect().height - metrics.rectHeight)).toBeLessThan(2);
      expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 2);
    },
    { timeout: 10_000 },
  );
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
  return metrics;
}

it("fits a wide popout by zooming the page inside its frame", async () => {
  await page.viewport(1440, 900);
  using fixture = scalingPage();
  await using _screen = await render(
    <HtmlRenderDialog
      src={fixture.url}
      htmlRender={{ attachmentId: "html", title: "Diagram", height: 400 }}
      inlineWidth={728}
      inlineScale={1}
      onClose={() => {}}
    />,
  );
  const { frame, card } = frameAndCard();
  const fit = page.getByRole("button", { name: "Fit to window" });
  await expect.element(fit).toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("165%");
  const fitted = await settled(frame, "1.65");
  expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);

  await userEvent.click(page.getByRole("button", { name: "Reset zoom" }));
  await expect.element(fit).toHaveAttribute("aria-pressed", "false");
  const actual = await settled(frame, "1");
  expect(fitted.label.width / actual.label.width).toBeCloseTo(1.65, 1);
  expect(fitted.svg.height / actual.svg.height).toBeCloseTo(1.65, 1);
  expect(fitted.rectHeight).toBeGreaterThan(actual.rectHeight);

  for (const scale of ["1.25", "1.5", "1.75", "2"]) {
    await userEvent.click(page.getByRole("button", { name: "Zoom in" }));
    const metrics = await settled(frame, scale);
    expect(metrics.label.width / actual.label.width).toBeCloseTo(Number(scale), 1);
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  }
  await userEvent.click(page.getByRole("button", { name: "Reset zoom" }));
  for (const scale of ["0.75", "0.5"]) {
    await userEvent.click(page.getByRole("button", { name: "Zoom out" }));
    await settled(frame, scale);
  }
  await expect.element(page.getByRole("button", { name: "Zoom out" })).toBeDisabled();

  await userEvent.click(fit);
  await expect.element(fit).toHaveAttribute("aria-pressed", "true");
  await settled(frame, "1.65");
});

it("keeps the inline scale and steps from it in a popout no wider than the reply column", async () => {
  await page.viewport(800, 800);
  await using _screen = await render(
    <HtmlRenderDialog
      src="https://environment.test/page.html"
      htmlRender={{ attachmentId: "html", title: "Diagram", height: 400 }}
      inlineWidth={728}
      inlineScale={1.25}
      onClose={() => {}}
    />,
  );
  const reset = page.getByRole("button", { name: "Reset zoom" });
  await expect
    .element(page.getByRole("button", { name: "Fit to window" }))
    .toHaveAttribute("aria-pressed", "false");
  await expect.element(reset).toHaveTextContent("125%");
  await userEvent.click(page.getByRole("button", { name: "Zoom in" }));
  await expect.element(reset).toHaveTextContent("150%");
  await userEvent.keyboard("-");
  await userEvent.keyboard("-");
  await expect.element(reset).toHaveTextContent("100%");
  await userEvent.keyboard("0");
  await expect.element(reset).toHaveTextContent("125%");
  await userEvent.keyboard("f");
  await expect
    .element(page.getByRole("button", { name: "Fit to window" }))
    .toHaveAttribute("aria-pressed", "true");
});

it("widens and zooms cleanly on 4K chat-width-full displays and backs off under browser zoom", async () => {
  await page.viewport(2560, 1408);
  using fixture = scalingPage();
  await using wide = await render(
    <HtmlRenderDialog
      src={fixture.url}
      htmlRender={{ attachmentId: "html", title: "Diagram", height: 400 }}
      inlineWidth={2000}
      inlineScale={1.25}
      onClose={() => {}}
    />,
  );
  const { frame: wideFrame, card: wideCard } = frameAndCard();
  expect(wideCard.getBoundingClientRect().width).toBeGreaterThan(2200);
  await expect
    .element(page.getByRole("button", { name: "Fit to window" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("205%");
  const fittedWide = await settled(wideFrame, "2.05");
  expect(wideCard.scrollWidth).toBeLessThanOrEqual(wideCard.clientWidth);

  await userEvent.click(page.getByRole("button", { name: "Reset zoom" }));
  const inlineWide = await settled(wideFrame, "1.25");
  expect(fittedWide.svg.height / inlineWide.svg.height).toBeGreaterThan(1.55);
  await wide.unmount();

  await page.viewport(1707, 939);
  await using zoomed = await render(
    <HtmlRenderDialog
      src={fixture.url}
      htmlRender={{ attachmentId: "html", title: "Diagram", height: 400 }}
      inlineWidth={1220}
      inlineScale={1.25}
      onClose={() => {}}
    />,
  );
  const { frame: zoomedFrame, card: zoomedCard } = frameAndCard();
  await expect
    .element(page.getByRole("button", { name: "Fit to window" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByRole("button", { name: "Reset zoom" })).toHaveTextContent("165%");
  await settled(zoomedFrame, "1.65");
  expect(zoomedCard.scrollWidth).toBeLessThanOrEqual(zoomedCard.clientWidth);
  await zoomed.unmount();
});

it("keeps default scale on narrow desktop and phone popouts without auto-fitting", async () => {
  using fixture = scalingPage();
  for (const [vw, vh, inlineWidth] of [
    [800, 800, 728],
    [390, 844, 340],
  ] as const) {
    await page.viewport(vw, vh);
    await using screen = await render(
      <HtmlRenderDialog
        src={fixture.url}
        htmlRender={{ attachmentId: "html", title: "Diagram", height: 400 }}
        inlineWidth={inlineWidth}
        inlineScale={1}
        onClose={() => {}}
      />,
    );
    const { frame, card } = frameAndCard();
    await expect
      .element(page.getByRole("button", { name: "Fit to window" }))
      .toHaveAttribute("aria-pressed", "false");
    await expect
      .element(page.getByRole("button", { name: "Reset zoom" }))
      .toHaveTextContent("100%");
    await settled(frame, "1");
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    await screen.unmount();
  }
});
