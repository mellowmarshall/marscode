import { APP_IMAGE_TARGET_ID } from "./marscode-sync-catalog.ts";
import { formatCiHostsDryRunLines } from "./marscode-sync-ci-hosts.ts";
import { formatFleetDryRunLines } from "./marscode-sync-fleet.ts";
import { formatMacCliHostsDryRunLines } from "./marscode-sync-mac-cli.ts";
import type {
  FleetHostSyncRecord,
  UpdateFeedConfig,
  UpdateFeedRecord,
} from "./marscode-sync-fleet-config.ts";
import {
  formatMobileAndroidDryRunLine,
  type MobileAndroidConfig,
  type MobileAndroidRecord,
} from "./marscode-sync-mobile-android-config.ts";
import type { SyncPlan } from "./marscode-sync-plan.ts";
import { formatUpdateFeedDryRunLine } from "./marscode-sync-update-feed.ts";

export function logDryRunPlan(input: {
  readonly headSha: string;
  readonly syncWorktree: string;
  readonly appImagePath: string;
  readonly plan: SyncPlan;
  readonly updateFeed?: UpdateFeedConfig | undefined;
  readonly mobileAndroid?: MobileAndroidConfig | undefined;
  readonly log: (message: string) => void;
}): void {
  input.log(
    `[dry-run] head=${input.headSha.slice(0, 10)} syncWorktree=${input.syncWorktree} install=${input.plan.needsInstall}`,
  );
  for (const item of input.plan.binaries) {
    const d = item.decision;
    const status = d.action === "build" ? `build (${d.reason})` : `skip (${d.reason})`;
    input.log(`[dry-run] ${item.target.binName} (${item.target.pkgRel}): ${status}`);
  }
  const appDesc =
    input.plan.appImage.action === "build"
      ? `build (${input.plan.appImage.reason}) -> ${input.appImagePath}`
      : `skip (${input.plan.appImage.reason}${input.plan.appImage.detail ? `: ${input.plan.appImage.detail}` : ""})`;
  input.log(`[dry-run] ${APP_IMAGE_TARGET_ID}: ${appDesc}`);
  if (input.updateFeed && input.plan.updateFeed) {
    input.log(formatUpdateFeedDryRunLine(input.updateFeed, input.plan.updateFeed));
  }
  if (input.updateFeed && input.mobileAndroid && input.plan.mobileAndroid) {
    input.log(
      formatMobileAndroidDryRunLine(
        input.updateFeed,
        input.mobileAndroid,
        input.plan.mobileAndroid,
      ),
    );
  }
  for (const line of formatFleetDryRunLines(input.plan.fleet.hosts)) input.log(line);
  for (const line of formatCiHostsDryRunLines(input.plan.ciHosts.hosts)) input.log(line);
  for (const line of formatMacCliHostsDryRunLines(input.plan.macCliHosts.hosts)) input.log(line);
}

export function advanceUnchangedWatermarks(input: {
  readonly plan: SyncPlan;
  readonly headSha: string;
  readonly nextTargets: Record<string, string>;
  readonly nextUpdateFeed: UpdateFeedRecord | undefined;
  readonly nextMobileAndroid: MobileAndroidRecord | undefined;
  readonly nextFleetHosts: Record<string, FleetHostSyncRecord>;
  readonly nextCiHosts: Record<string, string>;
  readonly nextMacCliHosts?: Record<string, string> | undefined;
}): {
  readonly advanced: boolean;
  readonly nextUpdateFeed: UpdateFeedRecord | undefined;
  readonly nextMobileAndroid: MobileAndroidRecord | undefined;
} {
  let advanced = false;
  let nextUpdateFeed = input.nextUpdateFeed;
  let nextMobileAndroid = input.nextMobileAndroid;

  for (const item of input.plan.binaries) {
    if (item.decision.action === "skip" && item.decision.reason === "unchanged") {
      input.nextTargets[item.target.id] = input.headSha;
      advanced = true;
    }
  }
  if (input.plan.appImage.action === "skip" && input.plan.appImage.reason === "unchanged") {
    input.nextTargets[APP_IMAGE_TARGET_ID] = input.headSha;
    advanced = true;
  }
  if (
    input.plan.updateFeed?.action === "skip" &&
    input.plan.updateFeed.reason === "unchanged" &&
    nextUpdateFeed
  ) {
    nextUpdateFeed = { ...nextUpdateFeed, sha: input.headSha };
    input.nextTargets[APP_IMAGE_TARGET_ID] = input.headSha;
    advanced = true;
  }
  if (
    input.plan.mobileAndroid?.action === "skip" &&
    input.plan.mobileAndroid.reason === "unchanged" &&
    nextMobileAndroid
  ) {
    nextMobileAndroid = { ...nextMobileAndroid, sha: input.headSha };
    advanced = true;
  }
  for (const entry of input.plan.fleet.hosts) {
    const existing = input.nextFleetHosts[entry.host.name];
    if (entry.decision.action === "skip" && entry.decision.reason === "unchanged" && existing) {
      input.nextFleetHosts[entry.host.name] = { ...existing, sha: input.headSha };
      advanced = true;
    }
  }
  for (const entry of input.plan.ciHosts.hosts) {
    if (entry.decision.action === "skip" && entry.decision.reason === "unchanged") {
      input.nextCiHosts[entry.host.name] = input.headSha;
      advanced = true;
    }
  }
  if (input.nextMacCliHosts) {
    for (const entry of input.plan.macCliHosts.hosts) {
      if (entry.decision.action === "skip" && entry.decision.reason === "unchanged") {
        input.nextMacCliHosts[entry.host.name] = input.headSha;
        advanced = true;
      }
    }
  }
  return { advanced, nextUpdateFeed, nextMobileAndroid };
}
