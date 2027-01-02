import { textDirection } from "~/textDirection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { vendorInstallerNote } from "@t3tools/client-runtime/provider-install";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { isFirstClassAgentDriver } from "../../onboarding/welcomePage.logic";
import {
  isInstallRunning,
  type AgentSetupMarks,
  type AgentSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { CommandBlock } from "../CommandBlock";
import { Button, InlineButton } from "../ui/button";
import {
  commandFailureMessage,
  QUIET,
  type WelcomeSetup,
  type WelcomeSetupPlatform,
} from "./useWelcomeSetup";
import {
  CopyCodeStep,
  CopyLinkButton,
  CredentialsStep,
  EnterCodeStep,
  InstallProgressText,
  openSignInPage,
  OtherWaysToSignIn,
  PasteCodeStep,
  PlaintextStorageStep,
  StepActions,
  StepText,
  StepTitle,
  type StepStatus,
} from "./WelcomeAgentSetupControls";

export function StepBody({
  step,
  status,
  environmentId,
  environmentLabel,
  provider,
  install,
  auth,
  authError,
  onRetryAuth,
  marks,
  onMark,
  canSetUp,
  terminalAvailable,
  platform,
  setup,
  onOpenTerminal,
}: {
  readonly step: AgentSetupStep;
  readonly status: StepStatus;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly install: ProviderInstallState | null;
  readonly auth: ProviderAuthState | null;
  // Why the sign-in state could not load; the sign-in waits for it.
  readonly authError: string | null;
  readonly onRetryAuth: () => void;
  readonly marks: AgentSetupMarks;
  readonly onMark: (mark: keyof AgentSetupMarks) => void;
  readonly canSetUp: boolean;
  readonly terminalAvailable: boolean;
  readonly platform: WelcomeSetupPlatform;
  readonly setup: WelcomeSetup;
  readonly onOpenTerminal: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const instanceId = provider.instanceId;
  const name = agentName(provider);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, QUIET);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, QUIET);
  const [error, setError] = useState<string | null>(null);
  // A sign-in page the shell could not open, which the user can copy instead.
  const [unopenedUrl, setUnopenedUrl] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [showCommand, setShowCommand] = useState(false);
  const done = status === "done";
  const current = status === "current";
  const flowId = auth?.flowId ?? null;
  const disabled = !canSetUp || pending;

  const send = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setPending(true);
    setError(null);
    const result = await command();
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      setError(commandFailureMessage(result, m) ?? gt`Could not sign in. Try again.`);
    }
    return false;
  };

  const unopenedMessage = gt`Could not open the sign-in page. Copy the link and open it in your browser.`;
  // Opens the page in the click itself and moves on once it opened; a consent the server asks for follows.
  const openPage = (url: string) => {
    setError(null);
    setUnopenedUrl(null);
    openSignInPage(url).then(
      () => onMark("opened"),
      () => {
        setError(unopenedMessage);
        setUnopenedUrl(url);
      },
    );
    const interaction = auth?.interaction;
    if (interaction?.type === "browser" && interaction.requiresConsent && flowId) {
      void send(() =>
        respond({
          environmentId,
          input: {
            instanceId,
            flowId,
            interactionId: interaction.id,
            response: { type: "browser", action: "accept" },
          },
        }),
      );
    }
  };

  const otherWays = current ? (
    <OtherWaysToSignIn
      auth={auth}
      activeMethod={setup.methods.get(instanceId) ?? null}
      disabled={disabled}
      terminalAvailable={terminalAvailable}
      onPickMethod={(methodId) => setup.switchMethod(provider, methodId)}
      onUseTerminal={() => {
        void setup.stopSignIn(instanceId).then((stopped) => {
          if (stopped) onOpenTerminal();
        });
      }}
    />
  ) : null;
  // A method switch whose old sign-in did not stop reports here.
  const shownError = error ?? setup.signInErrors.get(instanceId) ?? null;
  const errorLine = shownError ? (
    <p role="alert" className="mt-1 text-xs text-destructive">
      {shownError}
    </p>
  ) : null;
  const copyLink =
    unopenedUrl !== null ? (
      <CopyLinkButton url={unopenedUrl} onCopy={() => onMark("opened")} />
    ) : null;

  switch (step.kind) {
    case "install":
    case "terminalInstall": {
      if (done) {
        return (
          <StepTitle done>
            {provider.version
              ? gt`Installed · ${{ version: provider.version }}`
              : gt({ context: "agent setup step" })`Installed`}
          </StepTitle>
        );
      }
      const title = <StepTitle done={false}>{gt`Install ${{ agent: name }}`}</StepTitle>;
      if (!current) return title;
      if (step.kind === "terminalInstall") {
        return (
          <>
            {title}
            <StepText>
              <T>This server cannot install it for you. Install it in a terminal here.</T>
            </StepText>
            <StepActions>
              <Button size="xs" disabled={!terminalAvailable} onClick={onOpenTerminal}>
                <T>Open terminal</T>
              </Button>
            </StepActions>
          </>
        );
      }
      const running = isInstallRunning(install);
      const startError = setup.installErrors.get(instanceId) ?? null;
      const failed = startError !== null || install?.phase === "failed";
      const installerNote = vendorInstallerNote(provider, install);
      const command = isFirstClassAgentDriver(provider.driver)
        ? vendorCliInstallCommand(provider.driver, platform)
        : null;
      return (
        <>
          {title}
          {running && install?.totalBytes ? (
            <div className="mt-2 h-0.5 w-48 max-w-full rounded-full bg-border">
              <div
                className="h-0.5 rounded-full bg-foreground"
                style={{
                  width: `${Math.min(100, Math.round((install.downloadedBytes / install.totalBytes) * 100))}%`,
                }}
              />
            </div>
          ) : null}
          {failed ? (
            <p role="alert" className="mt-0.5 text-destructive">
              {startError ?? install?.message ?? gt`Could not install.`}
            </p>
          ) : running ? (
            <StepText>
              <InstallProgressText install={install} />
            </StepText>
          ) : setup.preparing.has(instanceId) ? (
            <StepText>{gt`Starting the official installer…`}</StepText>
          ) : null}
          {installerNote === null ? null : (
            <StepText dir={textDirection(m(installerNote))}>{m(installerNote)}</StepText>
          )}
          <StepActions>
            {!running && !setup.preparing.has(instanceId) ? (
              <Button size="xs" disabled={!canSetUp} onClick={() => setup.retryInstall(instanceId)}>
                {failed ? gt`Retry` : gt({ context: "verb, installs an agent CLI" })`Install`}
              </Button>
            ) : null}
            {command !== null ? (
              <InlineButton tone="muted" onClick={() => setShowCommand((shownNow) => !shownNow)}>
                {showCommand ? gt`Hide command` : gt`Show command`}
              </InlineButton>
            ) : null}
          </StepActions>
          {showCommand && command !== null ? (
            <div className="mt-2">
              <CommandBlock command={command} />
            </div>
          ) : null}
        </>
      );
    }
    case "terminalSignIn": {
      const title = <StepTitle done={done}>{gt`Sign in to ${{ agent: name }}`}</StepTitle>;
      if (!current) return title;
      return (
        <>
          {title}
          <StepText>
            <T>Sign in from a terminal here. This page updates when you are done.</T>
          </StepText>
          <StepActions>
            <Button size="xs" disabled={!terminalAvailable} onClick={onOpenTerminal}>
              <T>Open terminal</T>
            </Button>
          </StepActions>
        </>
      );
    }
    case "signIn": {
      const title = <StepTitle done={done}>{gt`Sign in to ${{ agent: name }}`}</StepTitle>;
      if (!current) return title;
      const startError = setup.signInErrors.get(instanceId) ?? null;
      const starting = setup.startingSignIn.has(instanceId);
      const failed = startError !== null || step.status === "failed";
      // An idle sign-in is about to start by itself; only a failed or cancelled one needs a click.
      const canRestart = !starting && (failed || step.status === "stopped");
      if (authError !== null) {
        return (
          <>
            {title}
            <p role="alert" className="mt-0.5 text-destructive">
              {authError}
            </p>
            <StepActions>
              <Button size="xs" onClick={onRetryAuth}>
                {gt`Retry`}
              </Button>
              {otherWays}
            </StepActions>
          </>
        );
      }
      return (
        <>
          {title}
          {failed ? (
            <p role="alert" className="mt-0.5 text-destructive">
              {startError ?? step.message ?? gt`Could not sign in.`}
            </p>
          ) : (
            <StepText>
              {step.message ??
                (step.status === "verifying"
                  ? gt`Checking your sign-in…`
                  : step.status === "stopped" && !starting
                    ? gt`Sign-in stopped.`
                    : gt`Getting the sign-in page ready…`)}
            </StepText>
          )}
          <StepActions>
            {canRestart ? (
              <Button size="xs" disabled={disabled} onClick={() => setup.restartSignIn(provider)}>
                <T>Start again</T>
              </Button>
            ) : null}
            {otherWays}
          </StepActions>
        </>
      );
    }
    case "openPage": {
      const host = step.host ?? gt`the sign-in page`;
      // A copied link moves on to the code, but only the user can open it.
      if (done && unopenedUrl !== null) {
        return (
          <>
            <StepTitle done>{gt`Sign in at ${{ host }}`}</StepTitle>
            <StepText>{unopenedMessage}</StepText>
            <StepActions>{copyLink}</StepActions>
          </>
        );
      }
      if (done) {
        return (
          <StepTitle done>
            {gt`${{ host }} opened`}{" "}
            <span className="text-muted-foreground">
              ·{" "}
              <InlineButton tone="muted" onClick={() => openPage(step.url)}>
                <T>Open again</T>
              </InlineButton>
            </span>
          </StepTitle>
        );
      }
      const title = <StepTitle done={false}>{gt`Sign in at ${{ host }}`}</StepTitle>;
      if (!current) return title;
      return (
        <>
          {title}
          <StepText>
            {marks.opened
              ? gt`Finish signing in at ${{ host }}. This page updates when you are done.`
              : gt`This opens ${{ host }} in a new tab. Sign in with your account, then come back here.`}
          </StepText>
          <StepActions>
            {marks.opened ? (
              <InlineButton tone="muted" onClick={() => openPage(step.url)}>
                <T>Open again</T>
              </InlineButton>
            ) : (
              <Button size="xs" disabled={disabled} onClick={() => openPage(step.url)}>
                {gt`Open ${{ host }}`}
              </Button>
            )}
            {copyLink}
            {otherWays}
          </StepActions>
          {errorLine}
        </>
      );
    }
    case "pasteCode": {
      const via = step.via;
      const redirect = provider.driver === "codex" && via.type === "complete";
      return (
        <PasteCodeStep
          host={step.host ?? gt`the sign-in page`}
          redirect={redirect}
          done={done}
          current={current && flowId !== null}
          fields={via.type === "respond" && via.fields.length !== 1 ? via.fields : null}
          disabled={disabled}
          verifying={auth?.phase === "verifying"}
          otherWays={otherWays}
          errorLine={errorLine}
          onSubmitCode={(code) =>
            via.type === "complete"
              ? send(() =>
                  complete({
                    environmentId,
                    input: { instanceId, flowId: flowId!, callbackUrl: code },
                  }),
                )
              : send(() =>
                  respond({
                    environmentId,
                    input: {
                      instanceId,
                      flowId: flowId!,
                      interactionId: via.interactionId,
                      response: { type: "credentials", values: { [via.fields[0]!.name]: code } },
                    },
                  }),
                )
          }
          onSubmitFields={(values) =>
            send(() =>
              respond({
                environmentId,
                input: {
                  instanceId,
                  flowId: flowId!,
                  interactionId: via.type === "respond" ? via.interactionId : "",
                  response: { type: "credentials", values },
                },
              }),
            )
          }
        />
      );
    }
    case "copyCode":
      return (
        <CopyCodeStep
          code={step.code}
          done={done}
          current={current}
          onCopied={() => onMark("copied")}
          otherWays={otherWays}
          error={errorLine}
        />
      );
    case "enterCode":
      return (
        <EnterCodeStep
          host={step.host ?? gt`the sign-in page`}
          url={step.url}
          isCodex={provider.driver === "codex"}
          done={done}
          current={current}
          opened={marks.opened}
          disabled={disabled}
          onOpenPage={openPage}
          copyLink={copyLink}
          otherWays={otherWays}
          error={errorLine}
        />
      );
    case "credentials":
      return (
        <CredentialsStep
          name={name}
          done={done}
          current={current && flowId !== null}
          interactionId={step.interactionId}
          fields={step.fields}
          disabled={disabled}
          otherWays={otherWays}
          errorLine={errorLine}
          onSubmit={(values) =>
            send(() =>
              respond({
                environmentId,
                input: {
                  instanceId,
                  flowId: flowId!,
                  interactionId: step.interactionId,
                  response: { type: "credentials", values },
                },
              }),
            )
          }
        />
      );
    case "plaintextStorage":
      return (
        <PlaintextStorageStep
          name={name}
          environmentLabel={environmentLabel}
          done={done}
          current={current && flowId !== null}
          disabled={disabled}
          errorLine={errorLine}
          onChoose={(allow) =>
            void send(() =>
              respond({
                environmentId,
                input: {
                  instanceId,
                  flowId: flowId!,
                  interactionId: step.interactionId,
                  response: { type: "plaintextStorage", allow },
                },
              }),
            )
          }
        />
      );
  }
}
