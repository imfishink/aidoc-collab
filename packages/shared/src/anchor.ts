import type { QuoteAnchor } from "./types.js";

interface QuoteRange {
  start: number;
  end: number;
}

export interface ResolvedQuoteAnchor extends QuoteRange {
  confidence: number;
}

const DEFAULT_CONTEXT_LENGTH = 48;
const SIMILARITY_CONTEXT_LIMIT = 64;
const MIN_CONTEXT_SIMILARITY = 0.25;

export function createQuoteAnchor(
  markdown: string,
  start: number,
  end: number,
  contextLen = DEFAULT_CONTEXT_LENGTH,
): QuoteAnchor {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
    || start < 0 || start > end || end > markdown.length) {
    throw new RangeError("引用范围超出 Markdown 边界");
  }
  if (!Number.isSafeInteger(contextLen) || contextLen < 0) {
    throw new RangeError("引用上下文长度须为非负整数");
  }
  return {
    exact: markdown.slice(start, end),
    prefix: markdown.slice(Math.max(0, start - contextLen), start),
    suffix: markdown.slice(end, end + contextLen),
  };
}

function* occurrences(text: string, query: string): Generator<number> {
  let offset = text.indexOf(query);
  while (offset !== -1) {
    yield offset;
    offset = text.indexOf(query, offset + 1);
  }
}

function candidateRanges(text: string, anchor: QuoteAnchor): QuoteRange[] {
  if (anchor.exact !== "") {
    return Array.from(occurrences(text, anchor.exact), (start) => ({
      start,
      end: start + anchor.exact.length,
    }));
  }

  const points = new Set<number>();
  if (anchor.prefix) {
    for (const start of occurrences(text, anchor.prefix)) {
      points.add(start + anchor.prefix.length);
    }
  }
  if (anchor.suffix) {
    for (const start of occurrences(text, anchor.suffix)) points.add(start);
  }
  return Array.from(points, (point) => ({ start: point, end: point }));
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  let row = new Array<number>(right.length + 1);

  for (let i = 1; i <= left.length; i += 1) {
    row[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const substitution = left[i - 1] === right[j - 1] ? 0 : 1;
      row[j] = Math.min(row[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + substitution);
    }
    [row, previous] = [previous, row];
  }
  return previous[right.length]!;
}

function contextPoints(expected: string, actual: string, fromEnd: boolean): number {
  if (expected === actual) return expected.length;

  let matchingEdge = 0;
  const boundary = Math.min(expected.length, actual.length);
  while (matchingEdge < boundary) {
    const expectedIndex = fromEnd ? expected.length - 1 - matchingEdge : matchingEdge;
    const actualIndex = fromEnd ? actual.length - 1 - matchingEdge : matchingEdge;
    if (expected[expectedIndex] !== actual[actualIndex]) break;
    matchingEdge += 1;
  }

  // 优先计算紧贴引文的字符，同时容忍两侧上下文里少量改字。
  const matchingText = expected.length - editDistance(expected, actual);
  return 0.7 * matchingEdge + 0.3 * matchingText;
}

function rankCandidates(
  text: string,
  anchor: QuoteAnchor,
  candidates: QuoteRange[],
): { range: QuoteRange; score: number } | null {
  const prefix = anchor.prefix.slice(-SIMILARITY_CONTEXT_LIMIT);
  const suffix = anchor.suffix.slice(0, SIMILARITY_CONTEXT_LIMIT);
  const contextLength = prefix.length + suffix.length;
  if (contextLength === 0) return null;

  let best: QuoteRange | undefined;
  let bestScore = 0;
  let tied = false;
  for (const range of candidates) {
    const before = text.slice(Math.max(0, range.start - prefix.length), range.start);
    const after = text.slice(range.end, range.end + suffix.length);
    const score = contextPoints(prefix, before, true) + contextPoints(suffix, after, false);
    if (score > bestScore + 1e-9) {
      best = range;
      bestScore = score;
      tied = false;
    } else if (Math.abs(score - bestScore) <= 1e-9) {
      tied = true;
    }
  }
  const score = bestScore / contextLength;
  return best && !tied && score >= MIN_CONTEXT_SIMILARITY ? { range: best, score } : null;
}

function normalizeWithOffsets(markdown: string): { text: string; offsets: number[] } {
  const parts: string[] = [];
  const offsets = [0];
  for (const { 0: part, index } of markdown.matchAll(/\s+|\S+/g)) {
    const end = index + part.length;
    if (/^\s/.test(part)) {
      parts.push(" ");
      offsets.push(end);
    } else {
      parts.push(part);
      for (let offset = index + 1; offset <= end; offset += 1) offsets.push(offset);
    }
  }
  return { text: parts.join(""), offsets };
}

export function resolveQuoteAnchor(markdown: string, anchor: QuoteAnchor): ResolvedQuoteAnchor | null {
  if (!anchor.exact && !anchor.prefix && !anchor.suffix) {
    return markdown === "" ? { start: 0, end: 0, confidence: 1 } : null;
  }

  const exactCandidates = candidateRanges(markdown, anchor);
  if (anchor.exact && exactCandidates.length === 1) {
    return { ...exactCandidates[0]!, confidence: 1 };
  }
  const exactMatch = rankCandidates(markdown, anchor, exactCandidates);
  if (exactMatch?.score === 1) return { ...exactMatch.range, confidence: 0.98 };
  if (exactCandidates.length > 1 && !anchor.prefix && !anchor.suffix) return null;

  const normalized = normalizeWithOffsets(markdown);
  const normalizedAnchor = {
    exact: anchor.exact.replace(/\s+/g, " "),
    prefix: anchor.prefix.replace(/\s+/g, " "),
    suffix: anchor.suffix.replace(/\s+/g, " "),
  };

  let candidates: QuoteRange[];
  if (exactCandidates.length > 0) {
    // 原样命中存在时，只重新比较这些命中的上下文。
    const normalizedIndexes = new Map(normalized.offsets.map((offset, index) => [offset, index]));
    candidates = exactCandidates.flatMap(({ start, end }) => {
      const normalizedStart = normalizedIndexes.get(start);
      const normalizedEnd = normalizedIndexes.get(end);
      return normalizedStart === undefined || normalizedEnd === undefined
        ? []
        : [{ start: normalizedStart, end: normalizedEnd }];
    });
  } else {
    candidates = candidateRanges(normalized.text, normalizedAnchor);
  }
  let match: { range: QuoteRange; score: number } | null = null;
  if (normalizedAnchor.exact && exactCandidates.length === 0 && candidates.length === 1) {
    match = { range: candidates[0]!, score: 1 };
  } else if (candidates.length >= exactCandidates.length) {
    match = rankCandidates(normalized.text, normalizedAnchor, candidates);
  }
  if (exactMatch && (!match || exactMatch.score >= match.score)) {
    return { ...exactMatch.range, confidence: 0.72 + 0.26 * exactMatch.score };
  }
  if (!match) return null;

  return {
    start: normalized.offsets[match.range.start]!,
    end: normalized.offsets[match.range.end]!,
    confidence: exactCandidates.length > 0 ? 0.72 + 0.26 * match.score : 0.56 + 0.29 * match.score,
  };
}
