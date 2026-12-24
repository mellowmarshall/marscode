import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";

const THREAD_FIND_IGNORE_SELECTOR = "[data-thread-find-ignore]";

export const mathByRange = new WeakMap<Range, readonly HTMLElement[]>();

interface FindRunNode {
  readonly node: Node;
  readonly start: number;
  readonly end: number;
  /** The DOM offset of each character of the node's shown text, when the two differ in length. */
  readonly domOffsets: readonly number[] | null;
}

/** A stretch of shown text that a phrase can match inside, with the text nodes that hold it. */
export interface FindRun {
  readonly text: string;
  readonly nodes: readonly FindRunNode[];
}

const COLLAPSIBLE_SPACE = /[ \t\n\r\f]/;

// Spaces collapse unless white-space preserves them; a detached element has no style and collapses.
const collapsesSpaces = (element: Element | null) =>
  element !== null && !/^(pre|pre-wrap|break-spaces)$/.test(getComputedStyle(element).whiteSpace);

// A text node's shown text: line breaks read as spaces, and collapsed space runs as one space.
function shownText(value: string, collapse: boolean, afterSpace: boolean) {
  if (!collapse && !value.includes("\r\n")) {
    return { text: value.replace(/\n/g, " "), domOffsets: null };
  }
  let text = "";
  const domOffsets: number[] = [];
  let space = afterSpace;
  for (let index = 0; index < value.length; index++) {
    const domOffset = index;
    let char = value[index]!;
    if (char === "\r" && value[index + 1] === "\n") {
      index++;
      char = "\n";
    }
    if (collapse && COLLAPSIBLE_SPACE.test(char)) {
      if (space) continue;
      space = true;
      char = " ";
    } else {
      space = false;
      if (char === "\n") char = " ";
    }
    text += char;
    domOffsets.push(domOffset);
  }
  domOffsets.push(value.length);
  return { text, domOffsets: text.length === value.length ? null : domOffsets };
}

/**
 * One element's shown text as runs. A phrase can cross inline elements but not blocks.
 * `collapseSpaces` reads whitespace runs as the one space the browser shows.
 */
export function collectFindRuns(
  scope: Element,
  collapseSpaces = false,
  includeMath = false,
): FindRun[] {
  const runs: FindRun[] = [];
  let text = "";
  let afterSpace = false;
  let nodes: FindRunNode[] = [];
  const flush = () => {
    if (nodes.length > 0) runs.push({ text, nodes });
    text = "";
    afterSpace = false;
    nodes = [];
  };
  const visit = (node: Node, inPre = false) => {
    const element = node.nodeType === 1 ? (node as Element) : null;
    const math = includeMath && element?.hasAttribute("data-markdown-math") === true;
    if (node.nodeType === 3 || math) {
      const standaloneDisplay =
        math &&
        element.getAttribute("data-markdown-math") === "display" &&
        element.parentElement?.tagName.toLowerCase() !== "p";
      if (standaloneDisplay) flush();
      const value = math
        ? (element.getAttribute("data-thread-find-math") ??
          element.querySelector("svg")?.getAttribute("aria-label") ??
          "")
        : (node.nodeValue ?? "");
      const parts = math && value.includes("\u001e") ? value.split("\u001e") : [value];
      for (let index = 0; index < parts.length; index++) {
        if (index > 0) flush();
        const part = parts[index]!;
        if (part.length > 0 || !math) {
          const start = text.length;
          const canCollapse = collapseSpaces && !inPre;
          const collapse =
            canCollapse &&
            (/[\t\r\f]|[ \n]{2}/.test(part) ||
              (afterSpace && COLLAPSIBLE_SPACE.test(part[0] ?? ""))) &&
            collapsesSpaces(node.parentElement);
          const shown = inPre
            ? { text: part, domOffsets: null }
            : shownText(part, collapse, afterSpace);
          // Checking the accumulated text would make V8 flatten the whole run for each token.
          if (canCollapse && shown.text.length > 0) afterSpace = shown.text.endsWith(" ");
          text += shown.text;
          nodes.push({ node, start, end: text.length, domOffsets: math ? null : shown.domOffsets });
        }
      }
      if (standaloneDisplay) flush();
      return;
    }
    if (element?.matches("svg")) return;
    if (element?.matches(`${THREAD_FIND_IGNORE_SELECTOR}, [role="toolbar"], .sr-only`)) {
      flush();
      return;
    }
    const tag = element?.tagName.toLowerCase() ?? "";
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    // A highlighted code block can have thousands of short token spans. Walk the
    // sibling chain directly instead of asking every node for a live NodeList.
    for (let child = node.firstChild; child; child = child.nextSibling) {
      visit(child, inPre || tag === "pre");
    }
    if (block) flush();
  };
  visit(scope);
  flush();
  return runs;
}

/** The DOM range of `length` characters at `offset` of a run's text. */
export function findRunRange(run: FindRun, offset: number, length: number): Range | null {
  const { nodes } = run;
  // The first node from `from` whose end is past `position`, or at it when `inclusive`.
  const nodeAt = (position: number, from: number, inclusive: boolean) => {
    let low = from;
    let high = nodes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const { end } = nodes[mid]!;
      if (inclusive ? end >= position : end > position) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const startIndex = nodeAt(offset, 0, false);
  const endIndex = nodeAt(offset + length, startIndex, true);
  const start = nodes[startIndex];
  const end = nodes[endIndex];
  if (!start || !end) return null;
  const domOffset = (entry: FindRunNode, position: number) =>
    entry.domOffsets?.[position - entry.start] ?? position - entry.start;
  const range = new Range();
  if (start.node.nodeType === 1) range.setStartBefore(start.node);
  else range.setStart(start.node, domOffset(start, offset));
  if (end.node.nodeType === 1) range.setEndAfter(end.node);
  else range.setEnd(end.node, domOffset(end, offset + length));
  let math: HTMLElement[] | null = null;
  for (let index = startIndex; index <= endIndex; index++) {
    const node = nodes[index]!.node;
    if (node.nodeType === 1) (math ??= []).push(node as HTMLElement);
  }
  if (math) mathByRange.set(range, math);
  return range;
}
