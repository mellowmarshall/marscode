import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { collectFindRuns, type FindRun, findRunRange } from "~/components/chat/threadFindRuns";

export const ROW_SELECTOR = "[data-markdown-find-row]";
// A revealed match keeps this distance from the scroller's edges.
const REVEAL_MARGIN_PX = 24;
// Blink rebuilds every registered range on a DOM or style change, and one letter in a large
// code fence matches tens of thousands of times. A row with more matches than this shows only
// the active one; its other matches stay numbers, and are still counted and stepped through.
const MAX_PAINTED_PER_ROW = 2000;
// Up to this many matches, the first one in view is found exactly. Above it, by bisection.
const MAX_SCANNED_FOR_VIEW = 64;

/** One mounted row's matches. No object per match: a dense row has too many. */
export interface RowMatches {
  readonly runs: readonly FindRun[];
  /** Each match's offset in the text of its run. */
  readonly offsets: Int32Array;
  /** Each match's length, as whitespace in the query matches any run of it. */
  readonly lengths: Int32Array;
  /** The index of each run's first match, then the row's match count. */
  readonly runStarts: Int32Array;
  /** The registered ranges of the row's matches; none when there are too many. */
  readonly painted: readonly Range[];
}

export function matchRange(
  matches: Pick<RowMatches, "runs" | "offsets" | "lengths" | "runStarts">,
  index: number,
): Range | null {
  const { runStarts } = matches;
  // The last run that starts at or before the match.
  let low = 0;
  let high = matches.runs.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (runStarts[mid]! <= index) low = mid;
    else high = mid - 1;
  }
  const run = matches.runs[low];
  return run ? findRunRange(run, matches.offsets[index]!, matches.lengths[index]!) : null;
}

export function indexRowMatches(row: Element, query: string): RowMatches {
  const runs = collectFindRuns(row, true);
  const foundLengths = runs.map((): number[] => []);
  const found = runs.map((run, index) =>
    findThreadSearchOccurrences(run.text, query, foundLengths[index]),
  );
  const runStarts = new Int32Array(runs.length + 1);
  for (const [index, offsets] of found.entries()) {
    runStarts[index + 1] = runStarts[index]! + offsets.length;
  }
  const offsets = new Int32Array(runStarts[runs.length]!);
  const lengths = new Int32Array(offsets.length);
  for (const [index, runOffsets] of found.entries()) {
    offsets.set(runOffsets, runStarts[index]!);
    lengths.set(foundLengths[index]!, runStarts[index]!);
  }
  const painted: Range[] = [];
  if (offsets.length <= MAX_PAINTED_PER_ROW) {
    for (let index = 0; index < offsets.length; index++) {
      const range = matchRange({ runs, offsets, lengths, runStarts }, index);
      if (range) painted.push(range);
    }
  }
  return { runs, offsets, lengths, runStarts, painted };
}

/** The first match whose bottom is below `top`, or the match count when there is none. */
export function firstMatchBelow(matches: RowMatches, top: number): number {
  const count = matches.offsets.length;
  const isBelow = (index: number) =>
    (matchRange(matches, index)?.getBoundingClientRect().bottom ?? 0) > top;
  if (count <= MAX_SCANNED_FOR_VIEW) {
    for (let index = 0; index < count; index++) if (isBelow(index)) return index;
    return count;
  }
  // A hidden match, such as one in a diagram's searchable source, has an empty box out of order.
  const firstShown = (index: number, end: number): [number, DOMRect | null] => {
    for (; index < end; index++) {
      const rect = matchRange(matches, index)?.getBoundingClientRect();
      if (rect?.height) return [index, rect];
    }
    return [end, null];
  };
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const [probe, rect] = firstShown(mid, high);
    if (!rect || rect.bottom > top) high = mid;
    else low = probe + 1;
  }
  return firstShown(low, count)[0];
}

let fileHighlights: { readonly all: Highlight; readonly active: Highlight } | null = null;

// Every file Find adds and removes only its own ranges here. The registrations stay, and the
// names differ from thread find's, so closing one search never clears another.
export function fileFindHighlights() {
  if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") {
    return null;
  }
  if (!fileHighlights) {
    fileHighlights = { all: new Highlight(), active: new Highlight() };
    // The active match is in both, and must show as active.
    fileHighlights.active.priority = 1;
    CSS.highlights.set("t3-file-find", fileHighlights.all);
    CSS.highlights.set("t3-file-find-active", fileHighlights.active);
  }
  return fileHighlights;
}

/** Scrolls every scroller around a match, such as the list and a wide code block, to show it. */
export function scrollRangeIntoView(range: Range, surface: HTMLElement) {
  for (
    let element = range.startContainer.parentElement;
    element && element !== surface;
    element = element.parentElement
  ) {
    const { overflowX, overflowY } = getComputedStyle(element);
    const scrollsY = /auto|scroll/.test(overflowY) && element.scrollHeight > element.clientHeight;
    const scrollsX = /auto|scroll/.test(overflowX) && element.scrollWidth > element.clientWidth;
    if (!scrollsY && !scrollsX) continue;
    const match = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (
      scrollsY &&
      (match.top < box.top + REVEAL_MARGIN_PX || match.bottom > box.bottom - REVEAL_MARGIN_PX)
    ) {
      element.scrollTop += match.top - box.top - box.height / 3;
    }
    if (scrollsX && (match.left < box.left || match.right > box.right)) {
      element.scrollLeft += match.left - box.left - box.width / 3;
    }
  }
}
