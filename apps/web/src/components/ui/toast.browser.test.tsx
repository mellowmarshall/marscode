import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AnchoredToastProvider, ToastProvider, toastManager } from "./toast";

describe("toastManager", () => {
  it("shows a toast added before any provider mounted", async () => {
    toastManager.add({ type: "info", title: "Raised before the first render" });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText("Raised before the first render")).toBeVisible();
  });

  it("clamps a long error description unless the toast asks for all of it", async () => {
    const clamped = "Clamped: the peer said no. ".repeat(8);
    const whole = "Whole: the peer said no. ".repeat(8);
    toastManager.add({ type: "error", title: "Clamped error", description: clamped });
    toastManager.add({
      type: "error",
      title: "Whole error",
      description: whole,
      data: { fullDescription: true },
    });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText(clamped.trim())).toHaveClass("line-clamp-4");
    await expect.element(page.getByText(whole.trim())).not.toHaveClass("line-clamp-4");
  });

  it("consumes Escape when dismissing a focused toast", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const toastId = toastManager.add({ type: "info", title: "Escape toast", timeout: 0 });
    const escapeEvents: KeyboardEvent[] = [];
    let bubbledToWindow = 0;
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") escapeEvents.push(event);
    };
    const onBubbleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") bubbledToWindow += 1;
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onBubbleKeyDown);
    using _cleanup = {
      [Symbol.dispose]() {
        window.removeEventListener("keydown", onCaptureKeyDown, true);
        window.removeEventListener("keydown", onBubbleKeyDown);
        toastManager.close(toastId);
      },
    };

    const toast = page.getByRole("dialog", { name: "Escape toast" });
    await toast.click();
    await expect.element(toast).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    await expect.element(toast).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(escapeEvents).toHaveLength(1);
      expect(escapeEvents[0]?.defaultPrevented).toBe(true);
      expect(bubbledToWindow).toBe(0);
    });
  });

  it("keeps the empty anchored toast viewport out of the accessibility tree", async () => {
    await using _screen = await render(<AnchoredToastProvider>{null}</AnchoredToastProvider>);

    const anchoredViewport = document.querySelector("[data-slot=toast-viewport-anchored]");
    expect(anchoredViewport).toHaveAttribute("aria-live", "polite");
    expect(anchoredViewport).not.toHaveAttribute("tabindex");
    expect(anchoredViewport).toHaveProperty("onclick", null);
    expect(document.querySelector("[data-slot=toast-portal-anchored]")).toHaveAttribute(
      "role",
      "none",
    );
  });
});
