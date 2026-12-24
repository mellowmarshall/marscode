import { RegistryContext } from "@effect/atom-react";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as Exit from "effect/Exit";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const { respondSpy, globalEntriesAtom, activeThreadAtom, scopeState } = await vi.hoisted(
  async () => {
    const { Atom } = await import("effect/reactivity");
    return {
      respondSpy: vi.fn(
        async (): Promise<Exit.Exit<undefined>> =>
          ({ _tag: "Success", value: undefined }) as Exit.Exit<undefined>,
      ),
      globalEntriesAtom: Atom.make<
        ReadonlyArray<{
          readonly thread: ScopedThreadRef;
          readonly threadTitle: string;
          readonly approval: PendingApproval;
        }>
      >([]),
      activeThreadAtom: Atom.make<ScopedThreadRef | null>(null),
      scopeState: { canRespond: true },
    };
  },
);

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  },
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 16, left: 0 }),
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({
    title,
    dismissDisabled,
    onClose,
    children,
  }: {
    title: string;
    dismissDisabled?: boolean;
    onClose: () => void;
    children: ReactNode;
  }) => (
    <div
      data-testid="approval-sheet"
      data-title={title}
      data-dismiss-disabled={dismissDisabled ? "true" : "false"}
    >
      <button type="button" data-testid="close-sheet" disabled={dismissDisabled} onClick={onClose}>
        Close
      </button>
      {children}
    </div>
  ),
}));

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [{ environmentId: "env-1" as EnvironmentId, label: "Workstation" }],
  }),
}));

vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
}));

vi.mock("../../state/threads", () => ({
  globalServerApprovalsAtom: globalEntriesAtom,
  threadEnvironment: { respondToApproval: {} },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => respondSpy,
}));

vi.mock("./approvalPermissions", () => ({
  useCanRespondToApproval: () => scopeState.canRespond,
}));

vi.mock("./serverApprovalQueue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./serverApprovalQueue")>();
  return {
    ...actual,
    activeApprovalRouteThreadAtom: activeThreadAtom,
  };
});

import { PendingApprovalQueue } from "./PendingApprovalQueue";
import { ServerApprovalCoordinator } from "./ServerApprovalCoordinator";

function makeApproval(id: string, appName: string): PendingApproval {
  return {
    requestId: id as RuntimeRequestId,
    requestKind: "command",
    createdAt: "2026-12-11T00:00:00.000Z",
    appName,
    detail: `Detail for ${appName}`,
    responseCapability: "live",
    options: [
      { decision: "accept", label: "Approve", tone: "success" },
      { decision: "decline", label: "Deny" },
    ],
  };
}

describe("PendingApprovalQueue UI", () => {
  it("steps between multiple pending approvals and respects scope permission", () => {
    scopeState.canRespond = true;
    const onRespond = vi.fn(async () => undefined);
    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <PendingApprovalQueue
            environmentId={"env-1" as EnvironmentId}
            canOperateThread
            approvals={[
              makeApproval("server-approval:1", "First approval"),
              makeApproval("server-approval:2", "Second approval"),
            ]}
            respondingApprovalId={null}
            onRespond={onRespond}
          />
        </RegistryContext.Provider>,
      );
    });
    try {
      expect(container.textContent).toContain("Approval 1 of 2");
      expect(container.textContent).toContain("First approval");
      const nextBtn = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Next",
      )!;
      act(() => {
        nextBtn.click();
      });
      expect(container.textContent).toContain("Approval 2 of 2");
      expect(container.textContent).toContain("Second approval");
      const approveBtn = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Approve",
      )!;
      act(() => {
        approveBtn.click();
      });
      expect(onRespond).toHaveBeenCalledWith(
        "server-approval:2",
        "accept" as ProviderApprovalDecision,
      );
    } finally {
      act(() => root.unmount());
      registry.dispose();
    }
  });
});

describe("ServerApprovalCoordinator UI", () => {
  it("presents a global sheet for System Approvals, supports direct response, open-thread navigation, minimize to pill, and reopen", async () => {
    scopeState.canRespond = true;
    respondSpy.mockClear();
    const onOpenThread = vi.fn();
    const registry = AtomRegistry.make();
    registry.set(globalEntriesAtom, [
      {
        thread: {
          environmentId: "env-1" as EnvironmentId,
          threadId: "thread:system-approvals" as ThreadId,
        },
        threadTitle: "System Approvals",
        approval: makeApproval("server-approval:dep:1", "Dependency hold"),
      },
    ]);
    registry.set(activeThreadAtom, null);

    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <ServerApprovalCoordinator onOpenThread={onOpenThread} />
        </RegistryContext.Provider>,
      );
    });
    try {
      expect(container.querySelector('[data-testid="approval-sheet"]')).not.toBeNull();
      expect(container.textContent).toContain("Workstation");
      expect(container.textContent).toContain("System Approvals");
      expect(container.textContent).toContain("Dependency hold");

      const approveBtn = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Approve",
      )!;
      await act(async () => {
        approveBtn.click();
      });
      expect(respondSpy).toHaveBeenCalledWith({
        environmentId: "env-1",
        input: {
          threadId: "thread:system-approvals",
          requestId: "server-approval:dep:1",
          decision: "accept",
        },
      });

      const closeBtn = container.querySelector('[data-testid="close-sheet"]') as HTMLButtonElement;
      act(() => {
        closeBtn.click();
      });
      expect(container.querySelector('[data-testid="approval-sheet"]')).toBeNull();
      expect(container.textContent).toContain("1 pending server approval");

      const pillBtn = container.querySelector(
        'button[aria-label="Open pending server approvals"]',
      ) as HTMLButtonElement;
      act(() => {
        pillBtn.click();
      });
      expect(container.querySelector('[data-testid="approval-sheet"]')).not.toBeNull();

      const openThreadBtn = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Open thread",
      )!;
      act(() => {
        openThreadBtn.click();
      });
      expect(onOpenThread).toHaveBeenCalledWith("/threads/env-1/thread%3Asystem-approvals");
    } finally {
      act(() => root.unmount());
      registry.dispose();
    }
  });

  it("reopens on a newly arrived unseen approval, guards double submit, and shows failure alert", async () => {
    scopeState.canRespond = true;
    respondSpy.mockReset();
    let resolveInFlight: ((value: Exit.Exit<undefined>) => void) | null = null;
    respondSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
        }),
    );

    const onOpenThread = vi.fn();
    const registry = AtomRegistry.make();
    const firstEntry = {
      thread: {
        environmentId: "env-1" as EnvironmentId,
        threadId: "thread:system-approvals" as ThreadId,
      },
      threadTitle: "System Approvals",
      approval: makeApproval("server-approval:dep:1", "First guard"),
    };
    const secondEntry = {
      thread: {
        environmentId: "env-1" as EnvironmentId,
        threadId: "thread:system-approvals" as ThreadId,
      },
      threadTitle: "System Approvals",
      approval: makeApproval("server-approval:dep:2", "Second unseen guard"),
    };
    registry.set(globalEntriesAtom, [firstEntry]);
    registry.set(activeThreadAtom, null);

    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <ServerApprovalCoordinator onOpenThread={onOpenThread} />
        </RegistryContext.Provider>,
      );
    });
    try {
      const closeBtn = container.querySelector('[data-testid="close-sheet"]') as HTMLButtonElement;
      act(() => {
        closeBtn.click();
      });
      expect(container.querySelector('[data-testid="approval-sheet"]')).toBeNull();

      act(() => {
        registry.set(globalEntriesAtom, [firstEntry, secondEntry]);
      });
      const sheet = container.querySelector('[data-testid="approval-sheet"]');
      expect(sheet).not.toBeNull();
      expect(container.textContent).toContain("Second unseen guard");
      expect(container.textContent).toContain("Approval 2 of 2");

      const approveBtn = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Approve",
      )!;
      act(() => {
        approveBtn.click();
        approveBtn.click();
      });
      expect(respondSpy).toHaveBeenCalledTimes(1);
      expect(
        container
          .querySelector('[data-testid="approval-sheet"]')
          ?.getAttribute("data-dismiss-disabled"),
      ).toBe("true");
      const nextBtn = [...container.querySelectorAll("button")].find(
        (btn) => btn.textContent === "Next",
      ) as HTMLButtonElement;
      expect(nextBtn.disabled).toBe(true);

      await act(async () => {
        resolveInFlight?.(Exit.die(new Error("Guard broker rejected decision")));
      });
      expect(container.textContent).toContain("Guard broker rejected decision");
    } finally {
      act(() => root.unmount());
      registry.dispose();
    }
  });
});
