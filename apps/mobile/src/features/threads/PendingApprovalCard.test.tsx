import { EnvironmentId, type RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: ({ children }: { children: ReactNode }) => (
    <div data-testid="scroll-view">{children}</div>
  ),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    className,
  }: {
    children: ReactNode;
    className?: string;
    selectable?: boolean;
  }) => <span data-class={className}>{children}</span>,
}));

vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    tone,
    disabled,
    accessibilityHint,
    onPress,
  }: {
    label: string;
    tone?: string;
    disabled?: boolean;
    accessibilityHint?: string;
    onPress: () => void;
  }) => (
    <button
      type="button"
      data-tone={tone}
      data-hint={accessibilityHint}
      disabled={disabled}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));

vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
}));

import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { PendingApprovalCard, resolveApprovalOptionButtonTone } from "./PendingApprovalCard";

function renderCard(props: Parameters<typeof PendingApprovalCard>[0]) {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(<PendingApprovalCard {...props} />);
  });
  return {
    container,
    unmount: () => act(() => root.unmount()),
  };
}

describe("PendingApprovalCard", () => {
  it("renders protected-diff server approval in a bounded monospace scroll view with per-option tooltips, warnings, and warning button tone", () => {
    const onRespond = vi.fn(async () => undefined);
    const approval: PendingApproval = {
      requestId: "server-approval:protected-diff:1" as RuntimeRequestId,
      requestKind: "command",
      createdAt: "2026-12-11T00:00:00.000Z",
      appName: "Protected diff review",
      detail: "scripts/ship/release-sync.ts\n+12 -3\npackages/host-guards/src/hook.ts\n+4 -1",
      reason: "Changes modify protected ship declaration files.",
      responseCapability: "live",
      options: [
        {
          decision: "accept",
          label: "Approve diff",
          tone: "success",
          tooltip: "Allows this exact commit digest to resume in ship-queue.",
        },
        {
          decision: "acceptForSession",
          label: "Defer (24h)",
          tone: "warning",
          tooltip: "Postpones enforcement for 24 hours.",
          warning: "Deferral bypasses the protected-diff gate temporarily.",
        },
        {
          decision: "decline",
          label: "Deny",
          warning: "Cancels the pending ship-queue job.",
        },
      ],
    };

    const view = renderCard({
      environmentId: EnvironmentId.make("env-1"),
      canOperateThread: true,
      approval,
      respondingApprovalId: null,
      onRespond,
    });
    try {
      expect(view.container.textContent).toContain("SERVER APPROVAL NEEDED");
      expect(view.container.textContent).toContain("Protected diff review");
      const scrollBox = view.container.querySelector('[data-testid="scroll-view"]');
      expect(scrollBox).not.toBeNull();
      expect(scrollBox?.textContent).toContain("scripts/ship/release-sync.ts");
      expect(scrollBox?.querySelector("span")?.getAttribute("data-class")).toContain("font-mono");

      expect(view.container.textContent).toContain(
        "Allows this exact commit digest to resume in ship-queue.",
      );
      expect(view.container.textContent).toContain("Postpones enforcement for 24 hours.");
      expect(view.container.textContent).toContain(
        "Deferral bypasses the protected-diff gate temporarily.",
      );
      expect(view.container.textContent).toContain("Cancels the pending ship-queue job.");

      const buttons = [...view.container.querySelectorAll("button")];
      expect(buttons.map((btn) => [btn.textContent, btn.getAttribute("data-tone")])).toEqual([
        ["Approve diff", "primary"],
        ["Defer (24h)", "warning"],
        ["Deny", "danger"],
      ]);
      expect(buttons[1]?.getAttribute("data-hint")).toContain("Deferral bypasses");

      act(() => {
        buttons[1]?.click();
      });
      expect(onRespond).toHaveBeenCalledWith(
        "server-approval:protected-diff:1",
        "acceptForSession" as ProviderApprovalDecision,
      );
    } finally {
      view.unmount();
    }
  });

  it("disables actions and shows server-approval permission copy when connection lacks scopes", () => {
    const approval: PendingApproval = {
      requestId: "server-approval:deploy:42" as RuntimeRequestId,
      requestKind: "command",
      createdAt: "2026-12-11T00:00:00.000Z",
      appName: "Deploy approval",
      detail: "Deploy release to staging",
      responseCapability: "live",
      options: [
        { decision: "accept", label: "Deploy", tone: "success" },
        { decision: "decline", label: "Skip", tone: "muted" },
      ],
    };

    const view = renderCard({
      environmentId: EnvironmentId.make("env-1"),
      canOperateThread: false,
      approval,
      respondingApprovalId: null,
      onRespond: vi.fn(async () => undefined),
    });
    try {
      const buttons = [...view.container.querySelectorAll("button")];
      expect(buttons.every((btn) => btn.disabled)).toBe(true);
      expect(view.container.textContent).toContain(
        "This connection lacks permission to respond to server approvals.",
      );
    } finally {
      view.unmount();
    }
  });

  it("maps option tones distinctly between warning, success, info, muted, and decline", () => {
    expect(resolveApprovalOptionButtonTone({ decision: "accept", tone: "success" })).toBe(
      "primary",
    );
    expect(resolveApprovalOptionButtonTone({ decision: "acceptForSession", tone: "warning" })).toBe(
      "warning",
    );
    expect(resolveApprovalOptionButtonTone({ decision: "accept", tone: "info" })).toBe("secondary");
    expect(resolveApprovalOptionButtonTone({ decision: "decline", tone: "muted" })).toBe(
      "secondary",
    );
    expect(resolveApprovalOptionButtonTone({ decision: "decline" })).toBe("danger");
  });
});
