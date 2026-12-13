import { deepEqual, equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  BRIDGE_AUTH_SCHEME,
  BRIDGE_HOST,
  BRIDGE_ROUTES,
  createInitialReviewFile,
  createQuoteAnchor,
  createSubmissionRecord,
  getBridgeDiscoveryPath,
  hashMarkdown,
  pushVersionSnapshot,
  summarizeHumanSubmission,
} from "../src/index.js";
import type {
  BridgeOpenSessionRequest,
  BridgeOpenSessionResponse,
  BridgePushAiRequest,
  BridgeStateQuery,
  BridgeStateResponse,
  BridgeSubmitHumanRequest,
  BridgeSubmitHumanResponse,
  BridgeWsEvent,
  RejectedSuggestionFeedback,
} from "../src/index.js";

test("本机发现路径默认使用当前用户目录，并允许测试传入目录", () => {
  equal(getBridgeDiscoveryPath(), join(homedir(), ".aidoc-collab", "bridge.json"));
  equal(getBridgeDiscoveryPath("test-user"), join("test-user", ".aidoc-collab", "bridge.json"));
  equal(BRIDGE_HOST, "127.0.0.1");
  equal(BRIDGE_AUTH_SCHEME, "Bearer");
  deepEqual(BRIDGE_ROUTES, {
    health: "/health",
    openSession: "/api/session/open",
    pushAi: "/api/session/push-ai",
    state: "/api/session/state",
    submitHuman: "/api/session/submit-human",
    websocket: "/ws",
  });
});

test("打开及提交事件带回同一 waitId，审阅状态与摘要可以按 JSON 传输", () => {
  const filePath = "/文稿.md";
  const waitId = "wait-1";
  const open = { filePath, waitId, t3ThreadId: "mcp:launch:review", t3ThreadTitle: "审阅会话" } satisfies BridgeOpenSessionRequest;
  const review = createInitialReviewFile(filePath, "基准原文");
  const openResponse = { filePath, waitId, ok: true, review, t3Bound: true } satisfies BridgeOpenSessionResponse;
  deepEqual(JSON.parse(JSON.stringify(open)), open);
  deepEqual(JSON.parse(JSON.stringify(openResponse)), openResponse);
  const query = { filePath } satisfies BridgeStateQuery;
  const state = { review, ok: true } satisfies BridgeStateResponse;
  const request = { filePath, waitId, groups: [], items: [] } satisfies BridgeSubmitHumanRequest;
  const response = {
    filePath: request.filePath,
    waitId: request.waitId,
    ok: true,
    submission: summarizeHumanSubmission(review),
  } satisfies BridgeSubmitHumanResponse;

  const events = [
    { type: "session_opened", filePath: openResponse.filePath, waitId: openResponse.waitId },
    { type: "state_updated", filePath: query.filePath, review: state.review },
    { type: "human_submitted", filePath, waitId: response.waitId, submission: response.submission },
    { type: "ping" },
    { type: "pong" },
  ] as const satisfies readonly BridgeWsEvent[];
  deepEqual(JSON.parse(JSON.stringify(events)), events);
  equal(events[2]?.waitId, open.waitId);
  equal(events[2]?.submission.markdown, "基准原文");
});

test("伴生 JSON Schema 接受真实快照，拒绝错误字段和枚举值", () => {
  const schema = JSON.parse(readFileSync(new URL("../review-document.schema.json", import.meta.url), "utf8"));
  const validate = new Ajv2020({ allErrors: true }).compile(schema);
  const filePath = "/文稿.md";
  const markdown = "原句";
  const review = createInitialReviewFile(filePath, markdown);
  const createdAt = review.updatedAt;
  const request = {
    filePath,
    groups: [{
      id: "g1",
      label: "A",
      color: "orange",
      author: "ai",
      title: "简化口语",
      reason: "改成短句",
      humanFeedback: { status: "modified", message: "在原提议上压短", refItemIds: ["human-1"] },
      createdAt,
    }],
    items: [{
      id: "ai-1",
      groupId: "g1",
      author: "ai",
      kind: "edit",
      anchor: { ...createQuoteAnchor(markdown, 0, markdown.length), blockIndex: 0 },
      originalText: markdown,
      proposedText: "短句",
      status: "pending",
      createdAt,
    }],
    summary: "AI 建议",
  } satisfies BridgePushAiRequest;
  const snapshot = pushVersionSnapshot(review, {
    author: "ai",
    markdown,
    summary: request.summary,
    groups: request.groups,
    items: request.items,
  });
  ok(validate(review), JSON.stringify(validate.errors));
  ok(validate(JSON.parse(JSON.stringify(snapshot))), JSON.stringify(validate.errors));
  equal(validate({ ...snapshot, schemaVersion: 2 }), false);
  equal(validate({ ...snapshot, activeGroups: [{ ...request.groups[0], color: "green" }] }), false);
  equal(validate({ ...snapshot, activeItems: [{ ...request.items[0], kind: "replace" }] }), false);
  equal(validate({ ...snapshot, activeGroups: [{ ...request.groups[0], colorToken: "orange" }] }), false);
});

test("伴生 JSON Schema 兼容 v1 原文件及可选的正式提交历史", () => {
  const schema = JSON.parse(readFileSync(new URL("../review-document.schema.json", import.meta.url), "utf8"));
  const validate = new Ajv2020({ allErrors: true }).compile(schema);
  const legacy = createInitialReviewFile("/文稿.md", "基准原文");
  const submission = createSubmissionRecord({
    submissionId: "submission-1",
    sessionId: "session-1",
    roundId: "round-1",
    documentPath: legacy.documentPath,
    baseVersionId: legacy.currentVersionId,
    baseMarkdownHash: hashMarkdown("基准原文"),
    submittedAt: legacy.updatedAt,
    submission: summarizeHumanSubmission(legacy),
  });
  const review = {
    ...legacy,
    sessionId: submission.sessionId,
    activeRoundId: submission.roundId,
    processedRequestIds: ["req-1"],
    submissions: [submission],
    latestSubmissionId: submission.submissionId,
  };

  ok(validate(legacy), JSON.stringify(validate.errors));
  ok(validate(JSON.parse(JSON.stringify(review))), JSON.stringify(validate.errors));
  equal(validate({ ...review, processedRequestIds: ["req-1", "req-1"] }), false);
  equal(validate({ ...review, submissions: [{ ...submission, baseMarkdownHash: "bad" }] }), false);
  equal(validate({ ...review, submissions: [{ ...submission, submission: { markdown: "缺少字段" } }] }), false);
});

test("未提交的拒绝理由可从伴生文件恢复，并随正式提交单独冻结", () => {
  const schema = JSON.parse(readFileSync(new URL("../review-document.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020().addSchema(schema, "review");
  const validate = ajv.getSchema("review")!;
  const validateSubmission = ajv.compile({ $ref: "review#/$defs/submissionRecord" });
  const review = createInitialReviewFile("/文稿.md", "原文");
  const feedback: RejectedSuggestionFeedback = {
    id: "feedback-1",
    itemId: "ai-1",
    groupId: "ai-group",
    groupTitle: "增加说明",
    originalText: "原文",
    proposedText: "附加说明",
    reason: "原文已交代清楚",
    rejectedAt: review.updatedAt,
  };
  const persisted = { ...review, pendingRejections: [feedback] };
  ok(validate(JSON.parse(JSON.stringify(persisted))), JSON.stringify(validate.errors));
  equal(validate({ ...persisted, pendingRejections: [{ ...feedback, reason: undefined }] }), false);
  const submission = createSubmissionRecord({
    submissionId: "submission-1",
    sessionId: "session-1",
    roundId: "round-1",
    documentPath: review.documentPath,
    baseVersionId: review.currentVersionId,
    baseMarkdownHash: hashMarkdown("原文"),
    submittedAt: review.updatedAt,
    submission: summarizeHumanSubmission(persisted),
  });
  ok(validateSubmission(JSON.parse(JSON.stringify(submission))), JSON.stringify(validateSubmission.errors));
  const expected = { ...feedback };
  feedback.reason = "后来更改的理由";
  deepEqual(submission.submission.rejectedSuggestions, [expected]);
  equal(Object.isFrozen(submission.submission.rejectedSuggestions?.[0]), true);
  equal(summarizeHumanSubmission(review).rejectedSuggestions, undefined);
});
