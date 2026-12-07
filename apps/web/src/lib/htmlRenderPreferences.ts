import { DEFAULT_INTERFACE_FONT_SIZE } from "@t3tools/contracts/settings";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_MAX_SCALE,
  HTML_RENDER_MIN_SCALE,
} from "@t3tools/shared/htmlRender";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../hooks/useLocalStorage";

export const HTML_RENDER_SCALE_CHOICES = [0.85, 1, 1.15, 1.25, 1.4, 1.5, 1.75, 2] as const;

const HtmlRenderScalePreferenceSchema = Schema.Literals(["auto", ...HTML_RENDER_SCALE_CHOICES]);
type HtmlRenderScalePreference = typeof HtmlRenderScalePreferenceSchema.Type;

export const DEFAULT_HTML_RENDER_SCALE: HtmlRenderScalePreference = "auto";
const HTML_RENDER_SCALE_STORAGE_KEY = "t3code:html-render-scale:v1";

const HTML_RENDER_ZOOM_STEP = 0.25;
const WIDE_FRAME_WIDTH = 840;
const WIDE_FRAME_REFERENCE_WIDTH = 780;
const WIDE_FRAME_MAX_BOOST = 1.22;
const FIT_MIN_INLINE_WIDTH = 620;
const FIT_MAX_INLINE_WIDTH = 960;
const FIT_MIN_LAYOUT_WIDTH = 740;
const FIT_MIN_BOOST = 1.12;
const FIT_MAX_BOOST = 1.65;

export function useHtmlRenderScalePreference(): [
  HtmlRenderScalePreference,
  (
    value:
      | HtmlRenderScalePreference
      | ((current: HtmlRenderScalePreference) => HtmlRenderScalePreference),
  ) => void,
] {
  return useLocalStorage(
    HTML_RENDER_SCALE_STORAGE_KEY,
    DEFAULT_HTML_RENDER_SCALE,
    HtmlRenderScalePreferenceSchema,
  );
}

const clamp = (value: number, minimum: number, maximum: number) =>
  Math.max(minimum, Math.min(maximum, value));

const roundHtmlRenderScale = (value: number, step = 0.05) =>
  Math.round(Math.round(value / step) * step * 100) / 100;

function clampHtmlRenderZoom(value: number): number {
  return clamp(roundHtmlRenderScale(value, 0.01), HTML_RENDER_MIN_SCALE, HTML_RENDER_MAX_SCALE);
}

/**
 * Auto follows the interface font size and lifts gently in frames wider than the reply column;
 * an explicit choice multiplies the interface scale.
 */
export function resolveHtmlRenderBaseScale(input: {
  readonly preference: HtmlRenderScalePreference;
  readonly fontSizeInterface: number;
  readonly containerWidth?: number | undefined;
}): number {
  const interfaceScale = input.fontSizeInterface / DEFAULT_INTERFACE_FONT_SIZE;
  if (input.preference !== "auto") {
    return clampHtmlRenderZoom(interfaceScale * input.preference);
  }
  const width = input.containerWidth ?? HTML_RENDER_COLUMN_WIDTH;
  const wideBoost =
    width > WIDE_FRAME_WIDTH
      ? Math.min(WIDE_FRAME_MAX_BOOST, width / WIDE_FRAME_REFERENCE_WIDTH)
      : 1;
  return roundHtmlRenderScale(clamp(Math.max(interfaceScale, wideBoost), 0.75, 2));
}

export function stepHtmlRenderZoom(current: number, direction: 1 | -1): number {
  const snapped = Math.round(current / HTML_RENDER_ZOOM_STEP) * HTML_RENDER_ZOOM_STEP;
  return clampHtmlRenderZoom(snapped + direction * HTML_RENDER_ZOOM_STEP);
}

export function htmlRenderFitScale(input: {
  readonly width: number;
  readonly inlineWidth: number;
  readonly inlineScale: number;
}): number {
  const referenceWidth = clamp(input.inlineWidth, FIT_MIN_INLINE_WIDTH, FIT_MAX_INLINE_WIDTH);
  const widthRatio = input.width / referenceWidth;
  const layoutBound = input.width / FIT_MIN_LAYOUT_WIDTH;
  const minScale = clampHtmlRenderZoom(input.inlineScale);
  const maxScale = Math.min(
    HTML_RENDER_MAX_SCALE,
    Math.max(minScale, Math.min(minScale * FIT_MAX_BOOST, layoutBound)),
  );
  return roundHtmlRenderScale(clamp(widthRatio, minScale, maxScale));
}

export function shouldFitHtmlRender(width: number, inlineWidth: number, inlineScale = 1): boolean {
  const baseScale = clampHtmlRenderZoom(inlineScale);
  return (
    htmlRenderFitScale({ width, inlineWidth, inlineScale: baseScale }) + 1e-9 >=
    baseScale * FIT_MIN_BOOST
  );
}
