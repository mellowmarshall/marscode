import {
  addStrokePoint,
  openStrokePath,
  startStroke,
  strokeBounds,
  type StrokeGeometry,
} from "~/lib/annotationStroke";
import { resolveEventKeys } from "@t3tools/shared/keybindingMatching";
import { useGT } from "gt-react";
import { use, useEffect, useEffectEvent, useRef, useState, type PointerEvent } from "react";

import { isContextMenuOpen } from "../../contextMenuFallback";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { cn, isMacPlatform } from "~/lib/utils";
import { Input } from "../ui/input";
import { useCloseOnBack } from "../ui/open-popups";
import { ZoomableImageNaturalSize } from "./ZoomableImage";
import {
  arrowPath,
  flattenAnnotatedImage,
  LABEL_FONT_FAMILY,
  LABEL_FONT_WEIGHT,
  labelColors,
  labelDirection,
  labelOutlineWidth,
  positionLabel,
  PRIMARY_COLOR,
  resolveColor,
  type EditedImage,
  type ImageAnnotationStatus,
  type ImageAnnotationTarget,
  type LabelDraft,
  type Mark,
  type TextLabel,
} from "./imageAnnotationCanvas";
import { ImageAnnotationToolbar, type AnnotationTool } from "./ImageAnnotationToolbar";
import { isPressMove } from "~/lib/pressPointer";
import { textDirection } from "~/textDirection";

const TOOL_SHORTCUTS: Record<string, AnnotationTool> = {
  d: "draw",
  e: "erase",
  a: "arrow",
  t: "text",
};

interface ActiveStroke {
  readonly kind: "draw" | "arrow";
  readonly pointerId: number;
  readonly pointerType: string;
  readonly color: string;
  readonly width: number;
  readonly geometry: StrokeGeometry;
  readonly closedPaths: string[];
  readonly group: SVGGElement;
  path: SVGPathElement;
}

const SVG_NS = "http://www.w3.org/2000/svg";
// The browser panel's Draw tool paints 4 CSS pixels wide in its theme's primary color.
const STROKE_SCREEN_WIDTH = 4;
const LABEL_SCREEN_SIZE = 20;

function ImageTextLabel({ label }: { readonly label: TextLabel }) {
  const direction = labelDirection(label.text);
  return (
    <text
      x={label.x}
      y={label.y}
      fill={label.color}
      stroke={label.outline}
      strokeWidth={labelOutlineWidth(label.size)}
      fontFamily={LABEL_FONT_FAMILY}
      fontWeight={LABEL_FONT_WEIGHT}
      fontSize={label.size}
      direction={direction}
      textAnchor={direction === "rtl" ? "end" : "start"}
      className="whitespace-pre [paint-order:stroke]"
    >
      {label.text}
    </text>
  );
}

/**
 * Draws over an image in place: the surface covers the image exactly and the toolbar floats
 * above it, so nothing around the image moves while editing.
 */
export function ImageAnnotationOverlay({
  target,
  onStatusChange,
  onSaved,
  onExit,
}: {
  readonly target: ImageAnnotationTarget;
  readonly onStatusChange: (status: ImageAnnotationStatus) => void;
  readonly onSaved: (edited: EditedImage) => void;
  /** Leaves edit mode without changing the image. */
  readonly onExit: () => void;
}) {
  const gt = useGT();
  const ownerDocument = useOwnerWindow().document;
  const naturalSize = use(ZoomableImageNaturalSize);
  const [tool, setTool] = useState<AnnotationTool>("draw");
  const [color, setColor] = useState(PRIMARY_COLOR);
  const [marks, setMarks] = useState<ReadonlyArray<Mark>>([]);
  const [history, setHistory] = useState<ReadonlyArray<ReadonlyArray<Mark>>>([]);
  const [labelDraft, setLabelDraft] = useState<LabelDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const liveLayerRef = useRef<SVGGElement>(null);
  const activeStrokeRef = useRef<ActiveStroke | null>(null);
  const nextMarkIdRef = useRef(0);
  const labelInputRef = useRef<HTMLInputElement | null>(null);
  const doneButtonRef = useRef<HTMLButtonElement>(null);

  const attachLabelInput = (input: HTMLInputElement | null) => {
    labelInputRef.current = input;
    input?.focus({ preventScroll: true });
  };

  const showMarks = (next: ReadonlyArray<Mark>) => {
    setMarks(next);
    onStatusChange({
      dirty: next.length > 0 || activeStrokeRef.current !== null,
      saving,
    });
  };

  const commit = (next: ReadonlyArray<Mark>) => {
    setHistory((current) => [...current, marks]);
    showMarks(next);
  };

  const finishLabel = () => {
    if (!labelDraft) return marks;
    setLabelDraft(null);
    if (!labelDraft.mark) return marks;
    nextMarkIdRef.current += 1;
    const next = [...marks, labelDraft.mark];
    commit(next);
    return next;
  };

  const cancelLabel = () => {
    setLabelDraft(null);
    onStatusChange({ dirty: marks.length > 0, saving });
  };

  const dismissLabel = () => {
    cancelLabel();
    doneButtonRef.current?.focus({ preventScroll: true });
  };
  useCloseOnBack(labelDraft !== null, dismissLabel);

  const selectTool = (next: AnnotationTool) => {
    finishLabel();
    setTool(next);
  };

  const undo = () => {
    if (labelDraft) {
      cancelLabel();
      return;
    }
    const previous = history.at(-1);
    if (!previous || saving) return;
    setHistory(history.slice(0, -1));
    showMarks(previous);
  };

  const done = async () => {
    if (saving || activeStrokeRef.current) return;
    const next = finishLabel();
    if (next.length === 0) {
      onExit();
      return;
    }
    setSaving(true);
    setFailed(false);
    onStatusChange({ dirty: true, saving: true });
    const file = await flattenAnnotatedImage(target, next, naturalSize).catch(() => null);
    const edited = file ? await target.save(file).catch(() => null) : null;
    if (edited) {
      onSaved(edited);
      return;
    }
    setSaving(false);
    setFailed(true);
    onStatusChange({ dirty: true, saving: false });
  };

  const handleKey = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && labelDraft && !isContextMenuOpen()) {
      event.preventDefault();
      event.stopPropagation();
      dismissLabel();
      return;
    }
    const targetTag = isElementOfAnyWindow(event.target) ? event.target.tagName : null;
    if (targetTag === "INPUT") return;
    const isMac = isMacPlatform(navigator.platform);
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const otherMod = isMac ? event.ctrlKey : event.metaKey;
    if (mod && !otherMod && !event.altKey && !event.shiftKey && resolveEventKeys(event).has("z")) {
      event.preventDefault();
      undo();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    // Enter on a focused button presses that button instead.
    if (event.key === "Enter" && targetTag !== "BUTTON") {
      event.preventDefault();
      void done();
      return;
    }
    const key = surfaceShortcutKey(event);
    const shortcutTool =
      key !== null && Object.hasOwn(TOOL_SHORTCUTS, key)
        ? TOOL_SHORTCUTS[key as keyof typeof TOOL_SHORTCUTS]
        : undefined;
    if (shortcutTool) selectTool(shortcutTool);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for drawing keys anywhere in the preview and moves focus to Done so Enter saves
  useEffect(() => {
    doneButtonRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: globalThis.KeyboardEvent) => handleKey(event);
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") handleKey(event);
    };
    ownerDocument.addEventListener("keydown", onKeyDown);
    ownerDocument.addEventListener("keydown", onEscape, true);
    return () => {
      ownerDocument.removeEventListener("keydown", onKeyDown);
      ownerDocument.removeEventListener("keydown", onEscape, true);
    };
  }, [ownerDocument]);

  const toViewPoint = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = naturalSize.width / rect.width;
    return {
      x: Math.round((event.clientX - rect.left) * scale * 10) / 10,
      y: Math.round((event.clientY - rect.top) * scale * 10) / 10,
      scale,
    };
  };

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || saving || activeStrokeRef.current) return;
    doneButtonRef.current?.focus({ preventScroll: true });
    event.preventDefault();
    const { x, y, scale } = toViewPoint(event);
    if (tool === "erase") {
      const arrowId =
        event.target instanceof SVGPathElement ? event.target.dataset.arrow : undefined;
      const index = marks.findLastIndex((mark) => {
        if (mark.kind === "arrow") return arrowId === String(mark.id);
        if (arrowId !== undefined) return false;
        const { bounds } = mark;
        return (
          x >= bounds.x &&
          x <= bounds.x + bounds.width &&
          y >= bounds.y &&
          y <= bounds.y + bounds.height
        );
      });
      if (index >= 0) commit(marks.filter((_, candidate) => candidate !== index));
      return;
    }
    if (tool === "text") {
      finishLabel();
      setLabelDraft({
        anchor: { x, y },
        ...labelColors(color),
        size: LABEL_SCREEN_SIZE * scale,
        input: "",
        mark: null,
      });
      labelInputRef.current?.focus({ preventScroll: true });
      return;
    }
    const layer = liveLayerRef.current;
    if (!layer) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const strokeColor = resolveColor(color);
    const width = STROKE_SCREEN_WIDTH * scale;
    const group = document.createElementNS(SVG_NS, "g");
    group.setAttribute("stroke", strokeColor);
    group.setAttribute("stroke-width", String(width));
    const path = group.appendChild(document.createElementNS(SVG_NS, "path"));
    layer.appendChild(group);
    activeStrokeRef.current = {
      kind: tool,
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      color: strokeColor,
      width,
      geometry: startStroke({ x, y }),
      closedPaths: [],
      group,
      path,
    };
    onStatusChange({ dirty: true, saving });
  };

  // Strokes paint straight into the SVG on pointer input, so drawing never re-renders React.
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const active = activeStrokeRef.current;
    if (!active || !isPressMove(active, event)) return;
    const { x, y } = toViewPoint(event);
    if (active.kind === "arrow") {
      const path = arrowPath(active.geometry.points[0]!, { x, y }, active.width, naturalSize);
      active.path.setAttribute("d", path ?? "");
      return;
    }
    const closedPath = addStrokePoint(active.geometry, { x, y });
    if (closedPath) {
      active.path.setAttribute("d", closedPath);
      active.closedPaths.push(closedPath);
      active.path = active.group.appendChild(document.createElementNS(SVG_NS, "path"));
    }
    active.path.setAttribute("d", openStrokePath(active.geometry));
  };

  const finishStroke = (event: PointerEvent<SVGSVGElement>) => {
    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    activeStrokeRef.current = null;
    active.group.remove();
    const path =
      active.kind === "arrow"
        ? event.type === "pointerup" &&
          arrowPath(active.geometry.points[0]!, toViewPoint(event), active.width, naturalSize)
        : active.geometry.points.length >= 2 &&
          [...active.closedPaths, openStrokePath(active.geometry)].join(" ");
    if (!path) {
      onStatusChange({ dirty: marks.length > 0, saving });
      return;
    }
    nextMarkIdRef.current += 1;
    commit([
      ...marks,
      {
        ...(active.kind === "arrow"
          ? { kind: "arrow" }
          : { kind: "draw", bounds: strokeBounds(active.geometry, active.width) }),
        id: nextMarkIdRef.current,
        color: active.color,
        width: active.width,
        path,
      },
    ]);
  };

  return (
    <>
      <svg
        viewBox={`0 0 ${naturalSize.width} ${naturalSize.height}`}
        preserveAspectRatio="none"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-label={gt`Draw on ${{ name: target.name }}`}
        role="img"
        className={cn(
          "absolute inset-0 size-full touch-none rounded-lg",
          tool === "draw" || tool === "arrow"
            ? "cursor-crosshair"
            : tool === "text"
              ? "cursor-text"
              : "cursor-pointer",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={finishStroke}
        onPointerCancel={finishStroke}
        onLostPointerCapture={(event) => {
          if (event.target === event.currentTarget) finishStroke(event);
        }}
      >
        {marks.map((mark) =>
          mark.kind === "text" ? (
            <ImageTextLabel key={mark.id} label={mark} />
          ) : (
            <path
              key={mark.id}
              data-arrow={mark.kind === "arrow" ? mark.id : undefined}
              d={mark.path}
              stroke={mark.color}
              strokeWidth={mark.width}
            />
          ),
        )}
        {labelDraft?.mark && <ImageTextLabel label={labelDraft.mark} />}
        <g ref={liveLayerRef} />
      </svg>
      {labelDraft ? (
        <div
          className="absolute z-10 w-48 rounded-md bg-popover"
          style={{
            left: `clamp(0px, ${(labelDraft.anchor.x / naturalSize.width) * 100}%, calc(100% - 12rem))`,
            top:
              labelDraft.anchor.y > naturalSize.height / 2
                ? `max(0px, calc(${(labelDraft.anchor.y / naturalSize.height) * 100}% - 2.25rem))`
                : `calc(${(labelDraft.anchor.y / naturalSize.height) * 100}% + 1.75rem)`,
          }}
        >
          <Input
            ref={attachLabelInput}
            size="compact"
            aria-label={gt`Text label`}
            placeholder={gt`Text label`}
            dir={textDirection(labelDraft.input)}
            value={labelDraft.input}
            onChange={(event) => {
              const input = event.target.value;
              const mark = positionLabel(labelDraft, input, naturalSize, nextMarkIdRef.current + 1);
              setLabelDraft({ ...labelDraft, input, mark });
              if (Boolean(mark) !== Boolean(labelDraft.mark))
                onStatusChange({ dirty: mark !== null || marks.length > 0, saving });
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== "Enter")
                return;
              event.preventDefault();
              finishLabel();
              doneButtonRef.current?.focus({ preventScroll: true });
            }}
          />
        </div>
      ) : null}
      <ImageAnnotationToolbar
        tool={tool}
        color={color}
        canUndo={Boolean(labelDraft) || history.length > 0}
        saving={saving}
        failed={failed}
        doneButtonRef={doneButtonRef}
        onSelectTool={selectTool}
        onSelectColor={(swatch) => {
          setColor(swatch);
          if (tool === "erase") setTool("draw");
          setLabelDraft((current) => {
            if (!current) return null;
            const colors = labelColors(swatch);
            return {
              ...current,
              ...colors,
              mark: current.mark ? { ...current.mark, ...colors } : null,
            };
          });
        }}
        onUndo={undo}
        onDone={() => void done()}
      />
    </>
  );
}
