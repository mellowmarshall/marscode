import type { PreviewStreamHostSetup } from "@t3tools/contracts/preview";

import { withDeviceHubQuery } from "../device/hubAccess.ts";
import type {
  PreviewStreamControl,
  PreviewStreamEvents,
  PreviewStreamSelectMenu,
  PreviewStreamTarget,
} from "./serverBrowserStream.ts";

const isPreviewStreamDialog = (value: unknown): value is PreviewStreamControl["dialog"] =>
  value === null ||
  (typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    "message" in value &&
    typeof value.message === "string" &&
    "defaultValue" in value &&
    typeof value.defaultValue === "string" &&
    (!("dialogId" in value) || typeof value.dialogId === "string") &&
    (!("authChallengeId" in value) || typeof value.authChallengeId === "string"));

const isSelectMenuOptions = (value: unknown): value is PreviewStreamSelectMenu["options"] =>
  Array.isArray(value) &&
  value.every(
    (option) =>
      typeof option === "object" &&
      option !== null &&
      typeof option.label === "string" &&
      typeof option.disabled === "boolean",
  );

const previewStreamUploadUrl = (
  target: Pick<PreviewStreamTarget, "access" | "threadId" | "tabId">,
  chooser: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/upload?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      chooser,
    }).toString()}`,
    target.access,
  );

export const decodeHostSetup = (reason: string): PreviewStreamHostSetup => {
  try {
    const value = JSON.parse(reason) as Partial<PreviewStreamHostSetup>;
    if (
      (value.need === "sandbox" || value.need === "libraries") &&
      typeof value.command === "string"
    ) {
      return { need: value.need, command: value.command };
    }
  } catch {}
  return { need: "sandbox", command: "sudo npx t3 browser setup" };
};

export interface PreviewStreamMessageContext {
  readonly target: PreviewStreamTarget;
  readonly events: PreviewStreamEvents;
  readonly resolveDownloadUrl: (id: string) => string;
  readonly onResetFailures: () => void;
  readonly onSetControl: (control: PreviewStreamControl) => void;
  readonly onFileChooserOpen: (id: string) => void;
  readonly onFileChooserClose: (id: string) => void;
  readonly onUnavailable: (reason: string) => void;
  readonly onHostSetup: (setup: PreviewStreamHostSetup) => void;
  readonly onSelectMenuOpen: (id: string) => void;
  readonly onSelectMenuClose: (id: string) => void;
  readonly onFrameCapSupported: () => void;
}

export function dispatchPreviewStreamServerMessage(
  raw: string,
  context: PreviewStreamMessageContext,
): void {
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof message !== "object" || message === null) return;
  const {
    type,
    x,
    y,
    width,
    height,
    editable,
    canOperate,
    controller,
    generation,
    codec,
    dialog,
    text,
    id,
    fileName,
    sizeBytes,
    multiple,
    accept,
    phase,
    sequence,
    tabId,
    options,
    selectedIndex,
    message: reason,
  } = message as Record<string, unknown>;
  const { target, events } = context;
  if (type === "frameCapSupported") {
    context.onFrameCapSupported();
  } else if (
    type === "videoConfig" &&
    typeof codec === "string" &&
    typeof width === "number" &&
    typeof height === "number" &&
    typeof generation === "number"
  ) {
    context.onResetFailures();
    events.onVideoConfig?.({ codec, width, height, generation });
  } else if (type === "hostSetup") {
    context.onHostSetup(decodeHostSetup(raw));
  } else if (type === "unavailable" && typeof reason === "string") {
    context.onUnavailable(reason);
  } else if (
    type === "fileChooser" &&
    typeof id === "string" &&
    typeof multiple === "boolean" &&
    typeof accept === "string"
  ) {
    context.onFileChooserOpen(id);
    events.onFileChooser?.({
      multiple,
      accept,
      uploadUrl: previewStreamUploadUrl(target, id),
      credentials: target.access.credentials,
    });
  } else if (
    type === "selectMenu" &&
    typeof id === "string" &&
    isSelectMenuOptions(options) &&
    typeof selectedIndex === "number" &&
    typeof x === "number" &&
    typeof y === "number" &&
    typeof width === "number" &&
    typeof height === "number"
  ) {
    context.onSelectMenuOpen(id);
    events.onSelectMenu?.({ id, options, selectedIndex, x, y, width, height });
  } else if (type === "selectMenuClosed" && typeof id === "string") {
    context.onSelectMenuClose(id);
  } else if (type === "fileChooserClosed" && typeof id === "string") {
    context.onFileChooserClose(id);
  } else if (
    type === "pointer" &&
    (phase === "move" || phase === "click") &&
    typeof x === "number" &&
    typeof y === "number" &&
    typeof sequence === "number"
  ) {
    events.onPointer?.({ phase, x, y, sequence });
  } else if (type === "popup" && typeof tabId === "string") {
    events.onPopup?.(tabId);
  } else if (type === "clipboard" && typeof text === "string") {
    events.onClipboard?.(text);
  } else if (
    type === "download" &&
    typeof id === "string" &&
    typeof fileName === "string" &&
    typeof sizeBytes === "number"
  ) {
    events.onDownload?.({
      fileName,
      sizeBytes,
      url: context.resolveDownloadUrl(id),
    });
  } else if (type === "viewport" && typeof width === "number" && typeof height === "number") {
    context.onResetFailures();
    events.onViewport({ width, height });
  } else if (
    type === "probe" &&
    typeof x === "number" &&
    typeof y === "number" &&
    typeof editable === "boolean"
  ) {
    events.onProbe?.({ x, y, editable });
  } else if (
    type === "control" &&
    typeof canOperate === "boolean" &&
    (controller === "agent" ||
      controller === "you" ||
      controller === "another-viewer" ||
      controller === "unclaimed") &&
    typeof generation === "number" &&
    isPreviewStreamDialog(dialog)
  ) {
    const nextControl: PreviewStreamControl = {
      canOperate,
      controller,
      generation,
      dialog,
    };
    context.onSetControl(nextControl);
    events.onControl?.(nextControl);
  }
}
