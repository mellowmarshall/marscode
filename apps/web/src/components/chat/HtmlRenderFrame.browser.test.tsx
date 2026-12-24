import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "~/hooks/useSettings";
import { act, render, type Screen } from "../../../test/render";
import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";

const assetUrl = vi.hoisted(() => ({ current: "about:blank" }));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () => ({
    _tag: "Success",
    url: assetUrl.current,
    expiresAt: Date.now() + 60 * 60_000,
  }),
}));
vi.mock(import("~/assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrlRefresh: () => async () => "about:blank",
}));

import { HtmlRenderFrame } from "./HtmlRenderFrame";

function setup() {
  assetUrl.current = "about:blank";
}

interface ScalingMetrics {
  readonly scale: string;
  readonly fontSize: string;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly rectHeight: number;
  readonly px: { readonly width: number; readonly height: number };
  readonly rem: { readonly width: number; readonly height: number };
  readonly svg: { readonly width: number; readonly height: number };
}

const PROBE_SCRIPT = `addEventListener("message",function(e){if(!e.data||!e.data.probe)return;var r=document.documentElement,s=getComputedStyle(r),b=function(i){var x=document.getElementById(i).getBoundingClientRect();return{width:x.width,height:x.height};};parent.postMessage({probeResult:{scale:s.getPropertyValue("--t3-scale").trim(),fontSize:s.fontSize,scrollHeight:r.scrollHeight,clientHeight:r.clientHeight,scrollWidth:r.scrollWidth,clientWidth:r.clientWidth,rectHeight:r.getBoundingClientRect().height,px:b("px"),rem:b("rem"),svg:b("chart")}},"*");});parent.postMessage({probeReady:true},"*");`;

function scalingPage() {
  const html = injectHtmlRenderBootstrap(
    `<!doctype html><html><head><title>Scaling</title></head><body>` +
      `<span id="px" style="font-size:12px">Axis label</span> <span id="rem" style="font-size:1rem">Body copy</span>` +
      `<p>${"Body copy wraps across the column as the page reflows at each scale. ".repeat(4)}</p>` +
      `<svg id="chart" viewBox="0 0 400 160" width="400" height="160" style="display:block;max-width:100%"><rect x="10" y="40" width="60" height="110" fill="var(--chart-1)"/><rect x="90" y="80" width="60" height="70" fill="var(--chart-2)"/><text x="10" y="20" font-size="12" fill="currentColor">Legend</text></svg>` +
      `<div style="height:420px;border:1px solid var(--border)">Tall content</div>` +
      `<script>${PROBE_SCRIPT}</script></body></html>`,
  );
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
}

function probeHtmlRender(frame: HTMLIFrameElement) {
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

const sizeChanged = (height: number) => ({
  jsonrpc: "2.0",
  method: "ui/notifications/size-changed",
  params: { height },
});

describe("HtmlRenderFrame", () => {
  it("reports leaving full screen when it unmounts while expanded", async () => {
    setup();
    const onFullscreenChange = vi.fn();
    await using screen = await render(
      <HtmlRenderFrame
        environmentId={EnvironmentId.make("environment")}
        htmlRender={{ attachmentId: "attachment", title: "Report", height: 200 }}
        threadRef={undefined}
        onFullscreenChange={onFullscreenChange}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open full screen" }));
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    expect(onFullscreenChange).toHaveBeenLastCalledWith(true);

    await screen.unmount();
    expect(onFullscreenChange).toHaveBeenLastCalledWith(false);
  });

  it("reopens at the page height it last measured", async () => {
    setup();
    using page = (() => {
      const html = `<script>parent.postMessage(${JSON.stringify(sizeChanged(1500))}, "*");</script>`;
      const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const frame = () => (
      <HtmlRenderFrame
        environmentId={EnvironmentId.make("environment")}
        htmlRender={{ attachmentId: "measured", title: "Mockup", height: 200 }}
        threadRef={undefined}
      />
    );
    const frameHeight = (screen: Screen) =>
      screen.getByTitle("Mockup").element().parentElement?.style.height;

    assetUrl.current = page.url;
    {
      await using first = await render(frame());
      await vi.waitFor(() => expect(frameHeight(first)).toBe("1500px"));
    }

    // A page that never reports its height, so only the remembered measurement can size the frame.
    assetUrl.current = "about:blank";
    await using second = await render(frame());
    expect(frameHeight(second)).toBe("1500px");
  });

  it("zooms the page inside its frame with the interface font size and fits its height", async () => {
    setup();
    await browserPage.viewport(1000, 900);
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fontSizeInterface: 16 });
    using fixture = scalingPage();
    assetUrl.current = fixture.url;
    const container = document.createElement("div");
    container.style.width = "728px";
    document.body.append(container);
    await using screen = await render(
      <HtmlRenderFrame
        environmentId={EnvironmentId.make("environment")}
        htmlRender={{ attachmentId: "scaling", title: "Scaling", height: 200 }}
        threadRef={undefined}
      />,
      { container },
    );
    const frame = screen.getByTitle("Scaling").element() as HTMLIFrameElement;
    const settled = async (scale: string) => {
      let metrics = await probeHtmlRender(frame);
      await vi.waitFor(async () => {
        metrics = await probeHtmlRender(frame);
        expect(metrics.scale).toBe(scale);
        expect(Math.abs(frame.getBoundingClientRect().height - metrics.rectHeight)).toBeLessThan(2);
        expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 2);
      });
      return metrics;
    };

    const base = await settled("1");
    expect(base.fontSize).toBe("15px");

    await act(() => persistClientSettingsPatch({ fontSizeInterface: 20 }, async () => undefined));
    const larger = await settled("1.25");
    expect(larger.px.width / base.px.width).toBeCloseTo(1.25, 1);
    expect(larger.rem.width / base.rem.width).toBeCloseTo(1.25, 1);
    expect(larger.svg.height / base.svg.height).toBeCloseTo(1.25, 1);
    expect(larger.rectHeight).toBeGreaterThan(base.rectHeight * 1.15);
    expect(larger.scrollWidth).toBeLessThanOrEqual(larger.clientWidth);

    await act(() => persistClientSettingsPatch({ fontSizeInterface: 16 }, async () => undefined));
    await settled("1");
    await userEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    await settled("0.75");
    await userEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
    await settled("1");
    for (const scale of ["1.25", "1.5", "1.75", "2"]) {
      await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
      const metrics = await settled(scale);
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
      expect(metrics.px.width / base.px.width).toBeCloseTo(Number(scale), 1);
    }
  });
});
