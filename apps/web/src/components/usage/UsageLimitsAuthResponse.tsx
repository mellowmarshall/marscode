import type { ProviderAuthInteraction } from "@t3tools/contracts/providerSetup";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ProviderAuthCredentialsForm } from "../settings/ProviderAuthenticationSection";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function UsageLimitsAuthResponse({
  interaction,
  hasUrl,
  disabled,
  onCredentials,
  onCallback,
}: {
  readonly interaction: ProviderAuthInteraction | null;
  readonly hasUrl: boolean;
  readonly disabled: boolean;
  readonly onCredentials: (values: Record<string, string>) => Promise<boolean>;
  readonly onCallback: (callbackUrl: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [callbackUrl, setCallbackUrl] = useState("");

  if (interaction?.type === "credentials") {
    return (
      <ProviderAuthCredentialsForm
        key={interaction.id}
        fields={interaction.fields}
        disabled={disabled}
        submitLabel={gt`Continue`}
        onSubmit={onCredentials}
      />
    );
  }

  const acceptsCallback =
    hasUrl && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  if (!acceptsCallback) return null;
  const pastesCode = interaction?.type === "browser" && interaction.callbackKind === "code";

  return (
    <form
      className="grid gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        const value = callbackUrl.trim();
        if (!value) return;
        void onCallback(value).then((sent) => {
          if (sent) setCallbackUrl("");
        });
      }}
    >
      <label className="grid gap-1 text-muted-foreground">
        {pastesCode ? (
          gt`Paste the code`
        ) : (
          <T>If the final localhost page does not load, paste its full URL here.</T>
        )}
        <Input
          size="sm"
          type={pastesCode ? "password" : "url"}
          autoComplete="off"
          value={callbackUrl}
          disabled={disabled}
          maxLength={16_384}
          onChange={(event) => setCallbackUrl(event.target.value)}
        />
      </label>
      <Button
        type="submit"
        size="xs"
        variant="outline"
        className="w-fit"
        disabled={disabled || !callbackUrl.trim()}
      >
        <T>Continue</T>
      </Button>
    </form>
  );
}
