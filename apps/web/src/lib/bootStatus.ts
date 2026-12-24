import type { DesktopBridge, DesktopStartupStatus } from "@t3tools/contracts/ipc";

const DEFAULT_SLOW_START_DELAY_MS = 2_000;

type DesktopStartupBridge = Pick<
  DesktopBridge,
  "getLocalEnvironmentEnabled" | "getStartupStatus" | "onStartupStatus"
> &
  Partial<Pick<DesktopBridge, "getDatabaseMigrationProgress">>;

export function formatStartupStatusMessage(status: DesktopStartupStatus): string | null {
  switch (status.phase) {
    case "migrating":
      return status.migrationCurrent !== null && status.migrationTotal !== null
        ? // oxlint-disable-next-line t3code/no-untranslated-copy -- boot status renders before the i18n runtime loads
          `Upgrading database (${status.migrationCurrent} of ${status.migrationTotal})…`
        : // oxlint-disable-next-line t3code/no-untranslated-copy -- boot status renders before the i18n runtime loads
          "Upgrading database…";
    case "recovering":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- boot status renders before the i18n runtime loads
      return "Finishing startup…";
    case "starting":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- boot status renders before the i18n runtime loads
      return "Starting server…";
    case "ready":
    case "failing":
      return null;
  }
}

export interface MountBootStartupStatusOptions {
  readonly bridge?: DesktopStartupBridge | undefined;
  readonly delayMs?: number;
  readonly doc?: Document;
}

export function mountBootStartupStatus(options: MountBootStartupStatusOptions = {}): () => void {
  const doc = options.doc ?? (typeof document === "undefined" ? undefined : document);
  if (!doc) return () => undefined;
  const statusEl = doc.getElementById("boot-shell-status");
  const textEl = doc.getElementById("boot-shell-status-text");
  if (!statusEl || !textEl) return () => undefined;
  const progressEl = doc.getElementById("boot-shell-progress");

  const bridge =
    options.bridge ?? (typeof window === "undefined" ? undefined : window.desktopBridge);
  try {
    if (bridge?.getLocalEnvironmentEnabled?.() === false) {
      return () => undefined;
    }
  } catch {
    // Fall back to the generic delayed status if the bridge cannot be queried synchronously.
  }

  const hasMigrationProgressBridge = typeof bridge?.getDatabaseMigrationProgress === "function";
  const isMigrationProgressVisible = () => progressEl !== null && !progressEl.hidden;

  const delayMs = options.delayMs ?? DEFAULT_SLOW_START_DELAY_MS;
  let disposed = false;
  let visible = false;
  let pushed = false;
  let delayElapsed = false;
  let latestStatus: DesktopStartupStatus = {
    phase: "starting",
    migrationCurrent: null,
    migrationTotal: null,
    migrationName: null,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearDelay = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const reveal = (message: string | null) => {
    if (disposed || message === null) return;
    if (isMigrationProgressVisible()) {
      statusEl.hidden = true;
      return;
    }
    visible = true;
    textEl.textContent = message;
    statusEl.hidden = false;
  };

  const hide = () => {
    clearDelay();
    visible = false;
    statusEl.hidden = true;
    textEl.textContent = "";
  };

  const shouldSuppressMigrationStatus = (status: DesktopStartupStatus) =>
    status.phase === "migrating" && progressEl !== null && hasMigrationProgressBridge;

  const apply = (status: DesktopStartupStatus) => {
    if (disposed) return;
    latestStatus = status;
    const message = formatStartupStatusMessage(status);
    if (message === null) {
      hide();
      return;
    }
    if (shouldSuppressMigrationStatus(status)) {
      visible = false;
      statusEl.hidden = true;
      textEl.textContent = "";
      return;
    }
    if (status.phase === "migrating" || visible || delayElapsed) {
      clearDelay();
      reveal(message);
    }
  };

  const syncWithProgressPanel = () => {
    if (disposed) return;
    if (isMigrationProgressVisible()) {
      statusEl.hidden = true;
      return;
    }
    if (shouldSuppressMigrationStatus(latestStatus)) return;
    const message = bridge ? formatStartupStatusMessage(latestStatus) : "Starting…";
    if (message === null) return;
    if (latestStatus.phase === "recovering" || visible || delayElapsed) {
      reveal(message);
    }
  };

  let progressObserver: MutationObserver | undefined;
  if (progressEl && typeof MutationObserver !== "undefined") {
    progressObserver = new MutationObserver(syncWithProgressPanel);
    progressObserver.observe(progressEl, { attributes: true, attributeFilter: ["hidden"] });
  }

  timer = setTimeout(() => {
    timer = undefined;
    delayElapsed = true;
    if (shouldSuppressMigrationStatus(latestStatus)) return;
    const fallbackMessage = bridge ? formatStartupStatusMessage(latestStatus) : "Starting…";
    reveal(fallbackMessage);
  }, delayMs);

  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = bridge?.onStartupStatus?.((status) => {
      pushed = true;
      apply(status);
    });
    void bridge?.getStartupStatus?.().then(
      (status) => {
        if (!pushed) apply(status);
      },
      () => undefined,
    );
  } catch {
    // Older desktop builds or browser sessions keep the delayed fallback indicator.
  }

  return () => {
    disposed = true;
    clearDelay();
    progressObserver?.disconnect();
    unsubscribe?.();
  };
}
