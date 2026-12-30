import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { findMatchRect, splitMathRange } from "~/components/chat/threadFindHighlights";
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
  /** The registered text ranges of the row's matches; none when there are too many. */
  readonly painted: readonly Range[];
  /** Typeset formula elements touched by the row's painted matches. */
  readonly paintedMath: ReadonlySet<HTMLElement>;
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
  const runs = collectFindRuns(row, true, true);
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
  const paintedMath = new Set<HTMLElement>();
  if (offsets.length <= MAX_PAINTED_PER_ROW) {
    for (let index = 0; index < offsets.length; index++) {
      const range = matchRange({ runs, offsets, lengths, runStarts }, index);
      if (!range) continue;
      const parts = splitMathRange(range);
      painted.push(...parts.text);
      for (const element of parts.math) paintedMath.add(element);
    }
  }
  return { runs, offsets, lengths, runStarts, painted, paintedMath };
}

/** The first match whose bottom is below `top`, or the match count when there is none. */
export function firstMatchBelow(row: Element, matches: RowMatches, top: number): number {
  const count = matches.offsets.length;
  const isBelow = (index: number) => {
    const range = matchRange(matches, index);
    return range !== null && findMatchRect(range, row).bottom > top;
  };
  if (count <= MAX_SCANNED_FOR_VIEW) {
    for (let index = 0; index < count; index++) if (isBelow(index)) return index;
    return count;
  }
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (isBelow(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

// File searches in the same window share registrations but remove only their own ranges.
export function fileFindHighlights(doc: Document) {
  const view = doc.defaultView;
  const highlights = view?.CSS.highlights;
  if (!highlights || !view?.Highlight) return null;
  const register = (name: string, priority: number) => {
    const existing = highlights.get(name);
    if (existing) return existing;
    const highlight = new view.Highlight();
    highlight.priority = priority;
    highlights.set(name, highlight);
    return highlight;
  };
  return { all: register("t3-file-find", 0), active: register("t3-file-find-active", 1) };
}

/** Scrolls every scroller around a match, such as the list and a wide code block, to show it. */
export function scrollRangeIntoView(range: Range, surface: HTMLElement) {
  for (
    let element =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement;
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
