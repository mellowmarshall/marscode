import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type * as Atom from "effect/reactivity/Atom";
import { type M, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import {
  enqueueSetup,
  installOutcome,
  isAuthRunning,
  isInstallRunning,
  welcomeSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { waitForQuerySettled } from "../../state/waitForQuerySettled";
import { readProviderAuthCallbackMode } from "../settings/providerSignInRouting";

export type WelcomeSetupPlatform = "darwin" | "linux" | "windows" | "unknown";

export const QUIET = { reportFailure: false, reportDefect: false } as const;
// How long Set up waits for the agent's status to show a finished step before it stops.
const STEP_SETTLE_TIMEOUT_MS = 45_000;

/**
 * Stops what a stopped start began, unless the agent's current start holds the same id: the
 * server gives a running install or sign-in to a second start too. Reads the holder again after
 * each wait, since a newer start can take over meanwhile.
 */
async function stopUnlessHeld(
  holder: () => Promise<string | null> | undefined,
  id: string,
  stop: () => unknown,
) {
  for (let held = holder(); held !== undefined;) {
    if ((await held) === id) return;
    const latest = holder();
    if (latest === held) break;
    held = latest;
  }
  stop();
}

export function commandFailureMessage(result: AtomCommandResult<unknown, unknown>, m: M) {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error ? (thrownErrorMessage(cause, m) ?? cause.message) : null;
}

/**
 * Runs Set up for the Welcome page's agents. Set up queues agents and installs each one at once;
 * the page opens the first queued agent that still needs work, and its sign-in starts once its
 * sign-in step is current. Reads the latest status from the registry, because a step can finish
 * minutes after the click that asked for it.
 */
export function useWelcomeSetup({
  environmentId,
  setupModeLocked,
  turnOn,
  finished,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly setupModeLocked: (provider: ServerProvider) => boolean;
  readonly turnOn: (provider: ServerProvider) => Promise<boolean>;
  // Whether the agent's setup is done, which drops it from the queue.
  readonly finished: (instanceId: ProviderInstanceId) => boolean;
  readonly onCancel: (instanceId: ProviderInstanceId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, QUIET);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, QUIET);
  const startAuth = useAtomCommand(serverEnvironment.startProviderAuth, QUIET);
  const cancelAuth = useAtomCommand(serverEnvironment.cancelProviderAuth, QUIET);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, QUIET);
  const [queue, setQueue] = useState<ReadonlyArray<ProviderInstanceId>>([]);
  // A finished agent leaves the queue, so a later status change offers Set up instead of reopening it.
  if (queue.some(finished)) setQueue(queue.filter((id) => !finished(id)));
  const [preparing, setPreparing] = useState<ReadonlySet<ProviderInstanceId>>(() => new Set());
  const [startingSignIn, setStartingSignIn] = useState<ReadonlySet<ProviderInstanceId>>(
    () => new Set(),
  );
  const [signInErrors, setSignInErrors] = useState<ReadonlyMap<ProviderInstanceId, string>>(
    () => new Map(),
  );
  // What each agent's latest install start returned, and why one could not start. Every instance
  // of a driver shares one install stream, so rows show only the install started here.
  const [installs, setInstalls] = useState<ReadonlyMap<ProviderInstanceId, ProviderInstallState>>(
    () => new Map(),
  );
  const [installErrors, setInstallErrors] = useState<ReadonlyMap<ProviderInstanceId, string>>(
    () => new Map(),
  );
  // Each agent's running Set up, which Cancel and the page closing stop.
  const controllersRef = useRef(new Map<ProviderInstanceId, AbortController>());
  // The agents whose sign-in already started for this Set up, or went to a terminal, so it starts
  // once by itself.
  const signInBegunRef = useRef(new Set<ProviderInstanceId>());
  // Counts each agent's stopped sign-ins, so work that resumes after one stops does not go on.
  const attemptsRef = useRef(new Map<ProviderInstanceId, number>());
  // The flow and operation ids each agent's current sign-in and install starts return.
  const heldFlowsRef = useRef(new Map<ProviderInstanceId, Promise<string | null>>());
  const heldInstallsRef = useRef(new Map<ProviderInstanceId, Promise<string | null>>());
  // Set once the page unmounts, so no sign-in starts on its behalf afterwards.
  const closedRef = useRef(false);
  // The sign-in method the user picked under Other ways to sign in.
  const [methods, setMethods] = useState<ReadonlyMap<ProviderInstanceId, string>>(() => new Map());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the waits on server state when the page unmounts
  useEffect(() => {
    const controllers = controllersRef.current;
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      for (const controller of controllers.values()) controller.abort();
    };
  }, []);

  const attemptOf = (instanceId: ProviderInstanceId) => attemptsRef.current.get(instanceId) ?? 0;

  const withId = <V>(set: ReadonlySet<V>, id: V, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };
  const withEntry = <V>(
    map: ReadonlyMap<ProviderInstanceId, V>,
    id: ProviderInstanceId,
    value: V | undefined,
  ) => {
    const next = new Map(map);
    if (value === undefined) next.delete(id);
    else next.set(id, value);
    return next;
  };

  const authAtom = (instanceId: ProviderInstanceId) =>
    serverEnvironment.providerAuthState({ environmentId, input: { instanceId } });
  const installAtom = (instanceId: ProviderInstanceId) =>
    serverEnvironment.providerInstallState({ environmentId, input: { instanceId } });
  const readAuth = (instanceId: ProviderInstanceId) => {
    const result = appAtomRegistry.get(authAtom(instanceId));
    return result._tag === "Success" ? result.value : null;
  };

  const read = (instanceId: ProviderInstanceId) => {
    const provider = appAtomRegistry
      .get(serverEnvironment.providersValueAtom(environmentId))
      ?.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) return null;
    const settings = appAtomRegistry.get(
      serverEnvironment.configValueAtom(environmentId),
    )?.settings;
    return { provider, step: welcomeSetupStep(provider, settings, setupModeLocked(provider)) };
  };

  // Resolves with the agent's status once `done` holds, or null when the wait is stopped.
  const waitFor = (
    instanceId: ProviderInstanceId,
    done: (snapshot: NonNullable<ReturnType<typeof read>>) => boolean,
    signal: AbortSignal,
  ) =>
    new Promise<ReturnType<typeof read>>((resolve) => {
      let finished = false;
      const unsubscribes: Array<() => void> = [];
      const finish = (snapshot: ReturnType<typeof read>) => {
        if (finished) return;
        finished = true;
        for (const unsubscribe of unsubscribes) unsubscribe();
        signal.removeEventListener("abort", onAbort);
        resolve(snapshot);
      };
      const onAbort = () => finish(null);
      const check = () => {
        const snapshot = read(instanceId);
        if (snapshot !== null && done(snapshot)) finish(snapshot);
      };
      if (signal.aborted) return finish(null);
      signal.addEventListener("abort", onAbort);
      const atoms: ReadonlyArray<Atom.Atom<unknown>> = [
        serverEnvironment.providersValueAtom(environmentId),
        serverEnvironment.configValueAtom(environmentId),
      ];
      for (const atom of atoms) unsubscribes.push(appAtomRegistry.subscribe(atom, check));
      check();
    });

  const install = async (provider: ServerProvider, signal: AbortSignal) => {
    const instanceId = provider.instanceId;
    const request = startInstall({ environmentId, input: { instanceId } });
    const runningId = (result: Awaited<typeof request>) =>
      result._tag === "Success" && isInstallRunning(result.value) ? result.value.operationId : null;
    heldInstallsRef.current.set(instanceId, request.then(runningId));
    setInstalls((current) => withEntry(current, instanceId, undefined));
    setInstallErrors((current) => withEntry(current, instanceId, undefined));
    const result = await request;
    // Cancel stops what this start began once it answers.
    if (signal.aborted) return false;
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        const message = commandFailureMessage(result, m) ?? gt`Could not install.`;
        setInstallErrors((current) => withEntry(current, instanceId, message));
      }
      return false;
    }
    setInstalls((current) => withEntry(current, instanceId, result.value));
    let seen = false;
    // Start can answer with a finished state, when there was nothing to run.
    const outcome = !isInstallRunning(result.value)
      ? installOutcome(result.value, null)
      : await waitForQuerySettled({
          registry: appAtomRegistry,
          atom: installAtom(instanceId),
          settle: (current) => {
            if (current?.operationId === result.value.operationId) {
              seen = true;
              return installOutcome(result.value, current);
            }
            // Antigravity's stream goes back to its managed runtime once this operation ends, so the
            // end itself can be missed. The agent's status then says if the CLI is there.
            return seen ? true : undefined;
          },
          signal,
        });
    // A finished install leaves the row to the agent's status; a failed one keeps its message.
    if (outcome === true) setInstalls((current) => withEntry(current, instanceId, undefined));
    return outcome === true;
  };

  // Turns the agent on and installs it. The step list shows how far it got.
  const prepare = async (instanceId: ProviderInstanceId, signal: AbortSignal) => {
    let snapshot = await waitFor(instanceId, ({ step }) => step !== "wait", signal);
    // Each pass takes one step; a step the status does not move past in time ends the run.
    for (let pass = 0; snapshot !== null && pass < 4; pass += 1) {
      const { provider, step } = snapshot;
      if (step === "turnOn") {
        if (!(await turnOn(provider))) return;
      } else if (step === "install") {
        // The server picks an install stream when it is subscribed, and Set up can have moved
        // Codex from its ChatGPT account installer to the CLI's since then.
        appAtomRegistry.refresh(installAtom(instanceId));
        if (!(await install(provider, signal))) return;
        void refreshProviders({ environmentId, input: { instanceId } });
      } else {
        return;
      }
      // The first status after a step can still be the old one, so wait for the step to change.
      snapshot = await waitFor(
        instanceId,
        (next) => next.step !== "wait" && next.step !== step,
        AbortSignal.any([signal, AbortSignal.timeout(STEP_SETTLE_TIMEOUT_MS)]),
      );
    }
  };

  const runPrepare = (instanceId: ProviderInstanceId) => {
    if (controllersRef.current.has(instanceId)) return;
    const controller = new AbortController();
    controllersRef.current.set(instanceId, controller);
    setPreparing((current) => withId(current, instanceId, true));
    void prepare(instanceId, controller.signal)
      .catch(() => undefined)
      .then(() => {
        if (controllersRef.current.get(instanceId) === controller) {
          controllersRef.current.delete(instanceId);
        }
        if (!controller.signal.aborted) {
          setPreparing((current) => withId(current, instanceId, false));
        }
      });
  };

  /** Queues agents in the order given and starts their installs at once. */
  const start = (instanceIds: ReadonlyArray<ProviderInstanceId>) => {
    // An agent already queued keeps its Set up, including a sign-in handed to a terminal.
    for (const id of instanceIds) if (!queue.includes(id)) signInBegunRef.current.delete(id);
    setQueue((current) => enqueueSetup(current, instanceIds));
    for (const id of instanceIds) runPrepare(id);
  };

  /** Tries the install again after it failed or stopped. */
  const retryInstall = (instanceId: ProviderInstanceId) => runPrepare(instanceId);

  const startSignIn = async (provider: ServerProvider, methodId: string | undefined) => {
    const instanceId = provider.instanceId;
    setStartingSignIn((current) => withId(current, instanceId, true));
    setSignInErrors((current) => withEntry(current, instanceId, undefined));
    const attempt = attemptOf(instanceId);
    const request = startAuth({
      environmentId,
      input: {
        instanceId,
        callbackMode: readProviderAuthCallbackMode(environmentId),
        ...(methodId ? { methodId } : {}),
      },
    });
    const runningId = (result: Awaited<typeof request>) =>
      result._tag === "Success" && isAuthRunning(result.value) ? result.value.flowId : null;
    heldFlowsRef.current.set(instanceId, request.then(runningId));
    const result = await request;
    setStartingSignIn((current) => withId(current, instanceId, false));
    if (attemptOf(instanceId) !== attempt) {
      // The stop could not see this flow while it was starting, so stop it now.
      const flowId = runningId(result);
      if (flowId !== null) {
        void stopUnlessHeld(
          () => heldFlowsRef.current.get(instanceId),
          flowId,
          () => cancelAuth({ environmentId, input: { instanceId, flowId } }),
        );
      }
      return;
    }
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const message =
      commandFailureMessage(result, m) ??
      gt`Could not start sign-in to ${{ agent: agentName(provider) }}.`;
    setSignInErrors((current) => withEntry(current, instanceId, message));
  };

  /** Starts the sign-in once per Set up, when its step becomes current. */
  const beginSignIn = (provider: ServerProvider) => {
    if (signInBegunRef.current.has(provider.instanceId)) return;
    signInBegunRef.current.add(provider.instanceId);
    void startSignIn(provider, methods.get(provider.instanceId));
  };

  // Resolves with why the running sign-in did not stop, or null once nothing runs.
  const cancelRunningSignIn = async (instanceId: ProviderInstanceId) => {
    attemptsRef.current.set(instanceId, attemptOf(instanceId) + 1);
    heldFlowsRef.current.delete(instanceId);
    const state = readAuth(instanceId);
    if (state === null || !isAuthRunning(state) || !state.flowId) return null;
    const result = await cancelAuth({ environmentId, input: { instanceId, flowId: state.flowId } });
    return result._tag === "Success" || isAtomCommandInterrupted(result)
      ? null
      : (commandFailureMessage(result, m) ?? gt`Could not sign in. Try again.`);
  };

  // Resolves true once nothing runs in the app and the agent is still open; a failure shows on the row.
  const stopRunningSignIn = async (instanceId: ProviderInstanceId) => {
    const stopping = cancelRunningSignIn(instanceId);
    const attempt = attemptOf(instanceId);
    const failure = await stopping;
    // Cancel or leaving the page can close the agent while the old sign-in stops.
    if (closedRef.current || attempt !== attemptOf(instanceId)) return false;
    if (failure !== null) {
      setSignInErrors((current) => withEntry(current, instanceId, failure));
      return false;
    }
    return true;
  };

  /** Restarts the sign-in with another method, such as an API key instead of the browser. */
  const switchMethod = async (provider: ServerProvider, methodId: string) => {
    const instanceId = provider.instanceId;
    // A sign-in that still runs would only be returned by a new start.
    if (!(await stopRunningSignIn(instanceId))) return;
    setMethods((current) => new Map(current).set(instanceId, methodId));
    await startSignIn(provider, methodId);
  };

  /** Stops the agent's install or sign-in and closes it, which opens the next queued agent. */
  const cancel = (instanceId: ProviderInstanceId) => {
    controllersRef.current.get(instanceId)?.abort();
    controllersRef.current.delete(instanceId);
    setPreparing((current) => withId(current, instanceId, false));
    setQueue((current) => current.filter((id) => id !== instanceId));
    // Only the install this page started: the stream can show another instance's install.
    const held = heldInstallsRef.current.get(instanceId);
    heldInstallsRef.current.delete(instanceId);
    void held?.then((operationId) => {
      if (operationId === null) return;
      return stopUnlessHeld(
        () => heldInstallsRef.current.get(instanceId),
        operationId,
        () => cancelInstall({ environmentId, input: { instanceId, operationId } }),
      );
    });
    void cancelRunningSignIn(instanceId);
    onCancel(instanceId);
  };

  /**
   * Hands the sign-in to a terminal: stops the one in the app, and it does not start again by
   * itself. Resolves true once nothing runs in the app, so the terminal does not start a second login.
   */
  const stopSignIn = (instanceId: ProviderInstanceId) => {
    signInBegunRef.current.add(instanceId);
    return stopRunningSignIn(instanceId);
  };

  return {
    queue,
    preparing,
    startingSignIn,
    signInErrors,
    installs,
    installErrors,
    methods,
    start,
    cancel,
    retryInstall,
    beginSignIn,
    restartSignIn: (provider: ServerProvider) =>
      void startSignIn(provider, methods.get(provider.instanceId)),
    switchMethod: (provider: ServerProvider, methodId: string) =>
      void switchMethod(provider, methodId),
    stopSignIn,
  };
}

export type WelcomeSetup = ReturnType<typeof useWelcomeSetup>;
