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
import { humanDraft, loadReviewForEdit, readReviewReadOnly, saveReview, submitHuman } from "../electron/store.ts";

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
  const stop = watchInbox(file, {
    pollMs: 30,
    queue: (task) => (queue = queue.then(task)),
    onScan: (_path, conflicts, updated) => scans.push({ conflicts, updated }),
    onError: (error) => errors.push(error),
  });
  t.after(stop);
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
  const stop = watchInbox(file, {
    pollMs: 60_000,
    queue: (task) => task(),
    onScan: (_path, conflicts, updated) => scans.push({ conflicts, updated }),
    onError: (error) => assert.fail(error),
  });
  t.after(stop);
  await eventually(() => scans.some(({ conflicts }) => conflicts === 2));
  assert.ok(scans.every(({ updated }) => updated === undefined));
  assert.equal(await readFile(getReviewSidecarPath(file), "utf8"), sidecar);
  assert.ok((await Promise.all(files.map((path) => stat(path)))).every((file) => file.isFile()));
});
