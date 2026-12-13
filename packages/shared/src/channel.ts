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

export interface OpenRequestFile {
  schemaVersion: 1;
  requestId: string;
  documentPath: string;
  inboxRequestId?: string;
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

export function isOpenRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isOpenRequestFile(value: unknown): value is OpenRequestFile {
  return isRecord(value)
    && hasOnlyFields(value, ["schemaVersion", "requestId", "documentPath", "inboxRequestId", "createdAt"])
    && value.schemaVersion === 1
    && isOpenRequestId(value.requestId)
    && isDocumentPath(value.documentPath)
    && (value.inboxRequestId === undefined || isChannelId(value.inboxRequestId))
    && isNonEmptyString(value.createdAt);
}

async function openRequestDirectory(root: string, create: boolean): Promise<string> {
  const fs = process.getBuiltinModule("node:fs/promises");
  const path = process.getBuiltinModule("node:path");
  let directory = root;
  for (const name of [".aidoc", "open"]) {
    directory = path.join(directory, name);
    if (create) {
      await fs.mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const entry = await fs.lstat(directory);
    if (!entry.isDirectory()) throw new Error("打开请求目录必须是真实目录，不能使用符号链接。");
  }
  return directory;
}

async function resolveOpenDocument(root: string, documentPath: string): Promise<string> {
  const fs = process.getBuiltinModule("node:fs/promises");
  const path = process.getBuiltinModule("node:path");
  const resolved = await fs.realpath(path.resolve(root, documentPath)).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`无法定位打开请求中的文档（${error.code ?? "路径错误"}）：${documentPath}`, { cause: error });
  });
  const relative = path.relative(root, resolved);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("打开请求中的文档必须位于工作区内。");
  }
  if (!(await fs.stat(resolved)).isFile()) throw new Error("打开请求中的文档必须是普通文件。");
  return resolved;
}

/** 先校验文档，再原子发布工作区内的打开索引。 */
export async function writeOpenRequest(workspaceRoot: string, request: OpenRequestFile): Promise<void> {
  if (!isOpenRequestFile(request)) throw new TypeError("打开请求不符合文件通道协议。");
  const { requestId, documentPath, inboxRequestId, createdAt } = request;
  const fs = process.getBuiltinModule("node:fs/promises");
  const path = process.getBuiltinModule("node:path");
  const root = await fs.realpath(workspaceRoot);
  const document = await resolveOpenDocument(root, documentPath);
  const directory = await openRequestDirectory(root, true);
  const target = path.join(directory, requestId + ".json");
  const temporary = target + "." + process.getBuiltinModule("node:crypto").randomUUID() + ".tmp";
  const contents: OpenRequestFile = {
    schemaVersion: 1, requestId, documentPath: document, createdAt,
    ...(inboxRequestId === undefined ? {} : { inboxRequestId }),
  };
  const file = await fs.open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(contents, null, 2) + "\n", "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.unlink(temporary);
    throw error;
  }
}

/** 未找到索引时返回 undefined，已找到但格式或路径无效时抛错。 */
export async function readOpenRequest(workspaceRoot: string, requestId: string): Promise<OpenRequestFile | undefined> {
  if (!isOpenRequestId(requestId)) throw new TypeError("打开请求 ID 必须是合法的 UUID。");
  const fs = process.getBuiltinModule("node:fs/promises");
  const path = process.getBuiltinModule("node:path");
  const root = await fs.realpath(workspaceRoot);
  const directory = await openRequestDirectory(root, false).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!directory) return undefined;
  const target = path.join(directory, requestId + ".json");
  const entry = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("打开请求索引必须是普通文件，不能使用符号链接。");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = process.getBuiltinModule("node:fs").constants;
  const file = await fs.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  let raw: string;
  try {
    if (!(await file.stat()).isFile()) throw new Error("打开请求索引必须是普通文件。");
    raw = await file.readFile("utf8");
  } finally {
    await file.close();
  }
  let request: unknown;
  try {
    request = JSON.parse(raw);
  } catch {
    throw new Error(`打开请求 ${requestId} 不是有效的 JSON。`);
  }
  if (!isOpenRequestFile(request) || request.requestId !== requestId) {
    throw new Error(`打开请求 ${requestId} 不符合文件通道协议。`);
  }
  return { ...request, documentPath: await resolveOpenDocument(root, request.documentPath) };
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
