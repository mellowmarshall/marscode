import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const fetchSpy = vi.fn();

type MockEnv = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: "connected" | "disconnected" };
};

let mockSelectedEnvironment: MockEnv | null = {
  environmentId: EnvironmentId.make("env-local"),
  label: "Local host",
  connection: { phase: "connected" },
};
let mockCapabilities: {
  readonly capabilities: { readonly canApproveGuards?: boolean } | null;
  readonly checked: boolean;
  readonly unsupported: boolean;
} = {
  capabilities: { canApproveGuards: true },
  checked: true,
  unsupported: false,
};

vi.mock("./devtoolsClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsClient")>();
  return {
    ...actual,
    fetchDevtoolsJson: (...args: unknown[]) => fetchSpy(...args),
  };
});

vi.mock("../components/settings/SettingsScopeContext", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../components/settings/SettingsScopeContext")>();
  return {
    ...actual,
    useSettingsScope: () => ({
      environment: mockSelectedEnvironment,
      connectedEnvironments:
        mockSelectedEnvironment?.connection.phase === "connected" ? [mockSelectedEnvironment] : [],
      target: mockSelectedEnvironment
        ? { kind: "environment" as const, environmentId: mockSelectedEnvironment.environmentId }
        : { kind: "all" as const },
    }),
  };
});

vi.mock("./devtoolsStreams", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsStreams")>();
  return {
    ...actual,
    useSharedCapabilities: () => mockCapabilities,
  };
});

vi.mock("../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => EnvironmentId.make("env-local"),
  };
});

import "~/index.css";
import { act, fakeTimers, render } from "../../test/render";
import { TooltipProvider } from "../components/ui/tooltip";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { closeFleetConsole, setActiveGrantsForEnv, useDevtoolsSelector } from "./devtoolsStore";
import { FleetExceptionsTab } from "./FleetExceptionsTab";
import { FleetGuardAuditTab } from "./FleetGuardAuditTab";
import {
  _resetGuardAuditCachesForTests,
  invalidateGuardAuditCache,
  useGuardAuditSummary,
} from "./guardAuditCache";
import { FALLBACK_PLAYBOOK_SECTIONS } from "./guardAuditTypes";
import { SecuritySettingsPanel } from "./SecuritySettingsPanel";
import { ThreadGrantKeyBadge } from "./ThreadGrantKeyBadge";

const ENV = EnvironmentId.make("env-local");

function resetTestState(): void {
  fetchSpy.mockReset();
  _resetGuardAuditCachesForTests();
  closeFleetConsole();
  setActiveGrantsForEnv(ENV, []);
  setActiveGrantsForEnv(EnvironmentId.make("env-remote"), []);
  mockSelectedEnvironment = {
    environmentId: ENV,
    label: "Local host",
    connection: { phase: "connected" },
  };
  mockCapabilities = {
    capabilities: { canApproveGuards: true },
    checked: true,
    unsupported: false,
  };
}

describe("FleetGuardAuditTab and SecuritySettingsPanel", () => {
  it("renders stats badges and filters broker, override, and refusal entries in FleetGuardAuditTab", async () => {
    resetTestState();
    fetchSpy.mockImplementation((_env: string, subPath: string) => {
      if (subPath === "/guards/audit") {
        return Promise.resolve({
          ok: true,
          status: 200,
          data: {
            entries: [
              {
                ts: "2026-11-28T10:15:00.000Z",
                eventType: "refusal",
                source: "refusals",
                guard: "argv",
                summary: "blocked secret curl",
                command: ["curl", "[REDACTED]"],
                thread_id: "thread-refusal-1",
              },
              {
                ts: "2026-11-28T10:10:00.000Z",
                eventType: "override",
                source: "overrides",
                guard: "git-guard",
                reason: "owner force push override",
                command: ["git", "push", "--force"],
                thread_id: "thread-override-1",
              },
              {
                ts: "2026-11-28T10:05:00.000Z",
                eventType: "approved",
                source: "t3-broker",
                guard: "protected-paths",
                summary: "Approved workflow change",
                thread_id: "thread-approve-1",
              },
            ],
            stats: {
              total: 3,
              approvals: 1,
              denials: 0,
              overrides: 1,
              refusals: 1,
              revocations: 0,
              activeGrants: 2,
              last24h: 3,
              byGuard: [
                { guard: "argv", count: 1 },
                { guard: "git-guard", count: 1 },
              ],
            },
          },
        });
      }
      return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
    });

    await using _screen = await render(<FleetGuardAuditTab environmentId={ENV} />);

    // Stats badges render accurately
    await expect.element(page.getByText("blocked secret curl")).toBeVisible();
    await expect.element(page.getByText("owner force push override")).toBeVisible();
    await expect.element(page.getByText("Approved workflow change")).toBeVisible();
    await expect
      .element(page.getByText(formatDayAwareTimestamp("2026-11-28T10:15:00.000Z", "locale")))
      .toBeVisible();
    await expect.element(page.getByText("2026-11-28T10:15:00.000Z")).not.toBeInTheDocument();
    await expect.element(page.getByText("3 in 24h")).toBeVisible();
    await expect.element(page.getByRole("button", { name: /Refusals\s*1/ })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /Overrides\s*1/ })).toBeVisible();
    await expect.element(page.getByRole("button", { name: /Approvals\s*1/ })).toBeVisible();

    // Filter to Refusals only
    await userEvent.click(
      page.getByRole("group", { name: "Filter audit events by type" }).getByRole("button", {
        name: "Refusals",
      }),
    );
    await expect.element(page.getByText("blocked secret curl")).toBeVisible();
    await expect.element(page.getByText("owner force push override")).not.toBeInTheDocument();

    // Reset to All and search by guard/reason
    await userEvent.click(
      page.getByRole("group", { name: "Filter audit events by type" }).getByRole("button", {
        name: "All",
      }),
    );
    const searchInput = page.getByLabelText("Search guard audit events");
    await userEvent.fill(searchInput, "git-guard");
    await expect.element(page.getByText("owner force push override")).toBeVisible();
    await expect.element(page.getByText("blocked secret curl")).not.toBeInTheDocument();
  });

  it("omits audit log from SecuritySettingsPanel and toggles repo/section exceptions via POST /guards/exceptions", async () => {
    resetTestState();
    const postCalls: Array<Record<string, unknown>> = [];
    let currentRepos: Record<string, { guards?: string; playbook?: Record<string, string> }> = {
      marscode: {
        playbook: {
          size: "waived",
          "9/Repo evidence": "waived",
        },
      },
    };

    fetchSpy.mockImplementation(
      (_env: string, subPath: string, options?: { method?: string; body?: unknown }) => {
        if (subPath === "/guards/grants") {
          return Promise.resolve({ ok: true, status: 200, data: { grants: [] } });
        }
        if (subPath === "/guards/exceptions" && (!options?.method || options.method === "GET")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            data: {
              path: "/home/dev/.local/lib/exceptions.json",
              entries: { repos: currentRepos },
              waivers: [],
              sections: FALLBACK_PLAYBOOK_SECTIONS,
              knownRepos: ["marscode", "other-repo"],
            },
          });
        }
        if (subPath === "/guards/exceptions" && options?.method === "POST") {
          const body = (options.body ?? {}) as {
            repo: string;
            scope: "guards" | "playbook";
            key: string;
            enabled: boolean;
          };
          postCalls.push(body);
          const next = structuredClone(currentRepos);
          const entry = (next[body.repo] ??= {});
          if (body.scope === "guards") {
            if (body.enabled) entry.guards = "exempt";
            else delete entry.guards;
          } else {
            const pb = (entry.playbook ??= {});
            if (body.enabled) pb[body.key] = "waived";
            else delete pb[body.key];
            if (Object.keys(pb).length === 0) delete entry.playbook;
          }
          if (!entry.guards && !entry.playbook) delete next[body.repo];
          currentRepos = next;
          return Promise.resolve({
            ok: true,
            status: 200,
            data: {
              ok: true,
              path: "/home/dev/.local/lib/exceptions.json",
              entries: { repos: currentRepos },
              waivers: [],
              sections: FALLBACK_PLAYBOOK_SECTIONS,
              knownRepos: ["marscode", "other-repo"],
            },
          });
        }
        return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
      },
    );

    await using _screen = await render(<SecuritySettingsPanel />);

    // Audit log section is removed and /guards/audit is never fetched
    await expect.element(page.getByText("Policy exceptions")).toBeVisible();
    await expect.element(page.getByText("Approval & override audit log")).not.toBeInTheDocument();
    expect(fetchSpy.mock.calls.some((call) => String(call[1]).startsWith("/guards/audit"))).toBe(
      false,
    );

    // Existing repo marscode is expanded and shows switches (ON = enforced, OFF = waived/exempt)
    const guardsSwitch = page.getByRole("switch", { name: "Enforce host guards for marscode" });
    await expect.element(guardsSwitch).toBeVisible();
    await expect.element(guardsSwitch).toHaveAttribute("aria-checked", "true");

    const sizeSwitch = page.getByRole("switch", { name: "Enforce size for marscode" });
    await expect.element(sizeSwitch).toHaveAttribute("aria-checked", "false");

    const ruleSwitch = page.getByRole("switch", { name: "Enforce 9/Repo evidence for marscode" });
    await expect.element(ruleSwitch).toHaveAttribute("aria-checked", "false");

    // Toggle guards OFF -> records guards exemption
    await userEvent.click(guardsSwitch);
    await expect.element(guardsSwitch).toHaveAttribute("aria-checked", "false");
    expect(postCalls[0]).toEqual({
      repo: "marscode",
      scope: "guards",
      key: "guards",
      enabled: true,
    });

    // Toggle rule-level waiver back ON -> removes waiver
    await userEvent.click(ruleSwitch);
    await expect.element(ruleSwitch).not.toBeInTheDocument();
    expect(postCalls[1]).toEqual({
      repo: "marscode",
      scope: "playbook",
      key: "9/Repo evidence",
      enabled: false,
    });

    // Add a new repo and toggle ci & dependencies OFF to waive them
    const addInput = page.getByLabelText("Add repository for policy exceptions");
    await userEvent.fill(addInput, "new-service");
    await userEvent.click(page.getByRole("button", { name: "Add repo" }));
    const newRepoCiSwitch = page.getByRole("switch", { name: "Enforce ci for new-service" });
    await expect.element(newRepoCiSwitch).toBeVisible();
    await expect.element(newRepoCiSwitch).toHaveAttribute("aria-checked", "true");
    await userEvent.click(newRepoCiSwitch);
    expect(postCalls[2]).toEqual({
      repo: "new-service",
      scope: "playbook",
      key: "ci",
      enabled: true,
    });

    const newRepoDepsSwitch = page.getByRole("switch", {
      name: "Enforce Renovate dependency gate for new-service",
    });
    await expect.element(newRepoDepsSwitch).toHaveAttribute("aria-checked", "true");
    await userEvent.click(newRepoDepsSwitch);
    expect(postCalls[3]).toEqual({
      repo: "new-service",
      scope: "dependencies",
      key: "dependencies",
      enabled: true,
    });
  });

  it("reflects numeric/alias/wildcard waivers, requires confirm for wildcard guards, and survives POST rejection", async () => {
    resetTestState();
    const postCalls: Array<Record<string, unknown>> = [];
    let rejectNextPost = false;

    fetchSpy.mockImplementation(
      (_env: string, subPath: string, options?: { method?: string; body?: unknown }) => {
        if (subPath === "/guards/grants") {
          return Promise.resolve({ ok: true, status: 200, data: { grants: [] } });
        }
        if (subPath === "/guards/exceptions" && (!options?.method || options.method === "GET")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            data: {
              path: "/home/dev/.local/lib/exceptions.json",
              entries: {
                repos: {
                  "*": { playbook: { "*": "waived" } },
                  "legacy-num": { playbook: { "3": "legacy numeric", "ci-standards": "alias" } },
                },
              },
              waivers: [],
              sections: FALLBACK_PLAYBOOK_SECTIONS,
              knownRepos: ["*", "legacy-num"],
            },
          });
        }
        if (subPath === "/guards/exceptions" && options?.method === "POST") {
          if (rejectNextPost) {
            rejectNextPost = false;
            return Promise.reject(new Error("network down"));
          }
          postCalls.push((options.body ?? {}) as Record<string, unknown>);
          return Promise.resolve({
            ok: true,
            status: 200,
            data: {
              ok: true,
              path: "/home/dev/.local/lib/exceptions.json",
              entries: {
                repos: {
                  "*": { guards: "exempt", playbook: { "*": "waived" } },
                  "legacy-num": { playbook: { "3": "legacy numeric", "ci-standards": "alias" } },
                },
              },
              waivers: [],
              sections: FALLBACK_PLAYBOOK_SECTIONS,
              knownRepos: ["*", "legacy-num"],
            },
          });
        }
        return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
      },
    );

    await using _screen = await render(<SecuritySettingsPanel />);

    // Numeric "3" and alias "ci-standards" show canonical size & ci switches as OFF (waived).
    const legacySize = page.getByRole("switch", { name: "Enforce size for legacy-num" });
    const legacyCi = page.getByRole("switch", { name: "Enforce ci for legacy-num" });
    await expect.element(legacySize).toHaveAttribute("aria-checked", "false");
    await expect.element(legacyCi).toHaveAttribute("aria-checked", "false");

    // Wildcard playbook "*" shows overall switch OFF and disables individual section switches.
    await expect
      .element(page.getByRole("switch", { name: "Enforce all playbook sections for *" }))
      .toHaveAttribute("aria-checked", "false");
    await expect.element(page.getByRole("switch", { name: "Enforce size for *" })).toBeDisabled();

    // Toggling wildcard guards OFF asks for confirmation instead of posting immediately.
    await userEvent.click(page.getByRole("switch", { name: "Enforce host guards for *" }));
    expect(postCalls).toHaveLength(0);
    await expect.element(page.getByRole("button", { name: "Confirm disable all" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Confirm disable all" }));
    expect(postCalls[0]).toEqual({
      repo: "*",
      scope: "guards",
      key: "guards",
      enabled: true,
    });

    // POST network rejection is handled gracefully and leaves controls interactive.
    rejectNextPost = true;
    await userEvent.click(legacySize);
    await expect.element(legacySize).not.toBeDisabled();
  });

  it("shows remaining countdown on PR guard_bundle grants and hides badge after expiry", async () => {
    resetTestState();
    const fixedNowMs = Date.parse("2026-11-29T12:00:00.000Z");
    using _timers = fakeTimers({ now: new Date(fixedNowMs) });
    const activeGrant = {
      kind: "guard_bundle" as const,
      grantId: "grant-bundle-active",
      threadId: "thread-countdown",
      repo: "example-org/example-repo",
      branch: "feat/253-countdown",
      prOrIssue: "#253",
      guard: "protected-paths",
      gateIds: ["ci-config"],
      protectedPaths: [".github/workflows/ci.yml"],
      protectedDiffSha256: "a".repeat(64),
      bodySha256: "b".repeat(64),
      summary: "Workflow approval for #253",
      reason: "Approved",
      approvedVia: "modal",
      createdAt: new Date(fixedNowMs - 60_000).toISOString(),
      expiresAt: new Date(fixedNowMs + 5 * 60 * 60_000 + 30 * 60_000).toISOString(),
      useCount: 1,
      lastUsedAt: new Date(fixedNowMs - 10_000).toISOString(),
    };
    setActiveGrantsForEnv(ENV, [activeGrant]);

    await using _badge = await render(
      <TooltipProvider delay={0}>
        <ThreadGrantKeyBadge environmentId={ENV} threadId="thread-countdown" />
      </TooltipProvider>,
    );

    const badge = page.getByTestId("thread-grant-key-badge");
    await expect.element(badge).toBeVisible();
    await userEvent.hover(badge);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    await expect.element(page.getByText("5h 30m left")).toBeVisible();

    await act(async () => {
      setActiveGrantsForEnv(ENV, [
        {
          ...activeGrant,
          grantId: "grant-bundle-expiring",
          expiresAt: new Date(fixedNowMs + 5_000).toISOString(),
        },
      ]);
    });
    await act(async () => {
      vi.advanceTimersByTime(5_100);
    });
    expect(document.querySelector("[data-testid='thread-grant-key-badge']")).toBeNull();
  });

  it("deduplicates /guards/audit fetches across useGuardAuditSummary and FleetGuardAuditTab and hydrates remounts instantly", async () => {
    resetTestState();
    fetchSpy.mockImplementation((_env: string, subPath: string) => {
      if (subPath === "/guards/audit") {
        return Promise.resolve({
          ok: true,
          status: 200,
          data: {
            entries: [
              {
                ts: "2026-11-29T12:00:00.000Z",
                eventType: "approved",
                source: "t3-broker",
                guard: "git-guard",
                summary: "deduped audit entry",
              },
            ],
            stats: {
              total: 1,
              approvals: 1,
              denials: 0,
              overrides: 0,
              refusals: 0,
              revocations: 0,
              activeGrants: 0,
              last24h: 1,
              byGuard: [{ guard: "git-guard", count: 1 }],
            },
          },
        });
      }
      return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
    });

    function CombinedHarness({ showTab }: { readonly showTab: boolean }) {
      const [summary] = useGuardAuditSummary(ENV, 0);
      return (
        <div>
          <span data-testid="summary-approvals">{summary?.approvals ?? -1}</span>
          {showTab ? <FleetGuardAuditTab environmentId={ENV} /> : null}
        </div>
      );
    }

    await using screen = await render(<CombinedHarness showTab />);
    await expect.element(page.getByText("deduped audit entry")).toBeVisible();
    await expect.element(page.getByTestId("summary-approvals")).toHaveTextContent("1");
    expect(fetchSpy.mock.calls.filter((c) => c[1] === "/guards/audit")).toHaveLength(1);

    // Unmount and remount FleetGuardAuditTab: renders cached entries immediately without a second fetch.
    await screen.rerender(<CombinedHarness showTab={false} />);
    await screen.rerender(<CombinedHarness showTab />);
    await expect.element(page.getByText("deduped audit entry")).toBeVisible();
    expect(fetchSpy.mock.calls.filter((c) => c[1] === "/guards/audit")).toHaveLength(1);
  });

  it("renders FleetExceptionsTab with playbook repo filtering and toggles overall (*) and per-section waivers", async () => {
    resetTestState();
    const postCalls: Array<Record<string, unknown>> = [];
    let currentEntries: Record<string, unknown> = {
      repos: {
        beta: { playbook: { size: "waived" } },
      },
    };

    fetchSpy.mockImplementation(
      (_env: string, subPath: string, options?: { method?: string; body?: unknown }) => {
        if (subPath === "/guards/exceptions" && (!options?.method || options.method === "GET")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            data: {
              path: "/home/dev/.local/lib/exceptions.json",
              entries: currentEntries,
              waivers: [],
              sections: FALLBACK_PLAYBOOK_SECTIONS,
              knownRepos: ["alpha", "beta", "plain-repo"],
              playbookRepos: ["alpha", "beta"],
            },
          });
        }
        if (subPath === "/guards/exceptions" && options?.method === "POST") {
          const body = (options.body ?? {}) as {
            repo: string;
            scope: string;
            key: string;
            enabled: boolean;
          };
          postCalls.push(body);
          const nextRepos = structuredClone(
            (currentEntries.repos ?? {}) as Record<string, Record<string, unknown>>,
          );
          const entry = nextRepos[body.repo] ?? {};
          if (body.scope === "playbook") {
            const pb = ((entry.playbook as Record<string, string> | undefined) ?? {}) as Record<
              string,
              string
            >;
            if (body.enabled) pb[body.key] = "waived";
            else delete pb[body.key];
            if (Object.keys(pb).length > 0) entry.playbook = pb;
            else delete entry.playbook;
          } else if (body.scope === "hygiene") {
            if (body.enabled) entry.hygiene = "enforced";
            else delete entry.hygiene;
          }
          if (Object.keys(entry).length > 0) nextRepos[body.repo] = entry;
          else delete nextRepos[body.repo];
          currentEntries = { repos: nextRepos };
          return Promise.resolve({
            ok: true,
            status: 200,
            data: {
              ok: true,
              path: "/home/dev/.local/lib/exceptions.json",
              entries: currentEntries,
              waivers: [],
              sections: FALLBACK_PLAYBOOK_SECTIONS,
              knownRepos: ["alpha", "beta", "plain-repo"],
              playbookRepos: ["alpha", "beta"],
            },
          });
        }
        return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
      },
    );

    await using _screen = await render(<FleetExceptionsTab environmentId={ENV} />);

    // Defaults to Playbook filter (showing playbook repos only); All reveals non-playbook repos.
    await expect.element(page.getByText("2 playbook repos")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Playbook (2)" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(page.getByText("plain-repo")).not.toBeInTheDocument();
    await expect.element(page.getByText("alpha")).toBeVisible();
    await expect.element(page.getByText("beta")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "All (3)" }));
    await expect.element(page.getByText("plain-repo")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Playbook (2)" }));
    await expect.element(page.getByText("plain-repo")).not.toBeInTheDocument();

    // Expand alpha and toggle overall playbook enforcement OFF (waive all), then back ON.
    await userEvent.click(page.getByRole("button", { name: /alpha/i }));
    const alphaAllSwitch = page.getByRole("switch", {
      name: "Enforce all playbook sections for alpha",
    });
    const alphaSizeSwitch = page.getByRole("switch", { name: "Enforce size for alpha" });
    await expect.element(alphaAllSwitch).toHaveAttribute("aria-checked", "true");
    await expect.element(alphaSizeSwitch).toHaveAttribute("aria-checked", "true");
    await userEvent.click(alphaAllSwitch);
    expect(postCalls[0]).toEqual({
      repo: "alpha",
      scope: "playbook",
      key: "*",
      enabled: true,
    });
    await expect.element(alphaAllSwitch).toHaveAttribute("aria-checked", "false");
    await expect.element(alphaSizeSwitch).toHaveAttribute("aria-checked", "false");
    await expect.element(alphaSizeSwitch).toBeDisabled();

    // Toggling overall playbook enforcement back ON unlocks individual section switches again.
    await userEvent.click(alphaAllSwitch);
    expect(postCalls[1]).toEqual({
      repo: "alpha",
      scope: "playbook",
      key: "*",
      enabled: false,
    });
    await expect.element(alphaAllSwitch).toHaveAttribute("aria-checked", "true");
    await expect.element(alphaSizeSwitch).toBeEnabled();

    // Toggle private-repo public hygiene ON then OFF on alpha (not counted as a waiver).
    const alphaHygieneSwitch = page.getByRole("switch", {
      name: "Enforce public hygiene for alpha",
    });
    await expect.element(alphaHygieneSwitch).toHaveAttribute("aria-checked", "false");
    await userEvent.click(alphaHygieneSwitch);
    expect(postCalls[2]).toEqual({
      repo: "alpha",
      scope: "hygiene",
      key: "hygiene",
      enabled: true,
    });
    await expect.element(alphaHygieneSwitch).toHaveAttribute("aria-checked", "true");
    await expect.element(page.getByText("Public hygiene", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Waived (1)" })).toBeVisible();
    await userEvent.click(alphaHygieneSwitch);
    expect(postCalls[3]).toEqual({
      repo: "alpha",
      scope: "hygiene",
      key: "hygiene",
      enabled: false,
    });
    await expect.element(alphaHygieneSwitch).toHaveAttribute("aria-checked", "false");

    // Toggle an individual playbook section on beta OFF to waive ci.
    const betaCiSwitch = page.getByRole("switch", { name: "Enforce ci for beta" });
    await expect.element(betaCiSwitch).toHaveAttribute("aria-checked", "true");
    await userEvent.click(betaCiSwitch);
    expect(postCalls[4]).toEqual({
      repo: "beta",
      scope: "playbook",
      key: "ci",
      enabled: true,
    });

    // Waived filter shows only repos with active waivers (beta) and hides alpha.
    await userEvent.click(page.getByRole("button", { name: "Waived (1)" }));
    await expect.element(page.getByText("beta")).toBeVisible();
    await expect.element(page.getByText("alpha")).not.toBeInTheDocument();

    // Search filters visible repos, shows empty state on no match, and Clear restores results.
    const filterInput = page.getByRole("textbox", { name: "Filter repositories" });
    await userEvent.fill(filterInput, "nonexistent");
    await expect.element(page.getByText("No repositories match the current filter.")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Clear repository filter" }));
    await expect.element(page.getByText("beta")).toBeVisible();

    // Add repo while filtered resets filter & search and expands the new repo card.
    await userEvent.fill(filterInput, "nonexistent");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Add repository for policy exceptions" }),
      "*",
    );
    await userEvent.click(page.getByRole("button", { name: "Add repo" }));
    await expect.element(page.getByText("* (All repos)")).toBeVisible();

    // Wildcard "*" repo disabling overall playbook asks for confirmation before posting.
    const wildcardAllSwitch = page.getByRole("switch", {
      name: "Enforce all playbook sections for *",
    });
    await expect.element(wildcardAllSwitch).toHaveAttribute("aria-checked", "true");
    await userEvent.click(wildcardAllSwitch);
    expect(postCalls).toHaveLength(5);
    await expect
      .element(page.getByText("Disable every playbook section for every repository on this host?"))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Confirm disable all" }));
    expect(postCalls[5]).toEqual({
      repo: "*",
      scope: "playbook",
      key: "*",
      enabled: true,
    });

    // Toggling "*" public hygiene ON reflects inherited enforcement on individual repo cards.
    const wildcardHygieneSwitch = page.getByRole("switch", {
      name: "Enforce public hygiene for *",
    });
    await userEvent.click(wildcardHygieneSwitch);
    expect(postCalls[6]).toEqual({
      repo: "*",
      scope: "hygiene",
      key: "hygiene",
      enabled: true,
    });
    await expect.element(alphaHygieneSwitch).toHaveAttribute("aria-checked", "true");
    await expect.element(alphaHygieneSwitch).toBeDisabled();
    await expect
      .element(page.getByText("hygiene · enforced via * (all repos)").first())
      .toBeVisible();
  });

  it("renders Auto-deploy rules in SecuritySettingsPanel and toggles Auto off and on", async () => {
    resetTestState();
    let currentRules: Array<{
      repo: string;
      env: "default" | "test";
      enabledAt: string;
      enabledVia: string;
    }> = [
      {
        repo: "example-org/sandbox-app",
        env: "test",
        enabledAt: "2026-12-02T19:00:00.000Z",
        enabledVia: "session:owner",
      },
    ];
    const knownTargets = [
      {
        repo: "example-org/sandbox-app",
        env: "test" as const,
        command: "scripts/drills/ship-steps.sh deploy",
      },
      {
        repo: "example-org/web-site",
        env: "default" as const,
        command: "scripts/ship/steps/ship-steps.sh deploy",
      },
    ];
    const deployAutoPosts: Array<Record<string, unknown>> = [];

    fetchSpy.mockImplementation(
      (_env: string, subPath: string, options?: { method?: string; body?: unknown }) => {
        if (subPath === "/guards/grants") {
          return Promise.resolve({ ok: true, status: 200, data: { grants: [] } });
        }
        if (subPath === "/guards/exceptions") {
          return Promise.resolve({
            ok: true,
            status: 200,
            data: {
              path: "/tmp/exceptions.json",
              entries: { repos: {} },
              waivers: [],
              sections: FALLBACK_PLAYBOOK_SECTIONS,
              knownRepos: [],
            },
          });
        }
        if (subPath === "/guards/deploy-auto" && (!options?.method || options.method === "GET")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            data: { path: "/tmp/deploy-auto.json", rules: currentRules, knownTargets },
          });
        }
        if (subPath === "/guards/deploy-auto" && options?.method === "POST") {
          const body = options.body as {
            repo: string;
            env: "default" | "test";
            enabled: boolean;
          };
          deployAutoPosts.push(body);
          currentRules = currentRules.filter((r) => !(r.repo === body.repo && r.env === body.env));
          if (body.enabled) {
            currentRules.push({
              repo: body.repo,
              env: body.env,
              enabledAt: "2026-12-02T19:10:00.000Z",
              enabledVia: "session:owner",
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            data: { ok: true, path: "/tmp/deploy-auto.json", rules: currentRules, knownTargets },
          });
        }
        return Promise.resolve({ ok: false, status: 404, error: "not found" });
      },
    );

    await using _screen = await render(
      <TooltipProvider>
        <SecuritySettingsPanel />
      </TooltipProvider>,
    );

    const section = page.getByTestId("security-deploy-auto");
    await expect.element(section).toBeVisible();
    await expect.element(section.getByText("example-org/sandbox-app")).toBeVisible();
    await expect.element(section.getByText("example-org/web-site")).toBeVisible();
    await expect.element(section.getByText(/Production targets are always blocked/)).toBeVisible();

    await userEvent.click(section.getByRole("button", { name: "Turn off" }));
    expect(deployAutoPosts[0]).toEqual({
      repo: "example-org/sandbox-app",
      env: "test",
      enabled: false,
    });
    await expect.element(section.getByRole("button", { name: "Turn off" })).not.toBeInTheDocument();

    await userEvent.click(section.getByRole("button", { name: "Enable Auto" }).last());
    expect(deployAutoPosts[1]).toEqual({
      repo: "example-org/web-site",
      env: "default",
      enabled: true,
    });
    await expect.element(section.getByRole("button", { name: "Turn off" })).toBeVisible();
  });

  it("scopes SecuritySettingsPanel to the selected linked environment and blocks queries when offline, unsupported, or lacking permission", async () => {
    resetTestState();
    const remoteEnv = EnvironmentId.make("env-remote");
    mockSelectedEnvironment = {
      environmentId: remoteEnv,
      label: "Build box",
      connection: { phase: "connected" },
    };

    fetchSpy.mockImplementation((_env: string, subPath: string) => {
      if (subPath === "/guards/grants") {
        return Promise.resolve({ ok: true, status: 200, data: { grants: [] } });
      }
      if (subPath === "/guards/exceptions") {
        return Promise.resolve({
          ok: true,
          status: 200,
          data: {
            path: "/srv/remote/exceptions.json",
            entries: { repos: {} },
            waivers: [],
            sections: FALLBACK_PLAYBOOK_SECTIONS,
            knownRepos: [],
          },
        });
      }
      if (subPath === "/guards/deploy-auto") {
        return Promise.resolve({
          ok: true,
          status: 200,
          data: { path: "/srv/remote/deploy-auto.json", rules: [], knownTargets: [] },
        });
      }
      return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
    });

    function ConsoleStateProbe() {
      const consoleOpen = useDevtoolsSelector((s) => s.consoleOpen);
      const consoleSection = useDevtoolsSelector((s) => s.consoleSection);
      const selectedEnvId = useDevtoolsSelector((s) => s.selectedEnvId);
      return (
        <div data-testid="console-state">
          {`${String(consoleOpen)}:${consoleSection}:${selectedEnvId ?? ""}`}
        </div>
      );
    }

    await using remoteScreen = await render(
      <>
        <SecuritySettingsPanel />
        <ConsoleStateProbe />
      </>,
    );
    await expect.element(page.getByText("Policy exceptions")).toBeVisible();
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0);
    expect(fetchSpy.mock.calls.every((call) => call[0] === remoteEnv)).toBe(true);

    await userEvent.click(page.getByRole("button", { name: "Guard Audit" }));
    await expect
      .element(page.getByTestId("console-state"))
      .toHaveTextContent(`true:audit:${remoteEnv}`);
    await remoteScreen.unmount();

    // Disconnected environment must show offline banner and never query primary.
    resetTestState();
    mockSelectedEnvironment = {
      environmentId: remoteEnv,
      label: "Build box",
      connection: { phase: "disconnected" },
    };
    await using offlineScreen = await render(<SecuritySettingsPanel />);
    await expect.element(page.getByText("Build box is not connected")).toBeVisible();
    expect(fetchSpy).not.toHaveBeenCalled();
    await offlineScreen.unmount();

    // Unsupported environment renders unsupported banner without querying guards endpoints.
    resetTestState();
    mockSelectedEnvironment = {
      environmentId: remoteEnv,
      label: "Build box",
      connection: { phase: "connected" },
    };
    mockCapabilities = { capabilities: null, checked: true, unsupported: true };
    await using unsupportedScreen = await render(<SecuritySettingsPanel />);
    await expect
      .element(page.getByText("Security endpoints are unavailable on Build box"))
      .toBeVisible();
    expect(fetchSpy).not.toHaveBeenCalled();
    await unsupportedScreen.unmount();

    // Session without guard-approval permission renders permission banner without querying.
    resetTestState();
    mockSelectedEnvironment = {
      environmentId: remoteEnv,
      label: "Build box",
      connection: { phase: "connected" },
    };
    mockCapabilities = {
      capabilities: { canApproveGuards: false },
      checked: true,
      unsupported: false,
    };
    await using _deniedScreen = await render(<SecuritySettingsPanel />);
    await expect.element(page.getByText("Permission required on Build box")).toBeVisible();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("shows degraded error banner and error feedback when Guard Audit refresh fails over cached rows, and refreshes on cache invalidation", async () => {
    resetTestState();
    let auditCall = 0;
    const feedbackCalls: Array<{ readonly tone: string; readonly text: string }> = [];
    fetchSpy.mockImplementation((_envId: EnvironmentId, subPath: string) => {
      if (subPath === "/guards/audit") {
        auditCall += 1;
        if (auditCall === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            data: {
              entries: [
                {
                  ts: "2026-12-16T01:00:00Z",
                  eventType: "approved",
                  guard: "git",
                  summary: "Initial cached entry",
                },
              ],
              stats: {
                total: 1,
                approvals: 1,
                denials: 0,
                overrides: 0,
                refusals: 0,
                revocations: 0,
                activeGrants: 0,
                last24h: 1,
                byGuard: [{ guard: "git", count: 1 }],
              },
            },
          });
        }
        if (auditCall === 2) {
          return Promise.resolve({
            ok: false,
            status: 503,
            data: null,
            error: "Guard broker temporarily unreachable",
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          data: {
            entries: [
              {
                ts: "2026-12-16T02:00:00Z",
                eventType: "revoked",
                guard: "git",
                summary: "Live invalidated entry",
              },
            ],
            stats: {
              total: 1,
              approvals: 0,
              denials: 0,
              overrides: 0,
              refusals: 0,
              revocations: 1,
              activeGrants: 0,
              last24h: 1,
              byGuard: [{ guard: "git", count: 1 }],
            },
          },
        });
      }
      return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
    });

    await using _screen = await render(
      <FleetGuardAuditTab
        environmentId={ENV}
        onFeedback={(fb) => {
          feedbackCalls.push(fb);
        }}
      />,
    );
    await expect.element(page.getByText("Initial cached entry")).toBeVisible();

    // Clicking Refresh when the backend returns 503 must show degraded banner + error feedback (not ok toast).
    await userEvent.click(page.getByRole("button", { name: "Refresh guard audit" }));
    await expect.element(page.getByText("Guard broker temporarily unreachable")).toBeVisible();
    await expect.element(page.getByText("Initial cached entry")).toBeVisible();
    expect(feedbackCalls).toEqual([
      { tone: "error", text: "Guard broker temporarily unreachable" },
    ]);

    // Invalidating guard audit cache with refetch=true refreshes active subscribers immediately.
    await act(async () => {
      invalidateGuardAuditCache(ENV, { refetch: true });
    });
    await expect.element(page.getByText("Live invalidated entry")).toBeVisible();
  });
});
