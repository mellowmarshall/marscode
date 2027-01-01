import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_MAX_SCALE,
  HTML_RENDER_MIN_SCALE,
  htmlRenderFitHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import { MinusIcon, PlusIcon, ScanIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useEffectEvent, useRef, useState } from "react";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import {
  htmlRenderFitScale,
  shouldFitHtmlRender,
  stepHtmlRenderZoom,
} from "~/lib/htmlRenderPreferences";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { textDirection } from "~/textDirection";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";

const WHEEL_STEP_DELTA = 60;

const isTextEntry = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export function HtmlRenderDialog(props: {
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
  readonly onCite?:
    | ((text: string, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  readonly src: string;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly inlineWidth?: number | undefined;
  readonly inlineScale?: number | undefined;
  readonly onComplete?: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { title } = props.htmlRender;
  const inlineWidth = props.inlineWidth ?? HTML_RENDER_COLUMN_WIDTH;
  const inlineScale = props.inlineScale ?? 1;
  const [zoom, setZoom] = useState<"auto" | "fit" | number>("auto");
  const { document } = useOwnerWindow();
  const [opener] = useState(() => document.activeElement);
  const popupRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLIFrameElement>(null);
  // Safari types at the text cursor, not at the focus, so a cursor left in the message box would
  // take the keys pressed here. It goes back on close, unless something else was selected since.
  const holdPopup = (popup: HTMLDivElement) => {
    popupRef.current = popup;
    const selection = document.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    selection?.removeAllRanges();
    return () => {
      if (range && selection?.rangeCount === 0) selection.addRange(range);
    };
  };
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  // A callback ref, since the popup can mount after this component's first commit.
  const measureBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      // Rounded like clientWidth, so the two writes agree at fractional widths.
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
  };
  const fitting =
    zoom === "fit" || (zoom === "auto" && shouldFitHtmlRender(width, inlineWidth, inlineScale));
  const scale = fitting
    ? htmlRenderFitScale({ width, inlineWidth, inlineScale })
    : typeof zoom === "number"
      ? zoom
      : inlineScale;
  const [contentHeight, setContentHeight] = useState<number>();
  // The page zooms inside its frame and reflows to the card's width, and the frame is as tall
  // as the page so only the card scrolls.
  const height =
    contentHeight !== undefined
      ? htmlRenderFitHeight(props.htmlRender, width, contentHeight)
      : Math.round(htmlRenderFitHeight(props.htmlRender, width / scale) * scale);
  const zoomBy = (direction: 1 | -1) => setZoom(stepHtmlRenderZoom(scale, direction));
  const resetZoom = () => setZoom(inlineScale);
  const toggleFit = () => setZoom(fitting ? inlineScale : "fit");

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || isTextEntry(event.target)) return;
    const action =
      event.key === "+" || event.key === "="
        ? () => zoomBy(1)
        : event.key === "-" || event.key === "_"
          ? () => zoomBy(-1)
          : event.key === "0"
            ? resetZoom
            : event.key.toLowerCase() === "f"
              ? toggleFit
              : null;
    if (action === null) return;
    event.preventDefault();
    action();
  };

  const [card, setCard] = useState<HTMLDivElement | null>(null);
  const wheelDelta = useRef(0);
  const onWheel = useEffectEvent((event: WheelEvent) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    wheelDelta.current += event.deltaY;
    if (Math.abs(wheelDelta.current) < WHEEL_STEP_DELTA) return;
    zoomBy(wheelDelta.current < 0 ? 1 : -1);
    wheelDelta.current = 0;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a non-passive wheel listener, so Ctrl/Cmd+wheel zooms the page instead of the app
  useEffect(() => {
    if (card === null) return;
    const listener = (event: WheelEvent) => onWheel(event);
    card.addEventListener("wheel", listener, { passive: false });
    return () => card.removeEventListener("wheel", listener);
  }, [card]);
  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (
          details.reason === "escape-key" &&
          (details.event.metaKey ||
            details.event.ctrlKey ||
            details.event.altKey ||
            details.event.shiftKey)
        ) {
          details.cancel();
          return;
        }
        props.onClose();
      }}
    >
      <DialogPopup
        variant="media"
        showCloseButton={false}
        bottomStickOnMobile={false}
        className="row-start-1"
        ref={holdPopup}
        initialFocus={popupRef}
      >
        <DialogTitle className="sr-only">{gt`Expanded ${{ title }} preview`}</DialogTitle>
        <div className="relative w-[min(95vw,140rem)]" onKeyDown={onKeyDown}>
          <Button
            aria-label={gt`Close`}
            size="icon-xs"
            variant="media-close"
            className="absolute right-0 -top-10 z-20"
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
          {/* Keep the measured width fixed when a page reflows just enough to toggle the scrollbar. */}
          <div
            ref={setCard}
            className="max-h-[min(88vh,calc(100vh-116px))] scrollbar-gutter-stable overflow-y-auto overscroll-contain rounded-xl border border-border bg-background p-4 shadow-2xl"
          >
            <div ref={measureBox} style={{ height }}>
              <HtmlRenderDocument
                key={props.src}
                frameRef={previewRef}
                src={props.src}
                title={title}
                threadRef={props.threadRef}
                className="block size-full outline-none"
                scale={scale}
                awaitingHeight={contentHeight === undefined}
                onContentHeight={(displayHeight) => {
                  setContentHeight(displayHeight);
                  // Focus given to a frame before its page arrives stays with the blank document
                  // the page replaces, so the popup holds it until the first height. A fast page
                  // sends that while focus is still where it was before the popup opened.
                  const active = document.activeElement;
                  if (
                    contentHeight === undefined &&
                    (active === popupRef.current || active === opener || active === document.body)
                  )
                    previewRef.current?.focus({ preventScroll: true });
                }}
                {...(props.onComplete ? { onComplete: props.onComplete } : {})}
                onCite={props.onCite}
                onAskInSideChat={props.onAskInSideChat}
                onSelectionHandled={props.onClose}
                onUnhandledEscape={props.onClose}
              />
            </div>
          </div>
          <div className="mx-auto mt-3 flex w-fit max-w-full min-w-0 items-center gap-2 rounded-full border border-border bg-card/85 py-1 ps-4 pe-1 text-card-foreground text-xs shadow-lg backdrop-blur-md">
            <span className="min-w-0 truncate text-muted-foreground" dir={textDirection(title)}>
              {title}
            </span>
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                aria-label={gt`Fit to window`}
                aria-pressed={fitting}
                data-pressed={fitting ? "" : undefined}
                size="sm-pill"
                variant="ghost"
                onClick={toggleFit}
              >
                <ScanIcon />
                {gt`Fit`}
              </Button>
              <Button
                aria-label={gt`Zoom out`}
                size="icon-sm-pill"
                variant="ghost"
                disabled={scale <= HTML_RENDER_MIN_SCALE}
                onClick={() => zoomBy(-1)}
              >
                <MinusIcon />
              </Button>
              <Button
                aria-label={gt`Reset zoom`}
                size="sm-pill"
                variant="ghost"
                className="min-w-14 justify-center"
                onClick={resetZoom}
              >
                <span className="tabular-nums">{Math.round(scale * 100)}%</span>
              </Button>
              <Button
                aria-label={gt`Zoom in`}
                size="icon-sm-pill"
                variant="ghost"
                disabled={scale >= HTML_RENDER_MAX_SCALE}
                onClick={() => zoomBy(1)}
              >
                <PlusIcon />
              </Button>
            </div>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
