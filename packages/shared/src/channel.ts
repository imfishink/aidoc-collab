import { hashMarkdown } from "./hash.js";
import { GROUP_COLOR_PALETTE } from "./types.js";
import type { ReasonGroup, ReviewDocumentFile, ReviewSubmissionRecord, RevisionItem } from "./types.js";

export { hashMarkdown };

export interface InboxSuggestionRequest {
  schemaVersion: 1;
  requestId: string;
  documentPath: string;
  sessionId?: string;
  roundId?: string;
  baseVersionId?: string;
  baseMarkdownHash?: string;
  summary?: string;
  groups: ReasonGroup[];
  items: RevisionItem[];
  createdAt: string;
}

export interface OutboxHumanSubmission extends ReviewSubmissionRecord {
  schemaVersion: 1;
}

export interface TrustedThreadBinding {
  documentPath: string;
  host: "t3";
  threadId: string;
  threadTitle?: string;
  enabled: boolean;
  boundAt: string;
  updatedAt: string;
}

export function getAidocChannelDir(mdFilePath: string): string {
  // 文件路径函数在调用时加载 Node 模块。浏览器可直接导入共用入口。
  const path = process.getBuiltinModule("node:path");
  return path.join(path.dirname(mdFilePath), ".aidoc");
}

export function getAidocInboxDir(mdFilePath: string): string {
  return process.getBuiltinModule("node:path").join(getAidocChannelDir(mdFilePath), "inbox");
}

export function getAidocOutboxDir(mdFilePath: string): string {
  return process.getBuiltinModule("node:path").join(getAidocChannelDir(mdFilePath), "outbox");
}

export function getInboxRequestPath(mdFilePath: string, requestId: string): string {
  if (!isChannelId(requestId)) throw new TypeError("无效的请求 ID");
  return process.getBuiltinModule("node:path").join(getAidocInboxDir(mdFilePath), requestId + ".json");
}

export function getOutboxSubmissionPath(mdFilePath: string, submissionId: string): string {
  if (!isChannelId(submissionId)) throw new TypeError("无效的提交 ID");
  return process.getBuiltinModule("node:path").join(getAidocOutboxDir(mdFilePath), submissionId + ".json");
}

export function getTrustedBindingsPath(homeDirectory?: string): string {
  const path = process.getBuiltinModule("node:path");
  const home = homeDirectory ?? process.getBuiltinModule("node:os").homedir();
  return path.join(home, ".aidoc-collab", "bindings.json");
}

export function isChannelId(value: unknown): value is string {
  // 通道 ID 是单个可跨平台使用的文件名片段，排除路径符号和 Windows 设备名。
  return typeof value === "string"
    && /^[a-z0-9_-]/i.test(value)
    && !/[^a-z0-9._-]/i.test(value)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDocumentPath(value: unknown): value is string {
  return isNonEmptyString(value) && !value.includes("\0");
}

function isMarkdownHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).every((field) => fields.includes(field));
}

function isAuthor(value: unknown): boolean {
  return value === "human" || value === "ai";
}

function isHumanFeedback(value: unknown): boolean {
  return isRecord(value)
    && hasOnlyFields(value, ["status", "message", "refItemIds"])
    && (value.status === "accepted" || value.status === "modified" || value.status === "rejected")
    && typeof value.message === "string"
    && (value.refItemIds === undefined
      || (Array.isArray(value.refItemIds) && value.refItemIds.every((id: unknown) => typeof id === "string")));
}

function isReasonGroup(value: unknown): value is ReasonGroup {
  return isRecord(value)
    && hasOnlyFields(value, ["id", "label", "color", "author", "title", "reason", "humanFeedback", "createdAt"])
    && typeof value.id === "string"
    && typeof value.label === "string"
    && typeof value.color === "string"
    && Object.hasOwn(GROUP_COLOR_PALETTE, value.color)
    && isAuthor(value.author)
    && typeof value.title === "string"
    && typeof value.reason === "string"
    && (value.humanFeedback === undefined || isHumanFeedback(value.humanFeedback))
    && typeof value.createdAt === "string";
}

function isQuoteAnchor(value: unknown): boolean {
  return isRecord(value)
    && hasOnlyFields(value, ["exact", "prefix", "suffix", "blockIndex"])
    && typeof value.exact === "string"
    && typeof value.prefix === "string"
    && typeof value.suffix === "string"
    && (value.blockIndex === undefined
      || (typeof value.blockIndex === "number" && Number.isInteger(value.blockIndex) && value.blockIndex >= 0));
}

function isRevisionItem(value: unknown): value is RevisionItem {
  return isRecord(value)
    && hasOnlyFields(value, [
      "id", "groupId", "author", "kind", "anchor", "originalText", "proposedText", "note", "status", "createdAt",
    ])
    && typeof value.id === "string"
    && (value.groupId === undefined || typeof value.groupId === "string")
    && isAuthor(value.author)
    && (value.kind === "edit" || value.kind === "delete" || value.kind === "insert" || value.kind === "comment")
    && isQuoteAnchor(value.anchor)
    && typeof value.originalText === "string"
    && typeof value.proposedText === "string"
    && (value.note === undefined || typeof value.note === "string")
    && (value.status === "pending" || value.status === "accepted" || value.status === "rejected")
    && typeof value.createdAt === "string";
}

function isInboxSuggestionRequest(value: unknown): value is InboxSuggestionRequest {
  return isRecord(value)
    && hasOnlyFields(value, [
      "schemaVersion", "requestId", "documentPath", "sessionId", "roundId", "baseVersionId",
      "baseMarkdownHash", "summary", "groups", "items", "createdAt",
    ])
    && value.schemaVersion === 1
    && isChannelId(value.requestId)
    && isDocumentPath(value.documentPath)
    && (value.sessionId === undefined || isNonEmptyString(value.sessionId))
    && (value.roundId === undefined || isNonEmptyString(value.roundId))
    && (value.baseVersionId === undefined || isNonEmptyString(value.baseVersionId))
    && (value.baseMarkdownHash === undefined || isMarkdownHash(value.baseMarkdownHash))
    && (value.summary === undefined || typeof value.summary === "string")
    && Array.isArray(value.groups) && value.groups.every(isReasonGroup)
    && Array.isArray(value.items) && value.items.every(isRevisionItem)
    && isNonEmptyString(value.createdAt);
}

export type InboxRequestValidation =
  | { ok: true; request: InboxSuggestionRequest }
  | {
    ok: false;
    code: "invalid-request" | "document-mismatch" | "duplicate-request" | "session-mismatch" | "round-mismatch"
      | "version-conflict";
    error: string;
  };

/**
 * 只传请求时检查结构。传入伴生文件时也检查目标、去重和基准。
 * 调用方可传入磁盘上刚读取的 Markdown 以检测文档在伴生文件之外的编辑。
 */
export function validateInboxRequest(
  value: unknown,
  review?: ReviewDocumentFile,
  currentMarkdown?: string,
): InboxRequestValidation {
  if (!isInboxSuggestionRequest(value)) {
    return { ok: false, code: "invalid-request", error: "收件请求不符合文件通道协议" };
  }
  if (!review) return { ok: true, request: value };
  if (value.documentPath !== review.documentPath) {
    return { ok: false, code: "document-mismatch", error: "请求对应另一份文档" };
  }
  if (review.processedRequestIds?.includes(value.requestId)) {
    return { ok: false, code: "duplicate-request", error: "请求已处理" };
  }
  if (value.sessionId !== undefined && value.sessionId !== review.sessionId) {
    return { ok: false, code: "session-mismatch", error: "请求对应另一审阅会话" };
  }
  if (value.roundId !== undefined && value.roundId !== review.activeRoundId) {
    return { ok: false, code: "round-mismatch", error: "请求已不属于当前审阅轮次" };
  }

  const base = review.versions.find((version) => version.id === review.currentVersionId);
  if (!base
    || (value.baseVersionId !== undefined && value.baseVersionId !== base.id)
    || (value.baseMarkdownHash !== undefined && value.baseMarkdownHash !== hashMarkdown(currentMarkdown ?? base.markdown))) {
    return { ok: false, code: "version-conflict", error: "请求基准与当前文档版本不一致" };
  }
  return { ok: true, request: value };
}

function freezeSnapshot<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

/** 在提交时复制并冻结整个摘要，包括仍可能被草稿引用的分组、修订和锚点。 */
export function createSubmissionRecord(input: ReviewSubmissionRecord): ReviewSubmissionRecord {
  const { submissionId, sessionId, roundId, documentPath, baseVersionId, baseMarkdownHash, submittedAt, note, submission } = input;
  if (!isChannelId(submissionId)
    || !isNonEmptyString(sessionId)
    || !isNonEmptyString(roundId)
    || !isDocumentPath(documentPath)
    || !isNonEmptyString(baseVersionId)
    || !isMarkdownHash(baseMarkdownHash)
    || !isNonEmptyString(submittedAt)
    || (note !== undefined && typeof note !== "string")) {
    throw new TypeError("提交记录的元数据不符合文件通道协议");
  }
  if (submission.documentPath !== documentPath) throw new TypeError("提交摘要与提交记录对应的文档不一致");

  return Object.freeze({
    submissionId,
    sessionId,
    roundId,
    documentPath,
    baseVersionId,
    baseMarkdownHash,
    submittedAt,
    ...(note === undefined ? {} : { note }),
    submission: freezeSnapshot(structuredClone(submission)),
  });
}
