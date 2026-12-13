import { resolveQuoteAnchor } from "./anchor.js";
import type {
  AuthorRole,
  HumanSubmissionGroup,
  HumanSubmissionItems,
  HumanSubmissionSummary,
  ReasonGroup,
  ReviewDocumentFile,
  RevisionItem,
  VersionSnapshot,
} from "./types.js";

export function getReviewSidecarPath(mdFilePath: string): string {
  const lastSeparator = Math.max(mdFilePath.lastIndexOf("/"), mdFilePath.lastIndexOf("\\"));
  const lastDot = mdFilePath.lastIndexOf(".");
  const basename = lastDot > lastSeparator + 1 ? mdFilePath.slice(0, lastDot) : mdFilePath;
  return basename + ".review.json";
}

export function createInitialReviewFile(documentPath: string, markdown: string): ReviewDocumentFile {
  const createdAt = new Date().toISOString();
  return {
    schemaVersion: 1,
    documentPath,
    currentVersionId: "v1",
    updatedAt: createdAt,
    versions: [{
      id: "v1",
      label: "v1",
      author: "human",
      createdAt,
      markdown,
      summary: "初始版本",
      groups: [],
      items: [],
    }],
    activeGroups: [],
    activeItems: [],
  };
}

export interface AppliedRevisions {
  markdown: string;
  appliedIds: string[];
  skippedIds: string[];
  failedIds: string[];
}

interface TextChange {
  itemIndex: number;
  start: number;
  end: number;
  replacement: string;
}

export function applyAcceptedRevisions(markdown: string, items: RevisionItem[]): AppliedRevisions {
  const decisions = items.map<"applied" | "skipped" | "failed">(() => "skipped");
  const changes: TextChange[] = [];
  for (const [itemIndex, item] of items.entries()) {
    if (item.status !== "accepted" || item.kind === "comment") continue;

    const range = resolveQuoteAnchor(markdown, item.anchor);
    if (!range) {
      decisions[itemIndex] = "failed";
      continue;
    }

    const original = markdown.slice(range.start, range.end);
    if (item.kind !== "insert"
      && (range.start === range.end || original.replace(/\s+/g, " ") !== item.originalText.replace(/\s+/g, " "))) {
      decisions[itemIndex] = "failed";
      continue;
    }

    changes.push({
      itemIndex,
      start: item.kind === "insert" ? range.end : range.start,
      end: range.end,
      replacement: item.kind === "delete" ? "" : item.proposedText,
    });
    decisions[itemIndex] = "applied";
  }
  changes.sort((left, right) => left.start - right.start || left.end - right.end || left.itemIndex - right.itemIndex);

  // 相邻改动和边界插入可共存。重叠时标记所有冲突项，保留该段基准原文。
  let furthest: TextChange | undefined;
  for (const change of changes) {
    if (furthest && change.start < furthest.end) {
      decisions[furthest.itemIndex] = "failed";
      decisions[change.itemIndex] = "failed";
    }
    if (!furthest || change.end > furthest.end) furthest = change;
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const change of changes) {
    if (decisions[change.itemIndex] !== "applied") continue;
    parts.push(markdown.slice(cursor, change.start), change.replacement);
    cursor = change.end;
  }
  parts.push(markdown.slice(cursor));

  const ids = { applied: [] as string[], skipped: [] as string[], failed: [] as string[] };
  for (const [index, decision] of decisions.entries()) ids[decision].push(items[index]!.id);
  return {
    markdown: parts.join(""),
    appliedIds: ids.applied,
    skippedIds: ids.skipped,
    failedIds: ids.failed,
  };
}

export interface PushVersionSnapshotParams {
  author: AuthorRole;
  markdown: string;
  summary: string;
  groups: ReasonGroup[];
  items: RevisionItem[];
}

export function pushVersionSnapshot(
  review: ReviewDocumentFile,
  params: PushVersionSnapshotParams,
): ReviewDocumentFile {
  let maxVersion = 0n;
  for (const version of review.versions) {
    const number = BigInt(version.id.slice(1));
    if (number > maxVersion) maxVersion = number;
  }
  const id = "v" + (maxVersion + 1n);
  const createdAt = new Date().toISOString();
  const snapshot: VersionSnapshot = {
    ...structuredClone(params),
    id,
    label: id,
    createdAt,
  };
  return {
    ...review,
    updatedAt: createdAt,
    currentVersionId: id,
    versions: [...review.versions, snapshot],
    activeGroups: structuredClone(params.groups),
    activeItems: structuredClone(params.items),
  };
}

export function summarizeHumanSubmission(review: ReviewDocumentFile): HumanSubmissionSummary {
  const current = review.versions.find((version) => version.id === review.currentVersionId);
  if (!current) throw new Error("审阅文件引用了不存在的当前版本");

  const groupsById = new Map<string, HumanSubmissionGroup>(
    review.activeGroups.map((group) => [group.id, { group, changes: [], comments: [] }]),
  );
  const ungrouped: HumanSubmissionItems = { changes: [], comments: [] };

  for (const item of review.activeItems) {
    if (item.author !== "human" || item.status === "rejected") continue;
    const bucket = (item.groupId === undefined ? undefined : groupsById.get(item.groupId)) ?? ungrouped;
    if (item.kind === "comment") {
      bucket.comments.push(item);
    } else {
      bucket.changes.push(item);
    }
  }

  return {
    documentPath: review.documentPath,
    versionId: current.id,
    markdown: current.markdown,
    groups: [...groupsById.values()].filter((group) => group.changes.length > 0 || group.comments.length > 0),
    ungrouped,
    ...(review.pendingRejections?.length ? { rejectedSuggestions: review.pendingRejections } : {}),
  };
}
