import type { ScopedThreadRef } from "@t3tools/contracts";
import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import type { Nodes } from "hast";
import { useRef, type KeyboardEventHandler } from "react";

import { Spinner } from "~/components/ui/spinner";
import { useClientSettings } from "~/hooks/useSettings";
import { wordsHast } from "~/markdown/wordsHast";
import {
  type MarkdownFileLinkMeta,
  normalizeMarkdownLinkHrefKey,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
} from "~/markdown-links";
import { FileMarkdownPreview, fileMarkdownBaseDir } from "./FileMarkdownPreview";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "@t3tools/shared/fileLinks";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { chatMarkdownImageSource } from "@t3tools/shared/markdownHast";
import {
  isMarkdownFileLinkLabel,
  shouldRenderMarkdownImageAsFileLink,
} from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import {
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  type MarkdownChunk,
  withMarkdownDefinitions,
} from "@t3tools/shared/markdownChunks";

const ESTIMATED_LINE_PX = 24;

interface LinkBase {
  readonly cwd: string;
  readonly dir: string;
}

function plainText(node: Nodes): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element" && node.type !== "root") return "";
  return node.children.map(plainText).join("");
}

/** The file a link, image or inline code span links to, as ChatMarkdown renders it as a chip. */
function fileChipMeta(node: Nodes, base: LinkBase): MarkdownFileLinkMeta | null {
  if (node.type !== "element") return null;
  if (node.tagName === "a" && typeof node.properties.href === "string") {
    const href = normalizeMarkdownLinkHrefKey(node.properties.href);
    return href ? resolveMarkdownFileLinkMeta(href, base.cwd, base.dir) : null;
  }
  if (node.tagName === "code" && node.properties.dataInlineCode != null) {
    return resolveInlineCodeFileLinkMeta(plainText(node), base.cwd, base.dir);
  }
  if (node.tagName === "img") {
    const source = chatMarkdownImageSource(node.properties);
    if (!source) return null;
    const image = classifyMarkdownImageSource(source.classifiedSrc, base.dir);
    return shouldRenderMarkdownImageAsFileLink(image, mediaKindFromPath(source.classifiedSrc))
      ? resolveMarkdownFileLinkMeta(source.authoredSrc, base.cwd, base.dir)
      : null;
  }
  return null;
}

/**
 * The text ChatMarkdown shows for `markdown`, as find reads it from the DOM. Blocks are joined by
 * "\0", not whitespace, so query spaces never match across blocks. File chips are included; other
 * labels components add are missing, and a mounted piece's own count corrects that.
 */
export function renderedMarkdownText(markdown: string, math: boolean, base: LinkBase): string {
  const root = wordsHast(markdown, {
    math,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  });
  const chips = new Map<Nodes, MarkdownFileLinkMeta>();
  const collect = (node: Nodes) => {
    const meta = fileChipMeta(node, base);
    if (meta) chips.set(node, meta);
    if (node.type === "element" || node.type === "root") node.children.forEach(collect);
  };
  collect(root);
  const parentSuffixByPath = buildFileLinkParentSuffixByPath(
    [...chips.values()].map((meta) => meta.filePath),
  );
  const chipLabel = (meta: MarkdownFileLinkMeta) =>
    fileLinkLabel(
      {
        path: meta.filePath,
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        ...(meta.column !== undefined ? { column: meta.column } : {}),
        ...(meta.endLine !== undefined ? { endLine: meta.endLine } : {}),
      },
      parentSuffixByPath,
    );

  const blocks: string[] = [];
  let text = "";
  const flush = () => {
    if (text) blocks.push(text);
    text = "";
  };
  const visit = (node: Nodes, inPre: boolean) => {
    if (node.type === "text") {
      if (inPre) text += node.value;
      else {
        const value = node.value.replace(/[ \t\n\r\f]+/g, " ");
        text += text.endsWith(" ") && value.startsWith(" ") ? value.slice(1) : value;
      }
      return;
    }
    if (node.type !== "element" && node.type !== "root") return;
    const tag = node.type === "element" ? node.tagName : "";
    if (tag === "svg") return;
    // Text only screen readers get, such as the footnotes heading, is not shown, so find skips it.
    const className = node.type === "element" ? node.properties.className : undefined;
    if (Array.isArray(className) && className.includes("sr-only")) {
      flush();
      return;
    }
    const meta = chips.get(node);
    if (meta) {
      const chip = chipLabel(meta);
      if (tag === "code" || tag === "img") {
        text += chip;
        return;
      }
      const href = node.type === "element" ? String(node.properties.href) : "";
      // A link labelled with its own path shows only the chip; any other label precedes it.
      if (!isMarkdownFileLinkLabel(plainText(node), normalizeMarkdownLinkHrefKey(href))) {
        for (const child of node.children) visit(child, inPre);
        text += " ";
      }
      text += chip;
      return;
    }
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    for (const child of node.children) visit(child, inPre || tag === "pre");
    if (block) flush();
  };
  visit(root, false);
  flush();
  return blocks.join("\0");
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

  // Mirrors what renderItem shows for the piece; links resolve as FileMarkdownPreview's do.
  const linkBase: LinkBase = {
    cwd: props.cwd,
    dir: fileMarkdownBaseDir(props.cwd, props.relativePath),
  };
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
        linkBase,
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
