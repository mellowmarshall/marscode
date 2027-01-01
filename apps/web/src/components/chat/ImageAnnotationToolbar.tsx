import { useGT } from "gt-react";
import { EraserIcon, MoveUpRightIcon, PencilIcon, TypeIcon, Undo2Icon } from "lucide-react";
import type { RefObject } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { PRIMARY_COLOR, STROKE_COLORS } from "./imageAnnotationCanvas";

export type AnnotationTool = "draw" | "erase" | "arrow" | "text";

export function ImageAnnotationToolbar({
  tool,
  color,
  canUndo,
  saving,
  failed,
  doneButtonRef,
  onSelectTool,
  onSelectColor,
  onUndo,
  onDone,
}: {
  readonly tool: AnnotationTool;
  readonly color: string;
  readonly canUndo: boolean;
  readonly saving: boolean;
  readonly failed: boolean;
  readonly doneButtonRef: RefObject<HTMLButtonElement | null>;
  readonly onSelectTool: (tool: AnnotationTool) => void;
  readonly onSelectColor: (color: string) => void;
  readonly onUndo: () => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const colorLabels: Record<string, string> = {
    [PRIMARY_COLOR]: gt`Theme color`,
    "#ef4444": gt({ context: "stroke color" })`Red`,
    "#f59e0b": gt({ context: "stroke color" })`Orange`,
    "#22c55e": gt({ context: "stroke color" })`Green`,
    "#ffffff": gt({ context: "stroke color" })`White`,
    "#000000": gt({ context: "stroke color" })`Black`,
  };

  return (
    /* Floats above the image and takes no layout space, so entering edit mode moves nothing. */
    <div className="absolute bottom-full left-1/2 z-10 mb-2 flex w-max max-w-[calc(100vw-7rem)] -translate-x-1/2 flex-col items-center gap-1 rounded-lg border border-border bg-popover/95 p-1 text-popover-foreground shadow-lg backdrop-blur-xl">
      <div className="flex flex-wrap items-center justify-center gap-1">
        <ToggleGroup
          variant="default"
          size="sm"
          aria-label={gt`Drawing tool`}
          value={[tool]}
          onValueChange={(values) => {
            const next = values[0];
            if (next) onSelectTool(next as AnnotationTool);
          }}
        >
          <ToggleGroupItem value="draw" aria-label={gt`Draw freehand (D)`}>
            <PencilIcon />
            <span className="max-sm:sr-only">
              {gt({ context: "drawing tool, freehand pen" })`Draw`}
            </span>
          </ToggleGroupItem>
          <ToggleGroupItem value="arrow" aria-label={gt`Draw an arrow (A)`}>
            <MoveUpRightIcon />
            <span className="max-lg:sr-only">{gt`Arrow`}</span>
          </ToggleGroupItem>
          <ToggleGroupItem value="text" aria-label={gt`Add a text label (T)`}>
            <TypeIcon />
            <span className="max-lg:sr-only">{gt`Text`}</span>
          </ToggleGroupItem>
          <ToggleGroupItem value="erase" aria-label={gt`Erase a stroke (E)`}>
            <EraserIcon />
            <span className="max-sm:sr-only">
              {gt({ context: "drawing tool, removes a stroke" })`Erase`}
            </span>
          </ToggleGroupItem>
        </ToggleGroup>
        <div role="radiogroup" aria-label={gt`Stroke color`} className="flex items-center px-1">
          {STROKE_COLORS.map((swatch, index) => (
            <button
              key={swatch}
              type="button"
              role="radio"
              aria-checked={color === swatch}
              aria-label={colorLabels[swatch]}
              tabIndex={color === swatch ? 0 : -1}
              onKeyDown={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                const previous = event.key === "ArrowLeft" || event.key === "ArrowUp";
                if (!previous && event.key !== "ArrowRight" && event.key !== "ArrowDown") return;
                event.preventDefault();
                const count = STROKE_COLORS.length;
                const next = (index + (previous ? -1 : 1) + count) % count;
                const button =
                  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                    '[role="radio"]',
                  )[next];
                button?.focus();
                button?.click();
              }}
              onClick={() => onSelectColor(swatch)}
              className={cn(
                "flex size-7 items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                color === swatch &&
                  "bg-accent forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
              )}
            >
              <span
                className="size-4 rounded-full ring-1 ring-foreground/20 ring-inset forced-color-adjust-none"
                style={{ background: swatch }}
              />
            </button>
          ))}
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={onUndo}
          disabled={!canUndo || saving}
          aria-label={gt`Undo`}
        >
          <Undo2Icon />
          <span className="max-sm:sr-only">{gt`Undo`}</span>
        </Button>
        <Button ref={doneButtonRef} size="sm" onClick={onDone} disabled={saving}>
          {gt`Done`}
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="px-2 pb-1 text-xs text-destructive">
          {gt`The drawing could not be saved. Try again or cancel.`}
        </p>
      ) : null}
    </div>
  );
}
