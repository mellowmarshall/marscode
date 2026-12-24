import type { ProviderAuthInteraction } from "@t3tools/contracts/providerSetup";
import { userEvent } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { UsageLimitsAuthResponse } from "./UsageLimitsAuthResponse";

const browserInteraction = {
  type: "browser",
  id: "flow-1",
  url: "https://accounts.google.com/o/oauth2/v2/auth?state=s1",
  requiresConsent: false,
  acceptsCallback: true,
} as unknown as ProviderAuthInteraction;

const codeInteraction = {
  type: "credentials",
  id: "flow-1",
  fields: [{ name: "code", label: "Code from the Antigravity page", secret: false }],
} as unknown as ProviderAuthInteraction;

function recorder() {
  const calls: unknown[] = [];
  const answer = (value: unknown) => {
    calls.push(value);
    return Promise.resolve(true);
  };
  return { calls, answer };
}

it("sends a pasted localhost redirect URL to finish a browser sign-in", async () => {
  const callbacks = recorder();
  const credentials = recorder();
  await using screen = await render(
    <UsageLimitsAuthResponse
      interaction={browserInteraction}
      hasUrl
      disabled={false}
      onCredentials={credentials.answer}
      onCallback={callbacks.answer}
    />,
  );
  const field = screen.getByLabelText(/paste its full URL here/);
  await expect.element(field).toBeVisible();
  const callbackUrl = "http://127.0.0.1:41234/?state=s1&code=abc";
  await userEvent.fill(field, `  ${callbackUrl} `);
  await screen.getByRole("button", { name: "Continue" }).click();

  await expect.poll(() => callbacks.calls).toEqual([callbackUrl]);
  await expect.element(field).toHaveValue("");
  expect(credentials.calls).toEqual([]);
});

it("sends a pasted code when the provider asks for one", async () => {
  const callbacks = recorder();
  const credentials = recorder();
  await using screen = await render(
    <UsageLimitsAuthResponse
      interaction={codeInteraction}
      hasUrl
      disabled={false}
      onCredentials={credentials.answer}
      onCallback={callbacks.answer}
    />,
  );
  await userEvent.fill(screen.getByLabelText("Code from the Antigravity page"), "4/0Abc");
  await screen.getByRole("button", { name: "Continue" }).click();

  await expect.poll(() => credentials.calls).toEqual([{ code: "4/0Abc" }]);
  expect(callbacks.calls).toEqual([]);
  expect(screen.getByLabelText(/paste its full URL here/).query()).toBeNull();
});

it("sends a pasted code for a browser sign-in that ends on a code page", async () => {
  const callbacks = recorder();
  const credentials = recorder();
  await using screen = await render(
    <UsageLimitsAuthResponse
      interaction={{ ...browserInteraction, callbackKind: "code" } as ProviderAuthInteraction}
      hasUrl
      disabled={false}
      onCredentials={credentials.answer}
      onCallback={callbacks.answer}
    />,
  );
  await userEvent.fill(screen.getByLabelText("Paste the code"), "abc#def");
  await screen.getByRole("button", { name: "Continue" }).click();

  await expect.poll(() => callbacks.calls).toEqual(["abc#def"]);
  expect(credentials.calls).toEqual([]);
});

it("shows no paste field before the provider sends a sign-in link", async () => {
  const none = recorder();
  await using screen = await render(
    <UsageLimitsAuthResponse
      interaction={null}
      hasUrl={false}
      disabled={false}
      onCredentials={none.answer}
      onCallback={none.answer}
    />,
  );
  expect(screen.getByRole("textbox").query()).toBeNull();
});
