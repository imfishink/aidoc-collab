import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import {
  createQuoteAnchor, getAidocInboxDir, getOutboxSubmissionPath, getReviewSidecarPath, hashMarkdown,
} from "@aidoc-collab/shared";
import { watchInbox } from "../electron/inbox-watcher.ts";
import { pendingAiSuggestions, submissionCount, updateSubmissionPhase } from "../electron/review-state.ts";
import { consumeInboxRequest, decide, humanDraft, loadReviewForEdit, pushAi, readReviewReadOnly, saveReview, submitHuman } from "../electron/store.ts";

const markdown = "这是原稿。\n";

async function document(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "aidoc-desktop-review-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "文档.md");
  await writeFile(file, markdown);
  return file;
}

function item(author, id, note = "原理由") {
  return {
    id, author, kind: "comment", anchor: createQuoteAnchor(markdown, 0, 2),
    originalText: markdown.slice(0, 2), proposedText: "", note, status: "pending", createdAt: new Date().toISOString(),
  };
}

test("只读查询不创建伴生文件，也不改写已有版本", async (t) => {
  const file = await document(t);
  const sidecar = getReviewSidecarPath(file);
  const initial = await readReviewReadOnly(file);
  assert.equal(initial.versions[0].markdown, markdown);
  await assert.rejects(stat(sidecar), { code: "ENOENT" });
  await assert.rejects(stat(join(dirname(file), ".aidoc")), { code: "ENOENT" });

  const editable = await loadReviewForEdit(file);
  const bytes = await readFile(sidecar, "utf8");
  const changed = "外部新版\n";
  await writeFile(file, changed);
  assert.deepEqual(await readReviewReadOnly(file), editable);
  assert.equal(await readFile(sidecar, "utf8"), bytes);
  const synced = await loadReviewForEdit(file);
  assert.equal(synced.versions.at(-1).markdown, changed);
  assert.equal(synced.currentVersionId, "v2");
  assert.equal(synced.sessionId, editable.sessionId);
});

test("正式提交追加冻结快照，自动保存草稿与下一次提交不改写历史", async (t) => {
  const file = await document(t);
  const review = await loadReviewForEdit(file);
  const comment = item("human", "human-1");
  const first = await submitHuman(review, { groups: [], items: [comment] }, "请复核结尾");
  const firstPath = getOutboxSubmissionPath(file, first.record.submissionId);
  assert.equal(first.outboxPath, firstPath);
  const freeze = await readFile(firstPath, "utf8");
  assert.deepEqual(JSON.parse(freeze), { schemaVersion: 1, ...first.record });
  assert.equal(first.record.baseVersionId, "v1");
  assert.equal(first.record.baseMarkdownHash, hashMarkdown(markdown));
  assert.equal(first.record.roundId, review.activeRoundId);
  assert.equal(first.record.note, "请复核结尾");
  assert.ok(Object.isFrozen(first.record.submission.ungrouped.comments[0].anchor));

  comment.note = "草稿里的新理由";
  const draft = humanDraft(await loadReviewForEdit(file), { groups: [], items: [comment] });
  await saveReview(draft);
  const reloaded = await readReviewReadOnly(file);
  assert.equal(reloaded.activeItems[0].note, comment.note);
  assert.deepEqual(reloaded.submissions, [first.record]);
  assert.equal(reloaded.latestSubmissionId, first.record.submissionId);

  const second = await submitHuman(reloaded, { groups: [], items: [comment] });
  assert.notEqual(second.record.submissionId, first.record.submissionId);
  const stored = await readReviewReadOnly(file);
  assert.deepEqual(stored.submissions, [first.record, second.record]);
  assert.equal(stored.latestSubmissionId, second.record.submissionId);
  assert.equal(await readFile(firstPath, "utf8"), freeze);
});

function requestFor(review, requestId, fields = {}) {
  return {
    schemaVersion: 1, documentPath: review.documentPath, sessionId: review.sessionId, roundId: review.activeRoundId,
    requestId, baseVersionId: review.currentVersionId, baseMarkdownHash: hashMarkdown(markdown),
    createdAt: new Date().toISOString(), groups: [], items: [item("ai", requestId)], ...fields,
  };
}

async function writeRequest(directory, request) {
  const path = join(directory, request.requestId + ".json");
  await writeFile(path + ".tmp", JSON.stringify(request));
  await rename(path + ".tmp", path);
  return path;
}

async function eventually(condition) {
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (await condition()) return;
    await delay(20);
  }
  assert.fail("等待收件结果超时");
}

test("监听原子写入、隔离同目录文档，重复请求归档且只产生一个版本", async (t) => {
  const file = await document(t);
  const review = await loadReviewForEdit(file);
  const draft = humanDraft(review, { groups: [], items: [item("human", "draft-1")] });
  await saveReview(draft);
  const scans = [];
  const errors = [];
  let queue = Promise.resolve();
  const watcher = watchInbox(file, {
    pollMs: 30,
    queue: (task) => (queue = queue.then(task)),
    onScan: (_path, { conflicts, review: updated }) => scans.push({ conflicts, updated }),
    onError: (error) => errors.push(error),
  });
  t.after(watcher.stop);
  const inbox = getAidocInboxDir(file);
  await mkdir(inbox, { recursive: true });
  const request = requestFor(review, "ai-1");
  await writeFile(join(inbox, "invalid.json"), '{"requestId":"无效"}');
  const otherFile = await writeRequest(inbox, requestFor(review, "ai-other", { documentPath: join(dirname(file), "另一份.md") }));
  const incoming = await writeRequest(inbox, request);
  const processed = join(inbox, "processed");
  await eventually(() => scans.some(({ updated }) => updated?.processedRequestIds?.includes("ai-1")));
  let updated = await readReviewReadOnly(file);
  assert.deepEqual(updated.processedRequestIds, ["ai-1"]);
  assert.notEqual(updated.activeRoundId, review.activeRoundId);
  assert.deepEqual(updated.activeItems.map(({ id }) => id), ["ai-1", "draft-1"]);
  assert.equal(updated.currentVersionId, "v2");
  await assert.rejects(stat(incoming), { code: "ENOENT" });

  await writeRequest(inbox, request);
  await eventually(async () => (await readdir(processed)).length === 2);
  updated = await readReviewReadOnly(file);
  assert.equal(updated.currentVersionId, "v2");
  assert.deepEqual(updated.processedRequestIds, ["ai-1"]);
  assert.ok((await stat(otherFile)).isFile());
  assert.ok((await stat(join(inbox, "invalid.json"))).isFile());
  assert.deepEqual(errors, []);
});

test("首次主动扫描发现旧基准和外部原稿冲突，保留草稿及请求", async (t) => {
  const file = await document(t);
  const review = await loadReviewForEdit(file);
  const draft = humanDraft(review, { groups: [], items: [item("human", "local-draft")] });
  await saveReview(draft);
  const sidecar = await readFile(getReviewSidecarPath(file), "utf8");
  const inbox = getAidocInboxDir(file);
  await mkdir(inbox, { recursive: true });
  const files = await Promise.all([
    writeRequest(inbox, requestFor(draft, "old-version", { baseVersionId: "v2" })),
    writeRequest(inbox, requestFor(draft, "stale-hash", { baseVersionId: "v1" })),
  ]);
  await writeFile(file, "外部已经修改原稿\n");
  const scans = [];
  const watcher = watchInbox(file, {
    pollMs: 60_000,
    queue: (task) => task(),
    onScan: (_path, { conflicts, review: updated }) => scans.push({ conflicts, updated }),
    onError: (error) => assert.fail(error),
  });
  t.after(watcher.stop);
  await eventually(() => scans.some(({ conflicts }) => conflicts === 2));
  assert.ok(scans.every(({ updated }) => updated === undefined));
  assert.equal(await readFile(getReviewSidecarPath(file), "utf8"), sidecar);
  assert.ok((await Promise.all(files.map((path) => stat(path)))).every((file) => file.isFile()));
});

test("模型 C 从持久化建议决定阶段，锁定人工修订直到最后一条建议拍板", async (t) => {
  const filePath = await document(t);
  const incoming = { groups: [], items: [item("ai", "ai-1"), item("ai", "ai-2")] };
  let { review } = await pushAi(filePath, incoming);
  const human = { groups: [], items: [item("human", "human-1")] };
  assert.equal(pendingAiSuggestions(review).length, 2);
  assert.equal(submissionCount(true, human.items, 1), 0);
  assert.throws(() => humanDraft(review, human), { status: 409 });
  await assert.rejects(submitHuman(review, human), { status: 409 });
  await assert.rejects(pushAi(filePath, incoming), { status: 409 });

  review = await decide(review, { filePath, updatedAt: review.updatedAt, ids: ["ai-1"], status: "accepted" });
  assert.deepEqual(pendingAiSuggestions(await loadReviewForEdit(filePath)).map(({ id }) => id), ["ai-2"]);
  review = await decide(review, { filePath, updatedAt: review.updatedAt, ids: ["ai-2"], status: "rejected", reason: "   " });
  assert.equal(pendingAiSuggestions(review).length, 0);
  assert.equal(review.pendingRejections, undefined);
  assert.equal(humanDraft(review, human).activeItems[0].id, "human-1");
});

test("等待态以本窗口提交落盘为准，收到建议或切换文档后退出", () => {
  const sameDocument = { switched: false, reviewingAi: false, submitted: false };
  const submitted = { ...sameDocument, submitted: true };
  const received = { ...sameDocument, reviewingAi: true };
  assert.equal(updateSubmissionPhase("idle", sameDocument), "idle");
  assert.equal(updateSubmissionPhase("idle", submitted), "idle");
  assert.equal(updateSubmissionPhase("submitting", sameDocument), "submitting");
  assert.equal(updateSubmissionPhase("submitting", submitted), "waiting_ai");
  assert.equal(updateSubmissionPhase("waiting_ai", sameDocument), "waiting_ai");
  assert.equal(updateSubmissionPhase("waiting_ai", received), "idle");
  assert.equal(updateSubmissionPhase("submitting", received), "idle");
  assert.equal(updateSubmissionPhase("submitting", { ...received, submitted: true }), "idle");
  assert.equal(updateSubmissionPhase("waiting_ai", { ...sameDocument, switched: true }), "idle");
});

test("拒绝理由可单独提交，编辑与移除后只冻结保留的反馈", async (t) => {
  const filePath = await document(t);
  const group = { id: "same", author: "ai", label: "A", title: "同一原因", reason: "", color: "orange", createdAt: new Date().toISOString() };
  const { review } = await pushAi(filePath, {
    groups: [group], items: [item("ai", "ai-1"), item("ai", "ai-2")].map((entry) => ({ ...entry, groupId: group.id })),
  });
  await decide(review, { filePath, updatedAt: review.updatedAt, ids: ["ai-1", "ai-2"], status: "rejected", reason: "  保留原稿  " });
  const reopened = await loadReviewForEdit(filePath);
  assert.deepEqual(reopened.pendingRejections.map(({ itemId, groupTitle, reason }) => ({ itemId, groupTitle, reason })), [
    { itemId: "ai-1", groupTitle: group.title, reason: "保留原稿" },
    { itemId: "ai-2", groupTitle: group.title, reason: "保留原稿" },
  ]);
  assert.equal(pendingAiSuggestions(reopened).length, 0);
  const [first] = reopened.pendingRejections;
  const edited = humanDraft(reopened, { groups: [], items: [], pendingRejections: [{ id: first.id, reason: "保留原文节奏" }] });
  await saveReview(edited);
  assert.equal(submissionCount(false, [], edited.pendingRejections.length), 1);
  const { record, outboxPath } = await submitHuman(await loadReviewForEdit(filePath), { groups: [], items: [] });
  assert.deepEqual(record.submission.rejectedSuggestions, [{ ...first, reason: "保留原文节奏" }]);
  assert.deepEqual(record.submission.ungrouped, { changes: [], comments: [] });
  assert.deepEqual(JSON.parse(await readFile(outboxPath, "utf8")), { schemaVersion: 1, ...record });
  assert.deepEqual((await loadReviewForEdit(filePath)).pendingRejections, []);
});

test("新一轮先排队，待拒绝反馈提交后用未变的正文安全消费", async (t) => {
  const filePath = await document(t);
  const { review } = await pushAi(filePath, { groups: [], items: [item("ai", "current")] });
  const request = requestFor(review, "next-round");
  const inbox = getAidocInboxDir(filePath);
  await mkdir(inbox, { recursive: true });
  const incoming = await writeRequest(inbox, request);
  let latest;
  let consumed;
  let operations = Promise.resolve();
  const watcher = watchInbox(filePath, {
    pollMs: 60_000,
    queue: (task) => (operations = operations.then(task)),
    onScan: (_path, scan) => {
      latest = scan;
      if (scan.review) consumed = scan.review;
    },
    onError: (error) => assert.fail(error),
  });
  t.after(watcher.stop);
  await eventually(() => latest?.queued === 1);
  assert.deepEqual(await loadReviewForEdit(filePath), review);
  const rejected = await decide(review, { filePath, updatedAt: review.updatedAt, ids: ["current"], status: "rejected", reason: "保留文意" });
  assert.deepEqual(await consumeInboxRequest(filePath, request), { ok: false, code: "review-in-progress" });
  assert.ok((await stat(incoming)).isFile());
  await submitHuman(rejected, { groups: [], items: [] });
  watcher.schedule();
  await eventually(() => consumed?.processedRequestIds?.includes(request.requestId));
  assert.equal(latest.queued, 0);
  assert.deepEqual(pendingAiSuggestions(consumed).map(({ id }) => id), ["next-round"]);
  await assert.rejects(stat(incoming), { code: "ENOENT" });
});

test("已排队请求的基准正文若因采纳而变化，则保留请求并报告冲突", async (t) => {
  const filePath = await document(t);
  const { review } = await pushAi(filePath, { groups: [], items: [{ ...item("ai", "current"), kind: "edit", proposedText: "这里" }] });
  const request = requestFor(review, "old-base");
  assert.equal((await consumeInboxRequest(filePath, request)).code, "review-in-progress");
  const accepted = await decide(review, { filePath, updatedAt: review.updatedAt, ids: ["current"], status: "accepted" });
  assert.equal((await consumeInboxRequest(filePath, request)).code, "version-conflict");
  assert.deepEqual(await loadReviewForEdit(filePath), accepted);
});
