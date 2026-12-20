import { providerAuthWebviewPartition } from "@t3tools/shared/usageLimitsHealth";
import { ExternalLinkIcon, GlobeIcon } from "lucide-react";
import { T } from "gt-react";
import { createElement, useEffect, useRef, useState } from "react";

import { Button } from "../ui/button";

interface AuthWebviewElement extends HTMLElement {
  addEventListener: HTMLElement["addEventListener"];
  removeEventListener: HTMLElement["removeEventListener"];
}

export function EmbeddedAuthWebview({
  initialUrl,
  flowId,
  onOpenOsBrowser,
}: {
  readonly initialUrl: string;
  readonly flowId: string;
  readonly onOpenOsBrowser: () => void;
}) {
  const [currentUrl, setCurrentUrl] = useState(initialUrl);
  const webviewRef = useRef<AuthWebviewElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron webview navigation events to reflect the live URL
  useEffect(() => {
    const el = webviewRef.current;
    if (!el) return;
    const onNavigate = (event: Event) => {
      const nextUrl = (event as Event & { readonly url?: unknown }).url;
      if (typeof nextUrl === "string" && nextUrl.length > 0) setCurrentUrl(nextUrl);
    };
    el.addEventListener("did-navigate", onNavigate);
    el.addEventListener("did-navigate-in-page", onNavigate);
    return () => {
      el.removeEventListener("did-navigate", onNavigate);
      el.removeEventListener("did-navigate-in-page", onNavigate);
    };
  }, []);

  return (
    <div className="overflow-hidden rounded-md border border-border bg-card">
      <div className="flex items-center gap-2 border-b border-border px-2.5 py-1.5 text-2xs text-muted-foreground">
        <GlobeIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-mono">{currentUrl}</span>
        <Button size="xs" variant="ghost-muted" onClick={onOpenOsBrowser}>
          <T>OS browser</T>
          <ExternalLinkIcon className="size-3" aria-hidden />
        </Button>
      </div>
      {createElement("webview", {
        ref: webviewRef,
        src: initialUrl,
        partition: providerAuthWebviewPartition(flowId),
        className: "block h-[420px] w-full bg-background",
      })}
    </div>
  );
}
