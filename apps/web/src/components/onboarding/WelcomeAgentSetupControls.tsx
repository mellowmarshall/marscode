import { textDirection } from "~/textDirection";
import { plaintextStorageQuestion } from "@t3tools/client-runtime/provider-sign-in";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { isWebUrl } from "@t3tools/shared/url";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import {
  ProviderAuthCredentialsForm,
  ProviderAuthPlaintextChoice,
} from "../settings/ProviderAuthenticationSection";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";

/** Opens a sign-in page in the user's browser. Called straight from a click, so no popup blocker stops it. */
export function openSignInPage(url: string) {
  if (!isWebUrl(url)) return Promise.reject(new Error("Not a web address."));
  return ensureLocalApi().shell.openExternal(url);
}

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

export function InstallProgressText({
  install,
}: {
  readonly install: ProviderInstallState | null;
}) {
  const gt = useGT();
  if (install === null || install.totalBytes === null) return gt`Installing…`;
  return gt`Installing · ${{ downloaded: megabytes(install.downloadedBytes) }} of ${{ total: megabytes(install.totalBytes) }} MB`;
}

export type StepStatus = "done" | "current" | "todo";

export function StepItem({
  number,
  status,
  children,
}: {
  readonly number: number;
  readonly status: StepStatus;
  readonly children: ReactNode;
}) {
  return (
    <li
      className={cn("flex gap-3 text-sm", status === "todo" && "opacity-45")}
      aria-current={status === "current" ? "step" : undefined}
    >
      <span
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-full text-xs tabular-nums",
          status === "done"
            ? "text-success-foreground"
            : status === "current"
              ? "bg-foreground font-semibold text-background"
              : "border border-border text-muted-foreground",
        )}
      >
        {status === "done" ? <CheckIcon className="size-3.5" /> : number}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

export function StepTitle({
  children,
  done,
}: {
  readonly children: ReactNode;
  readonly done: boolean;
}) {
  return (
    <p className={cn("leading-5 text-foreground", done ? "font-normal" : "font-medium")}>
      {children}
    </p>
  );
}

export function StepText({
  children,
  dir,
}: {
  readonly children: ReactNode;
  readonly dir?: ReturnType<typeof textDirection>;
}) {
  return (
    <p dir={dir} className="mt-0.5 text-muted-foreground">
      {children}
    </p>
  );
}

export function StepActions({ children }: { readonly children: ReactNode }) {
  return <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">{children}</div>;
}

export function CopyCodeStep({
  code,
  done,
  current,
  onCopied,
  otherWays,
  error,
}: {
  readonly code: string;
  readonly done: boolean;
  readonly current: boolean;
  readonly onCopied: () => void;
  readonly otherWays: ReactNode;
  readonly error: ReactNode;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "sign-in code",
      unavailableMessage: msg("Clipboard API is unavailable while copying the sign-in code."),
      failureMessage: msg("Failed to copy the sign-in code to the clipboard."),
    },
  });
  if (done) {
    return (
      <StepTitle done>
        {gt`Your code`} <code className="font-mono text-foreground select-all">{code}</code>
      </StepTitle>
    );
  }
  const title = <StepTitle done={false}>{gt`Copy your code`}</StepTitle>;
  if (!current) return title;
  return (
    <>
      {title}
      <code className="mt-1 block font-mono text-2xl tracking-widest text-foreground select-all">
        {code}
      </code>
      {error}
      <StepActions>
        <Button
          size="xs"
          onClick={() => {
            copyToClipboard(code, undefined);
            onCopied();
          }}
        >
          {isCopied ? <CheckIcon /> : <CopyIcon />}
          <T>Copy code</T>
        </Button>
        {otherWays}
      </StepActions>
    </>
  );
}

/** A pasted sign-in code. Sends the value and nothing else; it is never logged. */
function CodeForm({
  placeholder,
  disabled,
  onSubmit,
}: {
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly onSubmit: (code: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [code, setCode] = useState("");
  return (
    <form
      className="mt-2 flex max-w-md gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const value = code.trim();
        if (!value) return;
        void onSubmit(value).then((sent) => {
          if (sent) setCode("");
        });
      }}
    >
      <Input
        size="sm"
        type="password"
        autoComplete="off"
        aria-label={placeholder}
        placeholder={placeholder}
        value={code}
        disabled={disabled}
        maxLength={16_384}
        onChange={(event) => setCode(event.target.value)}
      />
      <Button type="submit" size="sm" disabled={disabled || !code.trim()}>
        {gt`Finish`}
      </Button>
    </form>
  );
}

/**
 * The quiet way out of the current sign-in: the server's other methods, such as an API key, and
 * a terminal. Picking a method restarts the sign-in with it.
 */
export function OtherWaysToSignIn({
  auth,
  activeMethod,
  disabled,
  terminalAvailable,
  onPickMethod,
  onUseTerminal,
}: {
  readonly auth: ProviderAuthState | null;
  // The method the user picked; the server's first method until then.
  readonly activeMethod: string | null;
  readonly disabled: boolean;
  readonly terminalAvailable: boolean;
  readonly onPickMethod: (methodId: string) => void;
  readonly onUseTerminal: () => void;
}) {
  const [open, setOpen] = useState(false);
  const methods = auth?.methods ?? [];
  const active = activeMethod ?? methods[0]?.id ?? null;
  const others = methods.filter((method) => method.id !== active);
  if (others.length === 0 && !terminalAvailable) return null;
  if (!open) {
    return (
      <InlineButton tone="muted" aria-expanded={false} onClick={() => setOpen(true)}>
        <T>Other ways to sign in</T>
      </InlineButton>
    );
  }
  return (
    <span className="flex basis-full flex-wrap items-center gap-2">
      {others.map((method) => (
        <Button
          key={method.id}
          size="xs"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            setOpen(false);
            onPickMethod(method.id);
          }}
        >
          {method.name}
        </Button>
      ))}
      {terminalAvailable ? (
        <Button size="xs" variant="outline" disabled={disabled} onClick={onUseTerminal}>
          <T>Use a terminal</T>
        </Button>
      ) : null}
    </span>
  );
}

export function CopyLinkButton({
  url,
  onCopy,
}: {
  readonly url: string;
  readonly onCopy: () => void;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({ onCopy });
  return (
    <Button size="xs" variant="outline" onClick={() => copyToClipboard(url, undefined)}>
      {isCopied ? <CheckIcon /> : <CopyIcon />}
      <T>Copy link</T>
    </Button>
  );
}

export function EnterCodeStep({
  host,
  url,
  isCodex,
  done,
  current,
  opened,
  disabled,
  onOpenPage,
  copyLink,
  otherWays,
  error,
}: {
  readonly host: string;
  readonly url: string;
  readonly isCodex: boolean;
  readonly done: boolean;
  readonly current: boolean;
  readonly opened: boolean;
  readonly disabled: boolean;
  readonly onOpenPage: (url: string) => void;
  readonly copyLink: ReactNode;
  readonly otherWays: ReactNode;
  readonly error: ReactNode;
}) {
  const gt = useGT();
  const title = <StepTitle done={done}>{gt`Enter it at ${{ host }}`}</StepTitle>;
  if (!current) return title;
  return (
    <>
      {title}
      <StepText>
        {opened
          ? gt`Finish at ${{ host }}. This page updates when you are done.`
          : gt`This opens ${{ host }} in a new tab. Paste your code there.`}
      </StepText>
      {/* The one place the Welcome page names ChatGPT: Codex's device code needs this setting. */}
      {isCodex ? (
        <p className="mt-1 text-xs text-muted-foreground">
          <T>First time? Turn on device code sign-in in ChatGPT security settings.</T>
        </p>
      ) : null}
      <StepActions>
        {opened ? (
          <InlineButton tone="muted" onClick={() => onOpenPage(url)}>
            <T>Open again</T>
          </InlineButton>
        ) : (
          <Button size="xs" disabled={disabled} onClick={() => onOpenPage(url)}>
            {gt`Open ${{ host }}`}
          </Button>
        )}
        {copyLink}
        {otherWays}
      </StepActions>
      {error}
    </>
  );
}

export function PasteCodeStep({
  host,
  redirect = false,
  done,
  current,
  fields,
  disabled,
  verifying,
  otherWays,
  errorLine,
  onSubmitCode,
  onSubmitFields,
}: {
  readonly host: string;
  readonly redirect?: boolean;
  readonly done: boolean;
  readonly current: boolean;
  readonly fields: Parameters<typeof ProviderAuthCredentialsForm>[0]["fields"] | null;
  readonly disabled: boolean;
  readonly verifying: boolean;
  readonly otherWays: ReactNode;
  readonly errorLine: ReactNode;
  readonly onSubmitCode: (code: string) => Promise<boolean>;
  readonly onSubmitFields: (values: Record<string, string>) => Promise<boolean>;
}) {
  const gt = useGT();
  const title = (
    <StepTitle done={done}>
      {redirect ? gt`Paste the URL from the sign-in tab` : gt`Paste the code`}
    </StepTitle>
  );
  if (!current) return title;
  return (
    <>
      {title}
      <StepText>
        {redirect ? (
          <T>If the final localhost page does not load, paste its full URL here.</T>
        ) : (
          gt`${{ host }} shows a code when you finish. Paste it here.`
        )}
      </StepText>
      {fields !== null ? (
        <ProviderAuthCredentialsForm
          fields={fields}
          disabled={disabled}
          submitLabel={gt`Finish`}
          onSubmit={onSubmitFields}
        />
      ) : (
        <CodeForm
          placeholder={
            redirect ? gt`Paste the URL from the sign-in tab` : gt`Code from ${{ host }}`
          }
          disabled={disabled || verifying}
          onSubmit={onSubmitCode}
        />
      )}
      <StepActions>{otherWays}</StepActions>
      {errorLine}
    </>
  );
}

export function CredentialsStep({
  name,
  done,
  current,
  interactionId,
  fields,
  disabled,
  otherWays,
  errorLine,
  onSubmit,
}: {
  readonly name: string;
  readonly done: boolean;
  readonly current: boolean;
  readonly interactionId: string;
  readonly fields: Parameters<typeof ProviderAuthCredentialsForm>[0]["fields"];
  readonly disabled: boolean;
  readonly otherWays: ReactNode;
  readonly errorLine: ReactNode;
  readonly onSubmit: (values: Record<string, string>) => Promise<boolean>;
}) {
  const gt = useGT();
  const title = <StepTitle done={done}>{gt`Sign in to ${{ agent: name }}`}</StepTitle>;
  if (!current) return title;
  return (
    <>
      {title}
      <ProviderAuthCredentialsForm
        key={interactionId}
        fields={fields}
        disabled={disabled}
        submitLabel={gt`Finish`}
        onSubmit={onSubmit}
      />
      <StepActions>{otherWays}</StepActions>
      {errorLine}
    </>
  );
}

export function PlaintextStorageStep({
  name,
  environmentLabel,
  done,
  current,
  disabled,
  errorLine,
  onChoose,
}: {
  readonly name: string;
  readonly environmentLabel: string;
  readonly done: boolean;
  readonly current: boolean;
  readonly disabled: boolean;
  readonly errorLine: ReactNode;
  readonly onChoose: (allow: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const title = <StepTitle done={done}>{gt`Save your sign-in`}</StepTitle>;
  if (!current) return title;
  const question = m(plaintextStorageQuestion(name, environmentLabel));
  return (
    <>
      {title}
      <StepText dir={textDirection(question)}>{question}</StepText>
      <StepActions>
        <ProviderAuthPlaintextChoice size="xs" disabled={disabled} onChoose={onChoose} />
      </StepActions>
      {errorLine}
    </>
  );
}
