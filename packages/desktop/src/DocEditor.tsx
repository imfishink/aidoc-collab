import { Extension } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import { Markdown } from "@tiptap/markdown";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { MessageSquarePlus } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { GROUP_COLOR_PALETTE } from "@aidoc-collab/shared";
import type { ReasonGroup, RevisionItem } from "@aidoc-collab/shared";
import { mapVisible, revisionRange, updateRaw } from "./revisions";
import type { humanWorking } from "./revisions";
import type { Range } from "./revisions";

interface Props {
  base: string;
  markdown: string;
  items: RevisionItem[];
  groups: ReasonGroup[];
  humanView: ReturnType<typeof humanWorking> | undefined;
  feedbackAnchors: { id: string; range: Range }[];
  editable: boolean;
  active: string | null;
  linked: ReadonlySet<string>;
  onHover: (target: string | null) => void;
  onFocus: (id: string) => void;
  onChange: (markdown: string) => void;
  onComment: (range: Range) => void;
}

const revisionKey = new PluginKey<DecorationSet>("aidoc-revisions");
const Revisions = Extension.create({
  name: "aidocRevisions",
  addProseMirrorPlugins() {
    return [new Plugin({
      key: revisionKey,
      state: {
        init: () => DecorationSet.empty,
        apply(transaction, current) {
          return transaction.getMeta(revisionKey) ?? current.map(transaction.mapping, transaction.doc);
        },
      },
      props: { decorations: (state) => revisionKey.getState(state) },
    })];
  },
});

function viewMap(doc: ProseMirrorNode, markdown: string) {
  const pieces: { from: number; to: number; pos: number }[] = [];
  let visible = "";
  doc.descendants((node, pos) => {
    if (node.isTextblock && visible) visible += "\n";
    if (node.isText || node.type.name === "hardBreak") {
      const text = node.text ?? "\n";
      pieces.push({ from: visible.length, to: visible.length + text.length, pos });
      visible += text;
    }
  });
  const map = mapVisible(markdown, visible);
  return {
    spans({ start, end }: Range) {
      const from = map.fromMarkdown(start, 1);
      const to = map.fromMarkdown(end, -1);
      if (from >= to) return [];
      return pieces.flatMap((piece) => {
        const left = Math.max(from, piece.from);
        const right = Math.min(to, piece.to);
        if (left >= right) return [];
        return [{ from: piece.pos + left - piece.from, to: piece.pos + right - piece.from }];
      }).reduce<{ from: number; to: number }[]>((spans, span) => {
        const previous = spans.at(-1);
        if (previous?.to === span.from) previous.to = span.to;
        else spans.push(span);
        return spans;
      }, []);
    },
    point(offset: number, direction: -1 | 1) {
      const position = map.fromMarkdown(offset, direction);
      const piece = direction < 0 ? pieces.findLast(({ from }) => from < position) : pieces.find(({ to }) => to > position);
      if (!piece) {
        const last = pieces.at(-1);
        if (direction < 0) return pieces[0]?.pos ?? 1;
        return last ? last.pos + last.to - last.from : 1;
      }
      return piece.pos + Math.max(0, Math.min(position, piece.to) - piece.from);
    },
    source(from: number, to: number) {
      const first = pieces.find((piece) => from < piece.pos + piece.to - piece.from);
      const last = pieces.findLast((piece) => to > piece.pos);
      if (!first || !last) return null;
      const start = map.toMarkdown(first.from + Math.max(0, from - first.pos), 1);
      const end = map.toMarkdown(last.from + Math.min(last.to - last.from, to - last.pos), -1);
      return start < end ? { start, end } : null;
    },
  };
}

function decorations(editor: Editor, props: Pick<Props, "base" | "markdown" | "items" | "groups" | "humanView" | "feedbackAnchors" | "active" | "linked">) {
  const doc = editor.state.doc;
  if (!props.items.length && !props.feedbackAnchors.length) return DecorationSet.empty;
  const map = viewMap(doc, props.markdown);
  const list: Decoration[] = [];
  function inline(span: Range, kind: string, id: string, color: string) {
    const spans = map.spans(span);
    for (const { from, to } of spans) {
      list.push(Decoration.inline(from, to, {
        class: "revision " + kind + (props.active === id ? " hot" : props.linked.has(id) ? " linked" : ""),
        style: "--reason-color:" + color,
        "data-revision": id,
      }));
    }
    return spans.length > 0;
  }
  for (const [index, item] of props.items.entries()) {
    const range = revisionRange(props.base, item);
    if (!range) continue;
    const group = item.author === "ai" ? props.groups.find(({ id }) => id === item.groupId) : undefined;
    const color = group ? GROUP_COLOR_PALETTE[group.color] : "#9AA0AC";
    const label = group?.label ?? String(index + 1);
    const widget = (point: number, text: string, kind: string, badge: boolean, side: number) => {
      const content = document.createElement("span");
      content.className = "revision-widget";
      content.dataset.revision = item.id;
      content.style.setProperty("--reason-color", color);
      if (text) {
        const fragment = document.createElement("span");
        fragment.className = "revision " + kind;
        fragment.textContent = text;
        content.append(fragment);
      }
      if (badge) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "revision-badge";
        button.setAttribute("aria-label", "定位原因 " + label);
        button.textContent = label;
        content.append(button);
      }
      list.push(Decoration.widget(point, content, {
        side,
        key: item.id + ":" + kind + ":" + text + ":" + label + ":" + color,
      }));
    };

    if (item.kind === "comment") {
      const selected = props.humanView?.toWorking(range) ?? range;
      inline(selected, "commented", item.id, color);
      widget(map.point(selected.end, -1), "", "", true, 1);
    } else if (props.humanView) {
      const proposed = props.humanView.ranges.get(item.id);
      if (!proposed) continue;
      if (item.originalText) {
        widget(map.point(proposed.start, 1), item.originalText, "removed", !item.proposedText, -1);
      }
      if (item.proposedText) {
        inline(proposed, "added", item.id, color);
        widget(map.point(proposed.end, -1), "", "", true, 1);
      }
    } else {
      if (item.kind !== "insert") inline(range, "removed", item.id, color);
      widget(map.point(range.end, -1), item.proposedText, "added", true, 1);
    }
  }
  for (const { id, range } of props.feedbackAnchors) {
    const color = "#a38e7d";
    if (inline(range, "rejected-anchor", id, color)) continue;
    const marker = document.createElement("button");
    marker.type = "button";
    marker.className = "revision-widget rejection-marker";
    marker.dataset.revision = id;
    marker.style.setProperty("--reason-color", color);
    marker.setAttribute("aria-label", "定位拒绝反馈");
    list.push(Decoration.widget(map.point(range.start, 1), marker, { key: id, side: 1 }));
  }
  return DecorationSet.create(doc, list);
}

function drawOutlines(layer: HTMLDivElement, editor: HTMLElement) {
  const origin = layer.getBoundingClientRect();
  const lines: { id: string; color: string; linked: boolean; top: number; bottom: number; left: number; right: number }[] = [];
  for (const node of editor.querySelectorAll<HTMLElement>(".revision.hot, .revision.linked")) {
    const owner = node.closest<HTMLElement>("[data-revision]");
    const id = owner?.dataset.revision;
    const color = owner?.style.getPropertyValue("--reason-color");
    if (!id || !color) continue;
    for (const rect of node.getClientRects()) {
      if (rect.width === 0 || rect.height === 0) continue;
      const line = lines.find((candidate) => candidate.id === id && Math.abs(candidate.top - rect.top) < 2
        && rect.left <= candidate.right + 4 && rect.right >= candidate.left - 4);
      if (line) {
        line.left = Math.min(line.left, rect.left);
        line.right = Math.max(line.right, rect.right);
        line.bottom = Math.max(line.bottom, rect.bottom);
      } else {
        lines.push({ id, color, linked: node.classList.contains("linked"), top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right });
      }
    }
  }
  const borders = document.createDocumentFragment();
  for (const { color, linked, top, bottom, left, right } of lines) {
    const outline = document.createElement("span");
    if (linked) outline.className = "linked";
    Object.assign(outline.style, {
      top: top - origin.top + "px",
      left: left - origin.left + "px",
      width: right - left + "px",
      height: bottom - top + "px",
      borderColor: color,
    });
    borders.append(outline);
  }
  layer.replaceChildren(borders);
}

function revisionId(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLElement>("[data-revision]")?.dataset.revision : undefined;
}

export function DocEditor(props: Props) {
  const { base, markdown, items, groups, humanView, feedbackAnchors, active, linked } = props;
  const live = useRef(props);
  live.current = props;
  const raw = useRef(props.markdown);
  const outlines = useRef<HTMLDivElement>(null);
  const canonical = useRef("");
  const [selection, setSelection] = useState<(Range & { left: number; top: number }) | null>(null);

  function updateSelection(editor: Editor) {
    const { from, to, head, empty } = editor.state.selection;
    if (empty || !live.current.editable) {
      setSelection(null);
      return;
    }
    const range = viewMap(editor.state.doc, raw.current).source(from, to);
    const viewport = editor.view.dom.closest(".workspace")?.getBoundingClientRect();
    const start = editor.view.coordsAtPos(from);
    const coordinates = viewport && start.top < viewport.top ? editor.view.coordsAtPos(head) : start;
    const top = viewport?.top ?? 0;
    const bottom = viewport?.bottom ?? window.innerHeight;
    setSelection(range && coordinates.bottom >= top && coordinates.top < bottom
      ? { ...range, left: Math.min(coordinates.left, window.innerWidth - 122), top: Math.max(coordinates.top - 39, top + 4) }
      : null);
  }

  const editor = useEditor({
    extensions: [StarterKit.configure({ link: { openOnClick: false }, trailingNode: false }), Markdown, Revisions],
    content: props.markdown,
    contentType: "markdown",
    editable: props.editable,
    editorProps: { attributes: { "aria-label": "Markdown 正文", spellcheck: "false", class: "article" } },
    onUpdate({ editor }) {
      if (!live.current.editable) return;
      const nextCanonical = editor.getMarkdown();
      const nextRaw = updateRaw(raw.current, canonical.current, nextCanonical);
      raw.current = nextRaw;
      canonical.current = nextCanonical;
      live.current.onChange(nextRaw);
    },
    onSelectionUpdate({ editor }) {
      updateSelection(editor);
    },
  }, []);

  useLayoutEffect(() => {
    if (!editor) return;
    if (raw.current !== props.markdown) {
      editor.commands.setContent(props.markdown, { contentType: "markdown", emitUpdate: false });
      raw.current = props.markdown;
      setSelection(null);
    }
    canonical.current = editor.getMarkdown();
    editor.setEditable(props.editable, false);
    if (!props.editable) setSelection(null);
  }, [editor, props.markdown, props.editable]);

  useLayoutEffect(() => {
    if (!editor) return;
    const next = decorations(editor, { base, markdown, items, groups, humanView, feedbackAnchors, active, linked });
    editor.view.dispatch(editor.state.tr.setMeta(revisionKey, next).setMeta("addToHistory", false));
    for (const widget of editor.view.dom.querySelectorAll<HTMLElement>(".revision-widget")) {
      const id = widget.dataset.revision!;
      const hot = active === id;
      const related = !hot && linked.has(id);
      for (const element of [widget, widget.querySelector(".revision")]) {
        element?.classList.toggle("hot", hot);
        element?.classList.toggle("linked", related);
      }
    }
    const layer = outlines.current;
    if (layer) drawOutlines(layer, editor.view.dom);
  }, [editor, base, markdown, items, groups, humanView, feedbackAnchors, active, linked]);

  useLayoutEffect(() => {
    const layer = outlines.current;
    if (!editor || !layer) return;
    const observer = new ResizeObserver(() => drawOutlines(layer, editor.view.dom));
    observer.observe(editor.view.dom);
    return () => observer.disconnect();
  }, [editor]);

  useLayoutEffect(() => {
    const workspace = outlines.current?.closest(".workspace");
    if (!editor || !workspace) return;
    const reposition = () => {
      if (editor.isFocused) updateSelection(editor);
    };
    workspace.addEventListener("scroll", reposition);
    return () => workspace.removeEventListener("scroll", reposition);
  }, [editor]);

  return <div className="editor-shell"
    onMouseOver={(event) => {
      const id = revisionId(event.target);
      if (id && id !== revisionId(event.relatedTarget)) props.onHover(id);
    }}
    onMouseOut={(event) => {
      const id = revisionId(event.target);
      if (id && id !== revisionId(event.relatedTarget)) props.onHover(null);
    }}
    onMouseDown={(event) => {
      if (event.target instanceof HTMLElement && event.target.closest(".revision-badge, .rejection-marker")) event.preventDefault();
    }}
    onClick={(event) => {
      const id = revisionId(event.target);
      if (id) props.onFocus(id);
    }}>
    <EditorContent editor={editor} />
    <div className="revision-outlines" ref={outlines} aria-hidden="true" />
    {selection && props.editable && <button type="button" className="selection-comment"
      style={{ left: selection.left, top: selection.top }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        props.onComment(props.humanView?.toBase(selection) ?? selection);
        setSelection(null);
        editor?.view.dom.blur();
        window.getSelection()?.removeAllRanges();
      }}>
      <MessageSquarePlus size={15} /> 仅批注
    </button>}
  </div>;
}
