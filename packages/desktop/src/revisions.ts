import { createQuoteAnchor, resolveQuoteAnchor } from "@aidoc-collab/shared";
import type { RevisionItem } from "@aidoc-collab/shared";
import { diffChars } from "diff";

export interface Range { start: number; end: number }
export interface Patch extends Range { text: string }

interface EqualSegment { left: Range; right: Range }

function alignment(left: string, right: string) {
  const equal: EqualSegment[] = [];
  let before = 0;
  let after = 0;
  for (const part of diffChars(left, right)) {
    const length = part.value.length;
    if (!part.added && !part.removed) {
      equal.push({ left: { start: before, end: before + length }, right: { start: after, end: after + length } });
    }
    if (!part.added) before += length;
    if (!part.removed) after += length;
  }

  return (position: number, bias: -1 | 1) => {
    let previous = 0;
    for (const { left, right } of equal) {
      if (position < left.start || (position === left.start && bias < 0)) {
        return bias < 0 ? previous : right.start;
      }
      if (position < left.end || (position === left.end && bias < 0)) {
        return right.start + position - left.start;
      }
      previous = right.end;
    }
    return bias < 0 ? previous : right.length;
  };
}

function patches(before: string, after: string, bridgeSmallGaps = false): Patch[] {
  const changes: Patch[] = [];
  let offset = 0;
  let change: Patch | undefined;
  for (const part of diffChars(before, after)) {
    if (part.added || part.removed) {
      if (!change) {
        const previous = changes.at(-1);
        const gap = previous ? before.slice(previous.end, offset) : "";
        if (bridgeSmallGaps && previous && gap.length <= 4 && !/[\n。！？.!?]/u.test(gap)) {
          change = previous;
          change.text += gap;
          change.end = offset;
        } else {
          change = { start: offset, end: offset, text: "" };
          changes.push(change);
        }
      }
      if (part.added) change.text += part.value;
      else {
        offset += part.value.length;
        change.end = offset;
      }
    } else {
      change = undefined;
      offset += part.value.length;
    }
  }
  return changes;
}

export function updateRaw(previousRaw: string, previousCanonical: string, canonical: string) {
  if (previousCanonical === canonical) return previousRaw;
  const map = alignment(previousCanonical, previousRaw);
  let result = previousRaw;
  for (const change of patches(previousCanonical, canonical).reverse()) {
    const start = map(change.start, change.start === 0 ? -1 : 1);
    const end = change.start === change.end ? start : Math.max(start, map(change.end, -1));
    result = result.slice(0, start) + change.text + result.slice(end);
  }
  return result;
}

export function revisionRange(markdown: string, item: RevisionItem): Range | null {
  const range = resolveQuoteAnchor(markdown, item.anchor);
  if (!range) return null;
  if (item.kind === "insert") return { start: range.end, end: range.end };
  return range;
}

export function scanChanges(base: string, working: string, existing: RevisionItem[]) {
  const previous = existing.flatMap((item) => {
    if (item.kind === "comment") return [];
    const range = revisionRange(base, item);
    return range ? [{ item, range }] : [];
  });
  const used = new Set<string>();
  const changes = patches(base, working, true).map((change): RevisionItem => {
    const matched = previous.find(({ item, range }) => !used.has(item.id)
      && (range.start === change.start
        || (range.start < change.end && change.start < range.end)));
    if (matched) used.add(matched.item.id);
    const originalText = base.slice(change.start, change.end);
    return {
      id: matched?.item.id ?? "human-" + crypto.randomUUID(),
      author: "human",
      kind: !originalText ? "insert" : change.text ? "edit" : "delete",
      anchor: createQuoteAnchor(base, change.start, change.end),
      originalText,
      proposedText: change.text,
      status: "pending",
      createdAt: matched?.item.createdAt ?? new Date().toISOString(),
      ...(matched?.item.groupId ? { groupId: matched.item.groupId } : {}),
      ...(matched?.item.note !== undefined ? { note: matched.item.note } : {}),
    };
  });
  return [...changes, ...existing.filter(({ kind }) => kind === "comment")];
}

export function makeProjections(base: string, working: string) {
  const toWorking = alignment(base, working);
  const toBase = alignment(working, base);
  return {
    working(range: Range): Range {
      return { start: toWorking(range.start, -1), end: toWorking(range.end, 1) };
    },
    base(range: Range): Range {
      return { start: toBase(range.start, -1), end: toBase(range.end, 1) };
    },
  };
}

export function humanWorking(markdown: string, items: RevisionItem[]) {
  const changes = items.flatMap((item) => {
    if (item.kind === "comment") return [];
    const range = revisionRange(markdown, item);
    return range ? [{ ...range, text: item.proposedText, id: item.id }] : [];
  }).sort((left, right) => left.start - right.start || left.end - right.end);
  const ranges = new Map<string, Range>();
  const parts: string[] = [];
  let cursor = 0;
  let offset = 0;
  for (const change of changes) {
    if (change.start < cursor) continue;
    const unchanged = markdown.slice(cursor, change.start);
    offset += unchanged.length;
    parts.push(unchanged, change.text);
    ranges.set(change.id, { start: offset, end: offset + change.text.length });
    offset += change.text.length;
    cursor = change.end;
  }
  parts.push(markdown.slice(cursor));
  return { markdown: parts.join(""), ranges };
}

export function mapVisible(markdown: string, visible: string) {
  return { fromMarkdown: alignment(markdown, visible), toMarkdown: alignment(visible, markdown) };
}
