import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, isAbsolute } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  applyAcceptedRevisions, createInitialReviewFile, createQuoteAnchor, createSubmissionRecord,
  getOutboxSubmissionPath, getReviewSidecarPath, hashMarkdown, isChannelId, pushVersionSnapshot, resolveQuoteAnchor,
  summarizeHumanSubmission, validateInboxRequest,
} from "@aidoc-collab/shared";
import type { OutboxHumanSubmission, RejectedSuggestionFeedback, ReviewDocumentFile, RevisionItem, VersionSnapshot } from "@aidoc-collab/shared";
import type { DraftRequest, ReviewDecision } from "./api.js";
import { pendingAiSuggestions } from "./review-state.js";

const require = createRequire(import.meta.url);
const validate = new Ajv2020({ allErrors: true }).compile<ReviewDocumentFile>(
  require("@aidoc-collab/shared/review-document.schema.json"),
);

export class RequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function errno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export async function atomicWrite(filePath: string, contents: string, mode?: number) {
  const targetMode = mode ?? await stat(filePath).then((file) => file.mode & 0o777, (error: unknown) => {
    if (errno(error, "ENOENT")) return 0o600;
    throw error;
  });
  const temporary = filePath + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, targetMode);
  try {
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, filePath);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function writeDiscovery(filePath: string, contents: string) {
  await mkdir(dirname(filePath), { mode: 0o700, recursive: true });
  await atomicWrite(filePath, contents, 0o600);
}

export async function documentPath(value: unknown) {
  if (typeof value !== "string" || !isAbsolute(value) || extname(value).toLowerCase() !== ".md") {
    throw new RequestError("请选择绝对路径指向的 .md 文件");
  }
  try {
    const path = await realpath(value);
    if (!(await stat(path)).isFile() || extname(path).toLowerCase() !== ".md") {
      throw new RequestError("请选择本地 .md 文件");
    }
    return path;
  } catch (error) {
    if (errno(error, "ENOENT")) throw new RequestError("Markdown 文件不存在", 404);
    throw error;
  }
}

export function versionOf(review: ReviewDocumentFile): VersionSnapshot {
  const version = review.versions.find(({ id }) => id === review.currentVersionId);
  if (!version) throw new RequestError("伴生文件缺少当前版本", 409);
  return version;
}

function verify(review: unknown): asserts review is ReviewDocumentFile {
  if (!validate(review)) {
    const error = validate.errors?.[0];
    throw new RequestError("审阅数据格式不符 " + (error?.instancePath ?? "") + " " + (error?.message ?? ""));
  }
  versionOf(review);
  if (new Set(review.versions.map(({ id }) => id)).size !== review.versions.length) {
    throw new RequestError("版本编号重复");
  }
  for (const { groups, items } of [
    ...review.versions,
    { groups: review.activeGroups, items: review.activeItems },
  ]) {
    const groupIds = new Set(groups.map(({ id }) => id));
    if (groupIds.size !== groups.length || new Set(items.map(({ id }) => id)).size !== items.length
      || items.some(({ groupId }) => groupId !== undefined && !groupIds.has(groupId))) {
      throw new RequestError("修订编号或原因分组无效");
    }
  }
}

export function updateActive(review: ReviewDocumentFile, draft: Pick<DraftRequest, "groups" | "items">) {
  const updated = {
    ...review,
    activeGroups: draft.groups,
    activeItems: draft.items,
    updatedAt: new Date(Math.max(Date.now(), Date.parse(review.updatedAt) + 1)).toISOString(),
  };
  verify(updated);
  return updated;
}

function archiveActive(review: ReviewDocumentFile): ReviewDocumentFile {
  return {
    ...review,
    versions: review.versions.map((version) => version.id === review.currentVersionId
      ? { ...version, groups: review.activeGroups, items: review.activeItems }
      : version),
  };
}

export async function saveReview(review: ReviewDocumentFile) {
  verify(review);
  await atomicWrite(getReviewSidecarPath(review.documentPath), JSON.stringify(review, null, 2) + "\n");
}

async function readSidecar(path: string): Promise<ReviewDocumentFile | undefined> {
  let raw: string;
  try {
    raw = await readFile(getReviewSidecarPath(path), "utf8");
  } catch (error) {
    if (errno(error, "ENOENT")) return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RequestError("伴生 JSON 无法解析", 409);
  }
  verify(parsed);
  return { ...parsed, documentPath: path };
}

export async function readReviewReadOnly(path: string): Promise<ReviewDocumentFile> {
  return await readSidecar(path) ?? createInitialReviewFile(path, await readFile(path, "utf8"));
}

export async function loadReviewForEdit(path: string): Promise<ReviewDocumentFile> {
  const markdown = await readFile(path, "utf8");
  const stored = await readSidecar(path);
  const review = stored ?? createInitialReviewFile(path, markdown);
  const updated = versionOf(review).markdown === markdown ? review : pushVersionSnapshot(archiveActive(review), {
    author: "human", markdown, summary: "同步外部原稿",
    groups: review.activeGroups, items: review.activeItems,
  });
  if (stored && updated === stored && stored.sessionId && stored.activeRoundId) return stored;
  const editable = {
    ...updated,
    sessionId: updated.sessionId ?? randomUUID(),
    activeRoundId: updated.activeRoundId ?? randomUUID(),
  };
  await saveReview(editable);
  return editable;
}

export function requireRevision(review: ReviewDocumentFile, updatedAt: string) {
  if (updatedAt !== review.updatedAt) throw new RequestError("文档已有更新，请先打开最新版本", 409);
}

function aiSnapshot(
  review: ReviewDocumentFile,
  incoming: Pick<DraftRequest, "groups" | "items">,
  summary: string,
  requestId?: string,
) {
  const snapshot = pushVersionSnapshot(archiveActive(review), {
    author: "ai", markdown: versionOf(review).markdown, summary, ...incoming,
  });
  return {
    ...snapshot,
    activeRoundId: randomUUID(),
    updatedAt: new Date(Math.max(Date.now(), Date.parse(review.updatedAt) + 1)).toISOString(),
    ...(requestId === undefined ? {} : { processedRequestIds: [...(review.processedRequestIds ?? []), requestId] }),
  };
}

function requireAi(incoming: Pick<DraftRequest, "groups" | "items">) {
  if (!Array.isArray(incoming.groups) || !Array.isArray(incoming.items)
    || incoming.groups.some((group) => group?.author !== "ai")
    || incoming.items.some((item) => item?.author !== "ai")) {
    throw new RequestError("AI 修订须使用 AI 原因与修订项");
  }
}

export async function pushAi(
  path: string,
  incoming: Pick<DraftRequest, "groups" | "items">,
  summary = "AI 修订建议",
  requestId?: string,
) {
  if (requestId !== undefined) {
    if (!isChannelId(requestId)) throw new RequestError("无效的请求 ID");
    // 在会同步外部原稿的编辑加载前检查重放，确保重复请求不写入任何版本。
    const stored = await readSidecar(path);
    if (stored?.processedRequestIds?.includes(requestId)) return { review: stored, applied: false };
  }
  requireAi(incoming);
  const previous = await loadReviewForEdit(path);
  if (holdsNextRound(previous)) throw new RequestError("当前轮仍在审阅或有拒绝反馈待提交，请稍后再投递", 409);
  const review = aiSnapshot(previous, incoming, summary, requestId);
  await saveReview(review);
  return { review, applied: true };
}

function holdsNextRound(review: ReviewDocumentFile) {
  return pendingAiSuggestions(review).length > 0 || Boolean(review.pendingRejections?.length);
}

export async function consumeInboxRequest(path: string, value: unknown) {
  const markdown = await readFile(path, "utf8");
  const review = await readSidecar(path) ?? createInitialReviewFile(path, markdown);
  const parsed = validateInboxRequest(value);
  if (!parsed.ok) return parsed;
  const incoming = parsed.request;
  const baseline = validateInboxRequest(incoming, review, markdown);
  if (!baseline.ok && (baseline.code === "document-mismatch" || baseline.code === "duplicate-request")) return baseline;
  if (holdsNextRound(review)) {
    return { ok: false as const, code: "review-in-progress" as const };
  }

  // 拒绝建议会新建历史版本。如果本轮正文没变，仍可使用同轮旧版本的锚点。
  const baseIndex = review.versions.findIndex(({ id }) => id === incoming.baseVersionId);
  const sameRoundBase = baseIndex >= 0
    && review.versions[baseIndex]?.markdown === markdown
    && review.versions.slice(baseIndex + 1).every((version) => version.author === "human" && version.markdown === markdown);
  const validation = sameRoundBase
    ? validateInboxRequest({ ...incoming, baseVersionId: review.currentVersionId }, review, markdown)
    : baseline;
  if (!validation.ok) return validation;

  // 即使旧客户端未提供基准哈希，外部原稿有变化时也先保留当前草稿。
  if (versionOf(review).markdown !== markdown) {
    return { ok: false as const, code: "version-conflict" as const, error: "原稿已在外部变更" };
  }
  const { request } = validation;
  requireAi(request);
  const updated = {
    ...aiSnapshot(review, {
      groups: [...request.groups, ...review.activeGroups.filter(({ author }) => author === "human")],
      items: [...request.items, ...review.activeItems.filter(({ author }) => author === "human")],
    }, request.summary ?? "AI 修订建议", request.requestId),
    sessionId: review.sessionId ?? randomUUID(),
  };
  await saveReview(updated);
  return { ok: true as const, review: updated };
}

export function humanDraft(review: ReviewDocumentFile, incoming: Pick<DraftRequest, "groups" | "items" | "pendingRejections">) {
  if (pendingAiSuggestions(review).length) throw new RequestError("请先审完当前 AI 建议", 409);
  if (!Array.isArray(incoming.groups) || !Array.isArray(incoming.items)
    || incoming.groups.some((group) => group?.author !== "human")
    || incoming.items.some((item) => item?.author !== "human")) {
    throw new RequestError("人类修订须使用人类原因与修订项");
  }
  const draft = updateActive(review, {
    groups: [...review.activeGroups.filter(({ author }) => author === "ai"), ...incoming.groups],
    items: [...review.activeItems.filter(({ author }) => author === "ai"), ...incoming.items],
  });
  if (incoming.pendingRejections === undefined) return draft;
  const previous = new Map(review.pendingRejections?.map((feedback) => [feedback.id, feedback]));
  if (!Array.isArray(incoming.pendingRejections)
    || new Set(incoming.pendingRejections.map(({ id }) => id)).size !== incoming.pendingRejections.length) {
    throw new RequestError("拒绝反馈编号重复或格式无效");
  }
  return {
    ...draft,
    pendingRejections: incoming.pendingRejections.map(({ id, reason }) => {
      const feedback = previous.get(id);
      if (!feedback || typeof reason !== "string" || !reason.trim()) throw new RequestError("拒绝反馈已更新或理由为空");
      return { ...feedback, reason: reason.trim() };
    }),
  };
}

export async function submitHuman(
  previous: ReviewDocumentFile,
  incoming: Pick<DraftRequest, "groups" | "items">,
  note?: string,
) {
  const draft = humanDraft(previous, { groups: incoming.groups, items: incoming.items });
  const base = versionOf(draft);
  const record = createSubmissionRecord({
    submissionId: randomUUID(),
    sessionId: draft.sessionId ?? randomUUID(),
    roundId: draft.activeRoundId ?? randomUUID(),
    documentPath: draft.documentPath,
    baseVersionId: base.id,
    baseMarkdownHash: hashMarkdown(base.markdown),
    submittedAt: draft.updatedAt,
    ...(note === undefined ? {} : { note }),
    submission: summarizeHumanSubmission(draft),
  });
  const review = {
    ...draft,
    sessionId: record.sessionId,
    activeRoundId: record.roundId,
    submissions: [...(draft.submissions ?? []), record],
    latestSubmissionId: record.submissionId,
    ...(draft.pendingRejections?.length ? { pendingRejections: [] } : {}),
  };
  verify(review);
  const outboxPath = getOutboxSubmissionPath(draft.documentPath, record.submissionId);
  const outbox: OutboxHumanSubmission = { schemaVersion: 1, ...record };
  try {
    await mkdir(dirname(outboxPath), { mode: 0o700, recursive: true });
    await atomicWrite(outboxPath, JSON.stringify(outbox, null, 2) + "\n", 0o600);
  } catch (error) {
    console.error("保存修订失败", error);
    throw new RequestError("无法保存修订，请检查文档目录后重试", 500);
  }
  try {
    await saveReview(review);
  } catch (error) {
    console.error("审阅记录更新失败", error);
    throw new RequestError("修订已保存，但审阅记录未能更新，可回会话直接继续", 500);
  }
  return { review, record, outboxPath };
}

function reanchor(markdown: string, updatedMarkdown: string, item: RevisionItem, applied: RevisionItem[]) {
  const range = resolveQuoteAnchor(markdown, item.anchor);
  if (!range) return item;
  let delta = 0;
  let endDelta = 0;
  for (const change of applied) {
    const target = resolveQuoteAnchor(markdown, change.anchor);
    if (!target) continue;
    const start = change.kind === "insert" ? target.end : target.start;
    const shift = (change.kind === "delete" ? 0 : change.proposedText.length) - (target.end - start);
    if (target.end <= range.start) delta += shift;
    else if (start < range.end) return item;
    if (target.end <= range.end && (start < range.end || range.start === range.end)) endDelta += shift;
  }
  return { ...item, anchor: createQuoteAnchor(updatedMarkdown, range.start + delta, range.end + endDelta) };
}

export async function decide(review: ReviewDocumentFile, request: ReviewDecision) {
  requireRevision(review, request.updatedAt);
  const ids = new Set(request.ids);
  const selected = pendingAiSuggestions(review).filter((item) => ids.has(item.id));
  if (!ids.size || ids.size !== selected.length) throw new RequestError("所选修订已更新", 409);
  if (request.status !== "accepted" && request.status !== "rejected") throw new RequestError("未知的修订决定");

  const items = review.activeItems.map((item) => ids.has(item.id) ? { ...item, status: request.status } : item);
  const accepted = request.status === "accepted";
  if (request.reason !== undefined && typeof request.reason !== "string") throw new RequestError("拒绝理由须为字符串");
  const reason = request.reason?.trim();
  const decided = updateActive(review, { groups: review.activeGroups, items });
  if (!accepted && reason) {
    const rejectedAt = decided.updatedAt;
    const additions = selected.map((item): RejectedSuggestionFeedback => {
      const group = review.activeGroups.find(({ id }) => id === item.groupId);
      return {
        id: randomUUID(), itemId: item.id, originalText: item.originalText, proposedText: item.proposedText,
        ...(group ? { groupId: group.id, groupTitle: group.title } : {}), reason, rejectedAt,
      };
    });
    decided.pendingRejections = [...(review.pendingRejections ?? []), ...additions];
  }
  const base = versionOf(review).markdown;
  const changes = accepted ? items.filter((item) => ids.has(item.id)) : [];
  const result = applyAcceptedRevisions(base, changes);
  if (result.failedIds.length) {
    throw new RequestError("部分修订无法准确定位或互相重叠，请逐条检查后再采纳", 409);
  }
  const applied = changes.filter((item) => result.appliedIds.includes(item.id));
  const remaining = items.filter(({ status }) => status === "pending")
    .map((item) => reanchor(base, result.markdown, item, applied));
  const activeGroupIds = new Set(remaining.map(({ groupId }) => groupId));
  const updated = pushVersionSnapshot(archiveActive(decided), {
    author: "human",
    markdown: result.markdown,
    summary: (accepted ? "采纳 " : "拒绝 ") + selected.length + " 处修订",
    groups: review.activeGroups.filter(({ id }) => activeGroupIds.has(id)),
    items: remaining,
  });
  updated.updatedAt = decided.updatedAt;
  if (!accepted) {
    await saveReview(updated);
    return updated;
  }
  if (await readFile(review.documentPath, "utf8") !== base) {
    throw new RequestError("原稿刚在外部改动，请重新打开后再采纳", 409);
  }
  if (result.markdown !== base) await atomicWrite(review.documentPath, result.markdown);
  try {
    await saveReview(updated);
  } catch (error) {
    if (result.markdown !== base) await atomicWrite(review.documentPath, base);
    throw error;
  }
  return updated;
}
