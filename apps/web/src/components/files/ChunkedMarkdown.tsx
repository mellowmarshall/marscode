import type { ScopedThreadRef } from "@t3tools/contracts";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import type { Nodes } from "hast";
import { useRef, type KeyboardEventHandler } from "react";

import { Spinner } from "~/components/ui/spinner";
import { useClientSettings } from "~/hooks/useSettings";
import { wordsHast } from "~/markdown/wordsHast";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import {
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  type MarkdownChunk,
  withMarkdownDefinitions,
} from "@t3tools/shared/markdownChunks";

const ESTIMATED_LINE_PX = 24;

/**
 * The text ChatMarkdown shows for `markdown`, one line per block, as find reads it from the DOM.
 * Chips and labels that components add are missing; a mounted piece's own count corrects that.
 */
function renderedMarkdownText(markdown: string, math: boolean): string {
  const blocks: string[] = [];
  let text = "";
  const flush = () => {
    if (text) blocks.push(text);
    text = "";
  };
  const visit = (node: Nodes, inPre: boolean) => {
    if (node.type === "text") {
      text += inPre ? node.value : node.value.replace(/\r?\n/g, " ");
      return;
    }
    if (node.type !== "element" && node.type !== "root") return;
    const tag = node.type === "element" ? node.tagName : "";
    if (tag === "svg") return;
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    for (const child of node.children) visit(child, inPre || tag === "pre");
    if (block) flush();
  };
  visit(
    wordsHast(markdown, {
      math,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions: {},
    }),
    false,
  );
  flush();
  return blocks.join("\n");
}

// A piece's shown text for find, parsed once. Splitting a file again makes new chunk objects,
// so entries for old text are dropped with them.
const findTextByPiece = new WeakMap<object, string>();

interface ChunkItem {
  readonly index: number;
  readonly start: number;
  readonly chunk: MarkdownChunk;
}

/** Renders Markdown pieces in a virtualized list; task offsets are file offsets. */
export function ChunkedMarkdown(props: {
  readonly chunks: readonly MarkdownChunk[];
  /** Link definitions from the whole file, so references resolve across pieces. */
  readonly definitions: string;
  /** Shows a spinner after the last chunk while more of the file streams in. */
  readonly loading?: boolean;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { chunks, onTaskListChange } = props;
  const items: ChunkItem[] = [];
  let start = 0;
  let lines = 0;
  for (const [index, chunk] of chunks.entries()) {
    items.push({ index, start, chunk });
    lines += chunk.lines;
    start += chunk.text.length + 1;
  }
  const listRef = useRef<LegendListRef | null>(null);
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const fileKey = `${props.threadRef.environmentId}\0${props.threadRef.threadId}\0${props.cwd}\0${props.relativePath}`;

  // Mirrors what renderItem shows for the piece.
  const findText = (row: number) => {
    const item = items[row];
    if (!item) return "";
    let text = findTextByPiece.get(item.chunk);
    if (text !== undefined) return text;
    if (item.chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
      text = item.chunk.text;
    } else {
      text = renderedMarkdownText(
        maskMarkdownFrontmatter(withMarkdownDefinitions(item.chunk.text, props.definitions)),
        math,
      );
    }
    findTextByPiece.set(item.chunk, text);
    return text;
  };

  const list = (
    <div
      // Clicking the text focuses the preview, so Select All stays inside it.
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      onKeyDown={props.onKeyDown}
      onCopy={(event) => {
        // Select All only reaches rendered pieces; copying all of it copies the whole file.
        const list = event.currentTarget.firstElementChild;
        if (!list || !window.getSelection()?.containsNode(list)) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", chunks.map((chunk) => chunk.text).join("\n"));
      }}
    >
      <LegendList<ChunkItem>
        ref={listRef}
        data={items}
        extraData={props.definitions}
        keyExtractor={(item) => String(item.index)}
        estimatedItemSize={(lines / Math.max(items.length, 1)) * ESTIMATED_LINE_PX}
        drawDistance={800}
        recycleItems={false}
        className="h-full scrollbar-gutter-both"
        contentContainerClassName="py-5"
        ListFooterComponent={
          props.loading ? (
            <div className="flex justify-center py-4">
              <Spinner size="md" tone="muted" />
            </div>
          ) : null
        }
        renderItem={({ item }) => (
          <div className="pb-5" data-markdown-find-row={item.index}>
            {item.chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS ? (
              // One block this long (a huge fence or HTML block) is too slow to parse.
              <pre className="mx-auto max-w-4xl overflow-x-auto px-6 font-mono text-xs whitespace-pre">
                {item.chunk.text}
              </pre>
            ) : (
              <FileMarkdownPreview
                text={withMarkdownDefinitions(item.chunk.text, props.definitions)}
                cwd={props.cwd}
                relativePath={props.relativePath}
                threadRef={props.threadRef}
                workspaceMutationId={props.workspaceMutationId}
                className="mx-auto max-w-4xl px-6"
                onTaskListChange={
                  onTaskListChange &&
                  ((input) =>
                    onTaskListChange({
                      markerOffset: item.start + input.markerOffset,
                      checked: input.checked,
                    }))
                }
              />
            )}
          </div>
        )}
      />
    </div>
  );

  return (
    <RenderedMarkdownFind
      fileKey={fileKey}
      content={chunks}
      rowCount={items.length}
      rowText={findText}
      loading={props.loading === true}
      showRow={(row) =>
        listRef.current?.scrollToIndex({ index: row, viewPosition: 0, animated: false })
      }
    >
      {list}
    </RenderedMarkdownFind>
  );
}
