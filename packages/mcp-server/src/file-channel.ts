import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import {
  getAidocInboxDir,
  getAidocOutboxDir,
  getInboxRequestPath,
  getOutboxSubmissionPath,
  hashMarkdown,
  validateInboxRequest,
} from "@aidoc-collab/shared";
import type { BridgePushAiRequest, InboxSuggestionRequest, ReviewDocumentFile, ReviewSubmissionRecord } from "@aidoc-collab/shared";
import { readLocalReview, readLocalSnapshot, validateSubmissionRecord } from "./local-review.js";

async function ifExists<T>(operation: Promise<T>): Promise<T | undefined> {
  return operation.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

export async function queueSuggestions(
  { filePath, requestId, groups, items, summary }: BridgePushAiRequest & { requestId: string },
  signal: AbortSignal,
) {
  const inboxPath = getInboxRequestPath(filePath, requestId);
  const { markdown, review } = await readLocalSnapshot(filePath);
  if (review.processedRequestIds?.includes(requestId)) return { review };

  const request: InboxSuggestionRequest = {
    schemaVersion: 1,
    requestId,
    documentPath: filePath,
    baseVersionId: review.currentVersionId,
    baseMarkdownHash: hashMarkdown(markdown),
    groups,
    items,
    ...(summary === undefined ? {} : { summary }),
    createdAt: new Date().toISOString(),
  };
  const validation = validateInboxRequest(request);
  if (!validation.ok) throw new Error(validation.error);
  signal.throwIfAborted();
  await mkdir(getAidocInboxDir(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${inboxPath}.${randomUUID()}.tmp`;
  const temporary = await open(temporaryPath, "wx", 0o600);
  try {
    try {
      await temporary.writeFile(JSON.stringify(request, null, 2) + "\n", "utf8");
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    signal.throwIfAborted();
    try {
      // 原子发布完整文件。同一请求重试时保留已投递的内容。
      await link(temporaryPath, inboxPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await ifExists(readFile(inboxPath, "utf8"));
      if (existing !== undefined) {
        const previous = validateInboxRequest(JSON.parse(existing));
        if (!previous.ok || previous.request.documentPath !== filePath || previous.request.requestId !== requestId) {
          throw new Error(`收件箱中的 ${requestId} 已被其他请求占用，请更换请求 ID。`);
        }
      }
    }
  } finally {
    await unlink(temporaryPath);
  }
  return { inboxPath, review };
}

type SubmissionQuery = { submissionId?: string | undefined; roundId?: string | undefined };

function findRecord(review: ReviewDocumentFile, { submissionId, roundId }: SubmissionQuery) {
  const indexedId = submissionId ?? (roundId === undefined ? review.latestSubmissionId : undefined);
  const matches = (record: ReviewSubmissionRecord) =>
    record.documentPath === review.documentPath && record.submission.documentPath === review.documentPath
    && (roundId === undefined || record.roundId === roundId);
  if (indexedId) return review.submissions?.find((record) => record.submissionId === indexedId && matches(record));
  return review.submissions?.slice().reverse().find(matches);
}

async function readOutbox(filePath: string, submissionId: string, strict: boolean) {
  let path: string;
  try {
    path = getOutboxSubmissionPath(filePath, submissionId);
  } catch (error) {
    if (strict) throw error;
    return undefined;
  }
  const raw = await ifExists(readFile(path, "utf8"));
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || !("schemaVersion" in value)) throw new Error("缺少协议版本");
    const { schemaVersion, ...data } = value;
    if (schemaVersion !== 1 || !validateSubmissionRecord(data) || data.submissionId !== submissionId) {
      throw new Error("提交记录格式无效");
    }
    if (data.documentPath === filePath && data.submission.documentPath === filePath) return data;
  } catch {
    if (strict) throw new Error(`发件箱提交文件格式无效，请检查 ${path}。`);
  }
  return undefined;
}

export async function findSubmission(filePath: string, query: SubmissionQuery, bridgeReview?: ReviewDocumentFile) {
  const { submissionId, roundId } = query;
  const matchingRound = (record: ReviewSubmissionRecord | undefined) =>
    record && (roundId === undefined || record.roundId === roundId) ? record : undefined;

  if (bridgeReview?.documentPath === filePath) {
    const record = findRecord(bridgeReview, query);
    if (record) return { record, source: "bridge" };
  }
  if (submissionId !== undefined) {
    const record = matchingRound(await readOutbox(filePath, submissionId, true));
    if (record) return { record, source: "outbox" };
  }
  const localReview = await readLocalReview(filePath);
  if (submissionId === undefined && roundId === undefined) {
    const latestId = bridgeReview?.documentPath === filePath
      ? bridgeReview.latestSubmissionId ?? localReview.latestSubmissionId
      : localReview.latestSubmissionId;
    if (latestId !== undefined) {
      const record = await readOutbox(filePath, latestId, true);
      if (record) return { record, source: "outbox" };
    }
  }
  const indexed = findRecord(localReview, query);
  if (indexed) return { record: indexed, source: "sidecar" };
  if (submissionId !== undefined) return undefined;

  // 索引缺失时只从当前文档的正式发件记录恢复，目录可能由多篇文档共用。
  const entries = await ifExists(readdir(getAidocOutboxDir(filePath), { withFileTypes: true })) ?? [];
  let latest: ReviewSubmissionRecord | undefined;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const record = matchingRound(await readOutbox(filePath, entry.name.slice(0, -5), false));
    if (record && (!latest || record.submittedAt > latest.submittedAt)) latest = record;
  }
  return latest && { record: latest, source: "outbox" };
}
