import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { welcomeAgentState } from "../../onboarding/welcomePage.logic";
import {
  agentSetupSteps,
  isAuthRunning,
  isInstallRunning,
  NO_SETUP_MARKS,
  ownInstallState,
  type AgentSetupMarks,
  type WelcomeSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import type { WelcomeSetup, WelcomeSetupPlatform } from "./useWelcomeSetup";
import { InstallProgressText, StepItem } from "./WelcomeAgentSetupControls";
import { StepBody } from "./WelcomeAgentSetupStepBody";

type ComputerSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

// Rows share one icon column, so names, checkboxes, and steps line up down the page.
export function RowIcon({ children }: { readonly children: ReactNode }) {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
      {children}
    </span>
  );
}

/** One agent on the Welcome page: icon, name, a detail line, and what sits at the end. */
export function AgentRowLayout({
  provider,
  detail,
  trailing,
  compact = false,
}: {
  readonly provider: ServerProvider;
  readonly detail: ReactNode;
  readonly trailing: ReactNode;
  readonly compact?: boolean;
}) {
  const name = agentName(provider);
  return (
    <div className={cn("flex items-center gap-3", compact ? "min-h-9" : "min-h-10 py-1")}>
      <RowIcon>
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={name}
          iconClassName={compact ? "size-4" : "size-[18px]"}
        />
      </RowIcon>
      <div className="min-w-0 flex-1">
        <span className={cn("block truncate text-sm text-foreground", !compact && "font-medium")}>
          {name}
        </span>
        {detail ? (
          <div className="line-clamp-2 text-xs leading-relaxed break-words text-muted-foreground">
            {detail}
          </div>
        ) : null}
      </div>
      <div className="shrink-0">{trailing}</div>
    </div>
  );
}

export function ReadyMark() {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success-foreground">
      <CheckIcon className="size-3.5" />
      <T context="agent status">Ready</T>
    </span>
  );
}

/**
 * A guided agent's row on the Welcome page. Closed, it is one line with a status and an
 * action. Open, it lists the numbered steps to set the agent up, with one main action on the
 * current step.
 */
export function SetupAgentRow({
  environmentId,
  environmentLabel,
  provider,
  settings,
  phase,
  open,
  waiting,
  primary,
  canSetUp,
  terminalAvailable,
  platform,
  setup,
  onOpenTerminal,
  settingsLink,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly settings: ComputerSettings | null | undefined;
  readonly phase: WelcomeSetupStep;
  readonly open: boolean;
  // Queued behind the open agent.
  readonly waiting: boolean;
  // The first agent to set up gets the filled Set up button.
  readonly primary: boolean;
  readonly canSetUp: boolean;
  // Whether this agent has a terminal command to fall back on.
  readonly terminalAvailable: boolean;
  readonly platform: WelcomeSetupPlatform;
  readonly setup: WelcomeSetup;
  readonly onOpenTerminal: () => void;
  readonly settingsLink: (label: string) => ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(
    provider.setup?.canInstall ? serverEnvironment.providerInstallState(target) : null,
    messages,
  );
  const authQuery = useEnvironmentQuery(
    provider.setup?.canAuthenticate ? serverEnvironment.providerAuthState(target) : null,
    messages,
  );
  const started = setup.installs.get(instanceId);
  const install = started === undefined ? null : ownInstallState(started, installQuery.data);
  const auth = authQuery.data;
  const name = agentName(provider);
  const state = welcomeAgentState(provider, settings);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the server's sign-in flow when its step becomes current, so the vendor's link is ready before the user presses Open
  useEffect(() => {
    if (open && phase === "signIn" && authQuery.isSuccess && !isAuthRunning(auth)) {
      setup.beginSignIn(provider);
    }
  }, [open, phase, authQuery.isSuccess, auth, setup, provider]);

  if (!open) {
    const installing = isInstallRunning(install);
    const installedLine =
      phase === "signIn" || phase === "terminalSignIn"
        ? gt`Installed · up next`
        : gt({ context: "agent setup status" })`Up next`;
    const detail =
      state === "ready" ? (
        provider.auth.label
      ) : installing ? (
        <InstallProgressText install={install} />
      ) : phase === "done" ? (
        (provider.compatibilityAdvisory?.message ??
        provider.unavailableReason ??
        provider.message ??
        null)
      ) : phase === "wait" ? (
        gt`Checking…`
      ) : waiting ? (
        installedLine
      ) : (
        gt`Not set up`
      );
    const trailing =
      state === "ready" ? (
        <ReadyMark />
      ) : waiting ? null : phase === "done" ? (
        settingsLink(
          provider.installed && provider.compatibilityAdvisory?.status === "broken"
            ? gt({ context: "verb, updates an agent CLI" })`Update`
            : gt`Details`,
        )
      ) : phase === "wait" ? null : (
        <Button
          size="xs"
          variant={primary ? "default" : "outline"}
          aria-label={gt`Set up ${{ agent: name }}`}
          disabled={!canSetUp}
          onClick={() => setup.start([instanceId])}
        >
          <T>Set up</T>
        </Button>
      );
    return <AgentRowLayout provider={provider} detail={detail} trailing={trailing} />;
  }

  return (
    <OpenAgentSetup
      key={auth?.flowId ?? "no-flow"}
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      provider={provider}
      phase={phase}
      install={install}
      auth={auth}
      // Only a sign-in state that never loaded blocks the step; a later failure keeps its last state.
      authError={auth === null ? authQuery.error : null}
      onRetryAuth={authQuery.refresh}
      canSetUp={canSetUp}
      terminalAvailable={terminalAvailable}
      platform={platform}
      setup={setup}
      onOpenTerminal={onOpenTerminal}
    />
  );
}

// Keyed by the sign-in flow, so what the user did on one sign-in never carries to the next.
function OpenAgentSetup({
  environmentId,
  environmentLabel,
  provider,
  phase,
  install,
  auth,
  authError,
  onRetryAuth,
  canSetUp,
  terminalAvailable,
  platform,
  setup,
  onOpenTerminal,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly phase: WelcomeSetupStep;
  readonly install: ProviderInstallState | null;
  readonly auth: ProviderAuthState | null;
  readonly authError: string | null;
  readonly onRetryAuth: () => void;
  readonly canSetUp: boolean;
  readonly terminalAvailable: boolean;
  readonly platform: WelcomeSetupPlatform;
  readonly setup: WelcomeSetup;
  readonly onOpenTerminal: () => void;
}) {
  const gt = useGT();
  const instanceId = provider.instanceId;
  const name = agentName(provider);
  const [marks, setMarks] = useState<AgentSetupMarks>(NO_SETUP_MARKS);
  const { steps, current } = agentSetupSteps({
    phase,
    auth,
    marks,
    canAuthenticate: provider.setup?.canAuthenticate === true,
  });
  const shown = Math.min(current, steps.length - 1);
  return (
    <div>
      <AgentRowLayout
        provider={provider}
        detail={
          <span className="inline-flex items-center gap-2">
            {gt`Step ${{ step: shown + 1 }} of ${{ total: steps.length }}`}
            <span className="inline-flex gap-0.5" aria-hidden>
              {steps.map((step, index) => (
                <span
                  key={step.kind}
                  className={cn(
                    "h-0.5 w-4 rounded-full",
                    index < current
                      ? "bg-success"
                      : index === current
                        ? "bg-foreground"
                        : "bg-border",
                  )}
                />
              ))}
            </span>
          </span>
        }
        trailing={
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Cancel setup: ${{ agent: name }}`}
            onClick={() => setup.cancel(instanceId)}
          >
            <T>Cancel</T>
          </Button>
        }
      />
      <ol className="mb-3 ml-8 grid gap-3 pt-1">
        {steps.map((step, index) => (
          <StepItem
            key={step.kind}
            number={index + 1}
            status={index < current ? "done" : index === current ? "current" : "todo"}
          >
            <StepBody
              step={step}
              status={index < current ? "done" : index === current ? "current" : "todo"}
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              provider={provider}
              install={install}
              auth={auth}
              authError={authError}
              onRetryAuth={onRetryAuth}
              marks={marks}
              onMark={(mark) => setMarks((currentMarks) => ({ ...currentMarks, [mark]: true }))}
              canSetUp={canSetUp}
              terminalAvailable={terminalAvailable}
              platform={platform}
              setup={setup}
              onOpenTerminal={onOpenTerminal}
            />
          </StepItem>
        ))}
      </ol>
    </div>
  );
}
