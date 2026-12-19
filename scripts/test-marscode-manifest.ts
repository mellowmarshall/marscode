interface SeamGroup {
  readonly label: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly files: ReadonlyArray<string>;
}

export const PACKAGE_DIR_CONFIG = ["--config", "../../vite.config.ts", "--dir", "."];

export const MARSCODE_PACKAGES = [
  "ship-queue",
  "playbook",
  "host-guards",
  "guard-protocol",
  "fleet",
  "runlog",
  "secret-monitor",
  "surface",
  "hygiene",
];

export const SEAM_GROUPS: ReadonlyArray<SeamGroup> = [
  {
    label: "packages/shared",
    cwd: "packages/shared",
    args: PACKAGE_DIR_CONFIG,
    files: [
      "src/KeyedLock.test.ts",
      "src/agentAwareness.test.ts",
      "src/appImageRuntimeEnv.test.ts",
      "src/orchestrationV2PendingBackgroundWork.test.ts",
      "src/projectSettings.test.ts",
      "src/serverSettings.test.ts",
      "src/usageLimitsHealth.test.ts",
    ],
  },
  {
    label: "packages/provider-acp",
    cwd: "packages/provider-acp",
    args: PACKAGE_DIR_CONFIG,
    files: ["src/server/adapter.test.ts", "src/server/sessionConfig.test.ts"],
  },
  {
    label: "apps/server",
    cwd: "apps/server",
    args: [],
    files: [
      "src/orchestration-v2/runtimeLayer.test.ts",
      "src/policy/ManagedPolicy.test.ts",
      "src/device/LocalDeviceHost.test.ts",
      "src/device/agentDeviceStateDir.test.ts",
      "src/preview/PortScanner.test.ts",
      "src/textGeneration/AntigravityTextGeneration.test.ts",
      "src/orchestration-v2/Adapters/OpenCode2Adapter.test.ts",
      "src/orchestration-v2/ProviderTurnStartWorkspace.test.ts",
      "src/devtools/GuardTaskGrants.test.ts",
      "src/persistence/Migrations.test.ts",
      "src/persistence/SchemaSnapshot.test.ts",
      "src/orchestration-v2/ProjectionPayloadCompaction.test.ts",
      "src/orchestration-v2/ProjectionStore.test.ts",
      "src/orchestration-v2/IdleCompaction.scheduledTasks.test.ts",
      "src/devtools/GuardApprovalFlow.test.ts",
      "src/devtools/GuardBrokerApprovals.test.ts",
      "src/devtools/GuardGrantBroker.test.ts",
      "src/devtools/ServerApprovalBridge.test.ts",
      "src/devtools/ServerApprovalRestart.test.ts",
      "src/devtools/UnifiedApprovalsE2e.test.ts",
      "src/devtools/ShipQueueJobEndNotice.test.ts",
      "src/devtools/ShipQueueThreadHoldSync.test.ts",
      "src/provider/acp/AntigravityAcpSupport.test.ts",
      "src/provider/Drivers/AntigravityDriver.test.ts",
      "src/provider/antigravityUsageLimits.test.ts",
      "src/provider/ProviderInstanceRegistry.test.ts",
      "src/vcs/CargoWorktreeOverlay.test.ts",
      "src/provider/claudeUsageLimits.test.ts",
      "src/provider/Drivers/claudeUsage.test.ts",
      "src/devtools/DevtoolsHttp.test.ts",
      "src/devtools/DevtoolsContractParity.test.ts",
      "src/devtools/fleet/FleetAlerts.test.ts",
      "src/devtools/reaper/ReaperCargo.test.ts",
      "src/devtools/reaper/ReaperSweep.test.ts",
      "src/plugins/PluginGate.test.ts",
      "src/devtools/SecurityModalTracker.test.ts",
      "src/secrets/SecretAccessMonitor.test.ts",
    ],
  },
  {
    label: "apps/desktop",
    cwd: "apps/desktop",
    args: [],
    files: [
      "src/updates/githubUpdateFeed.test.ts",
      "src/updates/appUpdateYml.test.ts",
      "src/electron/MacZipUpdater.test.ts",
      "src/ssh/DesktopSshEnvironment.test.ts",
      "src/ipc/methods/startupStatus.test.ts",
    ],
  },
  {
    label: "apps/mobile",
    cwd: "apps/mobile",
    args: ["--project", "unit", "--project", "react"],
    files: [
      "app.config.test.ts",
      "src/lib/appLinking.test.ts",
      "src/features/agent-awareness/notificationNavigation.test.ts",
      "fingerprint.config.test.ts",
      "src/features/threads/ServerApprovalCoordinator.test.tsx",
    ],
  },
  {
    label: "apps/web unit",
    cwd: "apps/web",
    args: ["--project", "unit"],
    files: [
      "src/lib/tuiOutputHighlighting.test.ts",
      "src/devtools/threadShipStatus.test.ts",
      "src/devtools/ShipQueueSteps.test.ts",
      "src/plugins/mrp/mrpClient.test.ts",
    ],
  },
  {
    label: "apps/web browser",
    cwd: "apps/web",
    args: ["--project", "browser"],
    files: [
      "src/components/ChatMarkdown.browser.test.tsx",
      "src/components/ChatView.browser.test.tsx",
      "src/components/settings/ProviderSettingsPanel.environment.browser.test.tsx",
      "src/components/settings/AgentInstructionsSettings.browser.test.tsx",
      "src/components/chat/ServerApprovalTimeline.browser.test.tsx",
      "src/components/chat/ComposerPendingApprovalActions.browser.test.tsx",
      "src/components/sidebar/SidebarThreadRow.attention.browser.test.tsx",
      "src/devtools/ShipQueuePanel.browser.test.tsx",
      "src/plugins/PluginsUi.browser.test.tsx",
      "src/lib/bootStatus.browser.test.ts",
    ],
  },
];
