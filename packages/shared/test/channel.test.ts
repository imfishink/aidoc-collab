import { deepEqual, equal, notEqual, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  createInitialReviewFile,
  createQuoteAnchor,
  createSubmissionRecord,
  getAidocChannelDir,
  getAidocInboxDir,
  getAidocOutboxDir,
  getInboxRequestPath,
  getOutboxSubmissionPath,
  getTrustedBindingsPath,
  hashMarkdown,
  pushVersionSnapshot,
  summarizeHumanSubmission,
  validateInboxRequest,
} from "../src/index.js";
import type {
  InboxSuggestionRequest,
  OutboxHumanSubmission,
  ReasonGroup,
  RevisionItem,
  TrustedThreadBinding,
} from "../src/index.js";

const documentDir = resolve("协作文档");
const documentPath = join(documentDir, "文 稿.md");
const markdown = "# 标题\n\n正文";
const createdAt = "2026-12-13T20:00:00+08:00";

function makeRequest(): InboxSuggestionRequest {
  const group: ReasonGroup = {
    id: "group-1",
    label: "A",
    color: "orange",
    author: "ai",
    title: "标题",
    reason: "用语统一",
    createdAt,
  };
  const item: RevisionItem = {
    id: "change-1",
    groupId: group.id,
    author: "ai",
    kind: "edit",
    anchor: createQuoteAnchor(markdown, 2, 4),
    originalText: "标题",
    proposedText: "新标题",
    status: "pending",
    createdAt,
  };
  return {
    schemaVersion: 1,
    documentPath,
    requestId: "req-1",
    sessionId: "session-1",
    roundId: "round-1",
    baseVersionId: "v1",
    baseMarkdownHash: hashMarkdown(markdown),
    groups: [group],
    items: [item],
    createdAt,
  };
}

test("收发件路径位于文档所在目录，受信任绑定路径位于用户主目录", () => {
  const channel = join(documentDir, ".aidoc");
  equal(getAidocChannelDir(documentPath), channel);
  equal(getAidocInboxDir(documentPath), join(channel, "inbox"));
  equal(getAidocOutboxDir(documentPath), join(channel, "outbox"));
  equal(getInboxRequestPath(documentPath, "req-1"), join(channel, "inbox", "req-1.json"));
  equal(getOutboxSubmissionPath(documentPath, "send.1"), join(channel, "outbox", "send.1.json"));
  equal(getAidocChannelDir("文稿.md"), ".aidoc");
  equal(getTrustedBindingsPath(), join(homedir(), ".aidoc-collab", "bindings.json"));
  const home = resolve("测试用户");
  equal(getTrustedBindingsPath(home), join(home, ".aidoc-collab", "bindings.json"));
  const binding: TrustedThreadBinding = {
    documentPath, host: "t3", threadId: "local-thread", enabled: true, boundAt: createdAt, updatedAt: createdAt,
  };
  equal(binding.documentPath, documentPath);
});

test("请求和提交 ID 不能构造目录穿越或特殊路径", () => {
  for (const id of ["", ".", "..", "../outside", "..\\outside", "/absolute", "a:b", "id\0", "file\n", "NUL.txt"]) {
    throws(() => getInboxRequestPath(documentPath, id), TypeError);
    throws(() => getOutboxSubmissionPath(documentPath, id), TypeError);
    equal(validateInboxRequest({ ...makeRequest(), requestId: id }).ok, false);
  }
});

test("Markdown 摘要按原始 UTF-8 字节计算 SHA-256", () => {
  equal(hashMarkdown(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  equal(hashMarkdown("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  for (const text of [markdown, "# 多语言 😀\r\n\uFEFF", "\uD800", "a".repeat(55), "a".repeat(56), "a".repeat(64), markdown.repeat(100)]) {
    equal(hashMarkdown(text), createHash("sha256").update(text, "utf8").digest("hex"));
  }
  notEqual(hashMarkdown("段落\n"), hashMarkdown("段落\r\n"));
});

test("收件校验接受 v1 轮次信息省略的请求，拒绝非法嵌套字段和回传字段", () => {
  const request = makeRequest();
  const legacyRequest = {
    schemaVersion: 1,
    documentPath,
    requestId: "legacy-1",
    groups: request.groups,
    items: request.items,
    createdAt,
  } satisfies InboxSuggestionRequest;
  const legacyReview = createInitialReviewFile(documentPath, markdown);
  deepEqual(validateInboxRequest(legacyRequest, legacyReview), { ok: true, request: legacyRequest });
  deepEqual(validateInboxRequest(request), { ok: true, request });

  const group = request.groups[0]!;
  const item = request.items[0]!;
  for (const invalid of [
    null,
    { ...request, schemaVersion: 2 },
    { ...request, documentPath: " " },
    { ...request, baseMarkdownHash: "not-sha256" },
    { ...request, createdAt: null },
    { ...request, threadId: "untrusted-thread" },
    { ...request, groups: [{ ...group, color: "green" }] },
    { ...request, groups: [{ ...group, humanFeedback: { status: "modified", message: "", refItemIds: [1] } }] },
    { ...request, items: [{ ...item, kind: "replace" }] },
    { ...request, items: [{ ...item, anchor: { ...item.anchor, blockIndex: -1 } }] },
  ]) {
    const result = validateInboxRequest(invalid);
    equal(result.ok ? undefined : result.code, "invalid-request");
  }
});

test("导入前检查文档、会话、轮次、最新版本和磁盘原文，优先识别已处理请求", () => {
  const request = makeRequest();
  const review = {
    ...createInitialReviewFile(documentPath, markdown),
    sessionId: "session-1",
    activeRoundId: "round-1",
  };
  const updated = pushVersionSnapshot(review, {
    author: "ai", markdown, summary: "版本已经推进", groups: [], items: [],
  });
  deepEqual(validateInboxRequest(request, review), { ok: true, request });

  const cases = [
    [validateInboxRequest({ ...request, documentPath: join(documentDir, "其他.md") }, review), "document-mismatch"],
    [validateInboxRequest({ ...request, sessionId: "other" }, review), "session-mismatch"],
    [validateInboxRequest({ ...request, roundId: "previous" }, review), "round-mismatch"],
    [validateInboxRequest(request, updated), "version-conflict"],
    [validateInboxRequest(request, review, markdown + "\n"), "version-conflict"],
    [validateInboxRequest(request, { ...review, currentVersionId: "v99" }), "version-conflict"],
    [validateInboxRequest(request, { ...updated, activeRoundId: "round-2", processedRequestIds: [request.requestId] }),
      "duplicate-request"],
  ] as const;
  for (const [result, code] of cases) equal(result.ok ? undefined : result.code, code);
});

test("正式提交复制并冻结分组、反馈、锚点和非分组修订", () => {
  const request = makeRequest();
  const review = createInitialReviewFile(documentPath, markdown);
  const group: ReasonGroup = {
    ...request.groups[0]!,
    humanFeedback: { status: "modified", message: "保留理由", refItemIds: ["change-1"] },
  };
  const item: RevisionItem = { ...request.items[0]!, author: "human" };
  const { groupId: _groupId, ...withoutGroup } = item;
  const comment: RevisionItem = { ...withoutGroup, id: "comment-1", kind: "comment", note: "已写好的批注" };
  review.activeGroups = [group];
  review.activeItems = [item, comment];

  const draft = summarizeHumanSubmission(review);
  const output = createSubmissionRecord({
    submissionId: "submission-1",
    sessionId: "session-1",
    roundId: "round-1",
    documentPath,
    baseVersionId: review.currentVersionId,
    baseMarkdownHash: hashMarkdown(markdown),
    submittedAt: createdAt,
    note: "提交备注",
    submission: draft,
  });
  const outbox: OutboxHumanSubmission = { schemaVersion: 1, ...output };
  const expected = JSON.parse(JSON.stringify(outbox));

  draft.markdown = "后续草稿";
  group.humanFeedback!.refItemIds!.push("change-2");
  item.anchor.exact = "新锚点";
  comment.note = "新的批注";
  review.activeItems.push({ ...item, id: "change-2" });
  deepEqual(outbox, expected);

  throws(() => output.submission.groups.push(draft.groups[0]!), TypeError);
  throws(() => { output.submission.groups[0]!.changes[0]!.anchor.exact = "不能改写"; }, TypeError);
  throws(() => { output.submission.ungrouped.comments[0]!.note = "不能改写"; }, TypeError);
  equal(Object.isFrozen(output.submission.groups[0]!.group.humanFeedback!.refItemIds), true);
  throws(() => createSubmissionRecord({ ...output, documentPath: join(documentDir, "其他.md") }), TypeError);
});
