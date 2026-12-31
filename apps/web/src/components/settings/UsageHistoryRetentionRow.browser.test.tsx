import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";
import { UsageHistoryRetentionControl } from "./UsageHistoryRetentionRow";

it("shows Keep all when unlimited and commits a draft limit only on Enter", async () => {
  const onChange = vi.fn();
  await using screen = await render(
    <UsageHistoryRetentionControl value="unlimited" onChange={onChange} />,
  );
  await expect.element(screen.getByText("Keep all")).toBeVisible();
  const toggle = screen.getByRole("switch", { name: "Limit usage history" });
  await expect.element(toggle).not.toBeChecked();

  await userEvent.click(toggle);
  expect(onChange).not.toHaveBeenCalled();

  const input = screen.getByRole("textbox", { name: "Limit usage history in days" });
  await expect.element(input).toHaveValue("92");
  await userEvent.fill(input, "365");
  await userEvent.keyboard("{Enter}");
  expect(onChange).toHaveBeenCalledWith(365, expect.any(Function));
});

it("switches a finite limit back to unlimited and rolls back draft on failed edit", async () => {
  const onChange = vi.fn();
  await using screen = await render(
    <UsageHistoryRetentionControl value={92} onChange={onChange} />,
  );
  const input = screen.getByRole("textbox", { name: "Limit usage history in days" });
  await userEvent.fill(input, "180");
  await userEvent.keyboard("{Enter}");
  expect(onChange).toHaveBeenCalledWith(180, expect.any(Function));
  const [, onFailed] = onChange.mock.calls[0] as [number, () => void];
  onFailed();
  await expect.element(input).toHaveValue("92");

  const toggle = screen.getByRole("switch", { name: "Limit usage history" });
  await expect.element(toggle).toBeChecked();
  await userEvent.click(toggle);
  expect(onChange).toHaveBeenCalledWith("unlimited", expect.any(Function));
});

it("cancels an untouched draft on Escape without committing", async () => {
  const onChange = vi.fn();
  await using screen = await render(
    <UsageHistoryRetentionControl value="unlimited" onChange={onChange} />,
  );
  await userEvent.click(screen.getByRole("switch", { name: "Limit usage history" }));
  await expect
    .element(screen.getByRole("textbox", { name: "Limit usage history in days" }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByText("Keep all")).toBeVisible();
  expect(onChange).not.toHaveBeenCalled();
});
