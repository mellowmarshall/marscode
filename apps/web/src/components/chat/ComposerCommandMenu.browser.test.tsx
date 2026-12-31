import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";
import { createComposerMenuHighlight, type ComposerMenuHighlight } from "./composerMenuHighlight";

const LONG = "A description long enough to be cut off in a narrow menu row";
const items: ComposerCommandItem[] = Array.from({ length: 30 }, (_, index) => ({
  id: `command:${index}`,
  type: "slash-command",
  command: "model",
  label: `/command-${index}`,
  description: `${LONG} ${index}`,
}));

function Menu(props: { highlight: ComposerMenuHighlight }) {
  const composerFormRef = useRef<HTMLFormElement>(null);
  return (
    <div className="w-80">
      <form ref={composerFormRef}>
        <input aria-label="Composer" aria-controls="suggestions" autoFocus />
      </form>
      <ComposerCommandMenu
        listId="suggestions"
        composerFormRef={composerFormRef}
        items={items}
        resolvedTheme="light"
        isLoading={false}
        triggerKind="slash-command"
        highlight={props.highlight}
        searchKey="/"
        onSelect={() => {}}
        onDismiss={() => {}}
      />
    </div>
  );
}

const tooltipText = () =>
  document.querySelector('[data-slot="tooltip-popup"]:not([data-ending-style])')?.textContent ??
  null;
const viewport = () => document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;

it("closes the highlighted row's description tooltip when the menu scrolls", async () => {
  const highlight = createComposerMenuHighlight();
  highlight.setState({ highlightedItemId: "command:0", highlightedSearchKey: "/" });
  await using _screen = await render(<Menu highlight={highlight} />);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  viewport().scrollTop = 40;
  await vi.waitFor(() => expect(tooltipText()).toBeNull());
});

it("keeps the tooltip open when highlighting scrolls a row into view", async () => {
  const highlight = createComposerMenuHighlight();
  highlight.setState({ highlightedItemId: "command:0", highlightedSearchKey: "/" });
  await using _screen = await render(<Menu highlight={highlight} />);
  await vi.waitFor(() => expect(tooltipText()).toBe(`${LONG} 0`));

  const onScroll = vi.fn();
  viewport().addEventListener("scroll", onScroll);
  highlight.setState({ highlightedItemId: "command:25", highlightedSearchKey: "/" });
  await vi.waitFor(() => expect(onScroll).toHaveBeenCalled());
  expect(tooltipText()).toBe(`${LONG} 25`);
});

const UNAVAILABLE = "Pull requests are not available for this project.";

function Composer() {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(true);
  const [highlight] = useState(createComposerMenuHighlight);
  return (
    <div>
      <button type="button">Conversation</button>
      <form ref={composerFormRef}>
        <textarea aria-label="Message" defaultValue="#" />
      </form>
      {open && (
        <ComposerCommandMenu
          listId="composer-suggestions"
          composerFormRef={composerFormRef}
          items={[]}
          resolvedTheme="light"
          isLoading={false}
          triggerKind="pull-request"
          emptyStateText={UNAVAILABLE}
          highlight={highlight}
          searchKey="#"
          onSelect={() => {}}
          onDismiss={() => setOpen(false)}
        />
      )}
    </div>
  );
}

it("closes on a click outside the drawer and the composer, and stays open on clicks inside them", async () => {
  await using _ = await render(<Composer />);
  const notice = page.getByText(UNAVAILABLE);

  await notice.click();
  await page.getByRole("textbox", { name: "Message" }).click();
  await expect.element(notice).toBeVisible();

  await page.getByRole("button", { name: "Conversation" }).click();
  await expect.element(notice).not.toBeInTheDocument();
});
