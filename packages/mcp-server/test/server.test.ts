import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  createInitialReviewFile,
  createQuoteAnchor,
  createSubmissionRecord,
  getAidocInboxDir,
  getInboxRequestPath,
  getOutboxSubmissionPath,
  getReviewSidecarPath,
  hashMarkdown,
  summarizeHumanSubmission,
  validateInboxRequest,
} from "@aidoc-collab/shared";
import type { BridgeOpenSessionRequest, ReasonGroup, ReviewDocumentFile, RevisionItem } from "@aidoc-collab/shared";
import { startMockBridge } from "./mock-bridge.js";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const markdown = "# 文稿\n\n原句需要斟酌。\n";
const createdAt = "2026-12-13T00:00:00.000Z";
const humanGroup = {
  id: "human-A", label: "A", color: "cyan", author: "human", title: "统一口吻",
  reason: "删掉模糊词，给出明确动作。", createdAt,
} satisfies ReasonGroup;
const humanChange = {
  id: "human-1", author: "human", groupId: humanGroup.id, kind: "edit",
  anchor: createQuoteAnchor(markdown, 6, 12), originalText: "原句需要斟酌", proposedText: "请核对原句",
  status: "pending", createdAt,
} satisfies RevisionItem;
const humanComment = {
  ...humanChange, id: "human-2", kind: "comment", proposedText: "", note: "有没有更口语的说法？",
} satisfies RevisionItem;
const ungrouped = {
  id: "human-3", author: "human", kind: "comment", anchor: humanChange.anchor,
  originalText: humanChange.originalText, proposedText: "", note: "可以提供一个例子", status: "pending", createdAt,
} satisfies RevisionItem;
const aiGroup = {
  ...humanGroup, id: "ai-A", author: "ai",
  humanFeedback: { status: "accepted", message: "已采纳措辞建议", refItemIds: [humanChange.id] },
} satisfies ReasonGroup;
const aiItem = { ...humanChange, id: "ai-1", author: "ai", groupId: aiGroup.id } satisfies RevisionItem;
const suggestions = { groups: [aiGroup], items: [aiItem], summary: "统一口吻" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function humanDraft(filePath: string): ReviewDocumentFile {
  return {
    ...createInitialReviewFile(filePath, markdown),
    activeGroups: [humanGroup],
    activeItems: [humanChange, humanComment, ungrouped],
  };
}

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(import.meta.dirname, ".mcp-test-")));
  const filePath = join(directory, "审阅 #1 & 记录.md");
  const discoveryPath = join(directory, "bridge.json");
  const sidecarPath = getReviewSidecarPath(filePath);
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(filePath, markdown);
  return {
    directory, filePath, discoveryPath, sidecarPath,
    async startClient(env: Record<string, string> = {}) {
      const client = new Client({ name: "aidoc-integration", version: "1.0.0" });
      clients.push(client);
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", cliPath],
        env: { AIDOC_BRIDGE_PATH: discoveryPath, AIDOC_DESKTOP_LAUNCH_CMD: "exit 1", ...env },
        stderr: "inherit",
      });
      await client.connect(transport);
      return client;
    },
  };
}

function content(value: unknown) {
  const response = CallToolResultSchema.parse(value);
  assert.equal(response.isError, undefined, JSON.stringify(response.content));
  assert.ok(response.structuredContent);
  return response.structuredContent;
}

function errorText(value: unknown) {
  const response = CallToolResultSchema.parse(value);
  assert.equal(response.isError, true, JSON.stringify(response));
  const first = response.content[0];
  assert.equal(first?.type, "text");
  return first.text;
}

test("stdio 注册五个工具及能力标注，旧入口仍可非阻塞打开和查询", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, directory, startClient } = await fixture(t);
  let opened: BridgeOpenSessionRequest | undefined;
  const bridge = await startMockBridge(filePath, discoveryPath, { onOpen: (request) => { opened = request; } });
  t.after(() => bridge.close());
  const client = await startClient();
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(({ name }) => name), [
    "open_review_session", "start_review", "get_review_state", "get_submission", "push_ai_suggestions",
  ]);
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  for (const name of ["get_review_state", "get_submission"]) {
    assert.deepEqual(tools.find((tool) => tool.name === name)?.annotations, readOnly);
  }
  assert.deepEqual(tools.find(({ name }) => name === "start_review")?.annotations, {
    ...readOnly, readOnlyHint: false, idempotentHint: false,
  });

  const alias = join(directory, "别名.md");
  await symlink(filePath, alias);
  const open = content(await client.callTool({
    name: "open_review_session", arguments: { filePath: alias, title: "第一轮", waitForUser: false },
  }));
  assert.equal(open.status, "opened");
  assert.equal(open.source, "bridge");
  assert.deepEqual(opened, { filePath, title: "第一轮", waitId: open.waitId });

  const state = content(await client.callTool({ name: "get_review_state", arguments: { filePath } }));
  assert.equal(state.source, "bridge");
  assert.deepEqual(state.review, open.review);
});

test("离线状态和提交查询只读，缺失文件时不创建伴生文件或通道目录", { timeout: 5_000 }, async (t) => {
  const { directory, filePath, sidecarPath, startClient } = await fixture(t);
  const client = await startClient();
  const before = await readdir(directory);
  const state = content(await client.callTool({ name: "get_review_state", arguments: { filePath } }));
  const initial = state.review as ReviewDocumentFile;
  assert.equal(state.source, "sidecar");
  assert.equal(initial.currentVersionId, "v1");
  assert.equal(initial.versions[0]?.markdown, markdown);
  const absent = content(await client.callTool({ name: "get_submission", arguments: { filePath } }));
  assert.equal(absent.status, "no_submission");
  assert.deepEqual(await readdir(directory), before);

  const raw = JSON.stringify(humanDraft(filePath));
  await writeFile(sidecarPath, raw);
  const { mtimeMs } = await stat(sidecarPath);
  await client.callTool({ name: "get_review_state", arguments: { filePath } });
  assert.equal((await stat(sidecarPath)).mtimeMs, mtimeMs);
  assert.equal(await readFile(sidecarPath, "utf8"), raw);
  assert.equal(await readFile(filePath, "utf8"), markdown);
});

function formalSubmission(filePath: string, sequence: number) {
  return createSubmissionRecord({
    submissionId: `submission-${sequence}`,
    sessionId: "session-1",
    roundId: `round-${sequence}`,
    documentPath: filePath,
    baseVersionId: "v1",
    baseMarkdownHash: hashMarkdown(markdown),
    submittedAt: `2026-12-13T00:00:0${sequence}.000Z`,
    note: "请先看批注",
    submission: summarizeHumanSubmission(humanDraft(filePath)),
  });
}

test("离线按最新指针读 outbox，按轮次读旧提交，整份提交保留冻结内容", { timeout: 5_000 }, async (t) => {
  const { filePath, sidecarPath, startClient } = await fixture(t);
  const first = formalSubmission(filePath, 1);
  const latest = formalSubmission(filePath, 2);
  const outboxPath = getOutboxSubmissionPath(filePath, latest.submissionId);
  await mkdir(dirname(outboxPath), { recursive: true });
  const outboxRaw = JSON.stringify({ ...latest, schemaVersion: 1 });
  await writeFile(outboxPath, outboxRaw);
  const sidecarRaw = JSON.stringify({
    ...humanDraft(filePath), activeItems: [], submissions: [first], latestSubmissionId: latest.submissionId,
  });
  await writeFile(sidecarPath, sidecarRaw);
  const client = await startClient();
  const get = async (query = {}) => content(await client.callTool({ name: "get_submission", arguments: { filePath, ...query } }));

  const output = await get();
  assert.equal(output.status, "submitted");
  assert.equal(output.source, "outbox");
  assert.equal(output.submissionId, latest.submissionId);
  assert.deepEqual(output.submission, latest.submission);
  assert.equal(output.note, latest.note);
  assert.equal((await get({ submissionId: latest.submissionId, roundId: latest.roundId })).source, "outbox");
  assert.equal((await get({ submissionId: latest.submissionId, roundId: first.roundId })).status, "no_submission");
  const byRound = await get({ roundId: first.roundId });
  assert.equal(byRound.source, "sidecar");
  assert.equal(byRound.submissionId, first.submissionId);
  assert.equal(await readFile(outboxPath, "utf8"), outboxRaw);
  assert.equal(await readFile(sidecarPath, "utf8"), sidecarRaw);
});

test("没有提交索引时只从同一文档的正式发件记录恢复", { timeout: 5_000 }, async (t) => {
  const { directory, filePath, sidecarPath, startClient } = await fixture(t);
  const record = formalSubmission(filePath, 1);
  const other = formalSubmission(join(directory, "另一篇.md"), 2);
  const outboxPath = getOutboxSubmissionPath(filePath, record.submissionId);
  await mkdir(dirname(outboxPath), { recursive: true });
  for (const entry of [record, other]) {
    await writeFile(getOutboxSubmissionPath(filePath, entry.submissionId), JSON.stringify({ ...entry, schemaVersion: 1 }));
  }
  const client = await startClient();
  const latest = content(await client.callTool({ name: "get_submission", arguments: { filePath } }));
  assert.equal(latest.submissionId, record.submissionId);
  const wrongDocument = content(await client.callTool({
    name: "get_submission", arguments: { filePath, submissionId: other.submissionId },
  }));
  assert.equal(wrongDocument.status, "no_submission");
  await assert.rejects(access(sidecarPath), { code: "ENOENT" });
});

test("优先读取桥接已冻结的正式提交", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, sidecarPath, startClient } = await fixture(t);
  const record = formalSubmission(filePath, 1);
  const bridge = await startMockBridge(filePath, discoveryPath, {
    initialReview: { ...humanDraft(filePath), submissions: [record], latestSubmissionId: record.submissionId },
  });
  t.after(() => bridge.close());
  const client = await startClient();
  const output = content(await client.callTool({ name: "get_submission", arguments: { filePath } }));
  assert.equal(output.source, "bridge");
  assert.deepEqual(output.submission, record.submission);
  await assert.rejects(access(sidecarPath), { code: "ENOENT" });
});

test("start_review 默认先推后打开并立即返回，同一 requestId 重试不重复写入", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, sidecarPath, startClient } = await fixture(t);
  const requestId = "start-online-1";
  const binding = { t3ThreadId: "mcp:launch:start-review", t3ThreadTitle: "文档协作" };
  let opens = 0;
  const bridge = await startMockBridge(filePath, discoveryPath, {
    onOpen(request, _response, review) {
      opens++;
      assert.equal(request.waitId, undefined);
      assert.equal(request.t3ThreadId, binding.t3ThreadId);
      assert.equal(request.t3ThreadTitle, binding.t3ThreadTitle);
      assert.deepEqual(review.processedRequestIds, [requestId]);
      assert.deepEqual(review.activeItems, suggestions.items);
    },
  });
  t.after(() => bridge.close());
  const client = await startClient();
  for (const waitOption of [{}, { waitForUser: false }]) {
    const output = content(await client.callTool({
      name: "start_review", arguments: { filePath, requestId, ...suggestions, ...waitOption, ...binding },
    }, CallToolResultSchema, { timeout: 1_000 }));
    assert.equal(output.status, "opened");
    assert.equal(output.t3Bound, true);
    assert.equal(output.queued, false);
    assert.equal(output.requestId, requestId);
    assert.equal(output.sessionId, "session-1");
    assert.equal(output.roundId, "round-v2");
    assert.equal(output.versionId, "v2");
  }
  assert.equal(opens, 2);
  const saved = JSON.parse(await readFile(sidecarPath, "utf8")) as ReviewDocumentFile;
  assert.deepEqual(saved.versions.map(({ id }) => id), ["v1", "v2"]);
});

test("旧打开入口可一步推送并打开，缺省 requestId 自动生成", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, startClient } = await fixture(t);
  const bridge = await startMockBridge(filePath, discoveryPath, {
    onOpen(request, _response, review) {
      assert.ok(request.waitId);
      assert.equal(review.currentVersionId, "v2");
      assert.deepEqual(review.activeItems, suggestions.items);
    },
  });
  t.after(() => bridge.close());
  const client = await startClient();
  const output = content(await client.callTool({
    name: "open_review_session", arguments: { filePath, waitForUser: false, ...suggestions },
  }));
  assert.equal(output.status, "opened");
  assert.match(String(output.requestId), /^[a-f0-9-]{36}$/);
});

test("离线 start_review 原子投递标准 inbox，同一请求重试保留第一次内容", { timeout: 5_000 }, async (t) => {
  const { filePath, sidecarPath, startClient } = await fixture(t);
  const client = await startClient();
  const requestId = "start-offline-1";
  const inboxPath = getInboxRequestPath(filePath, requestId);
  const start = async (summary: string) => content(await client.callTool({
    name: "start_review", arguments: {
      filePath, ...suggestions, requestId, summary, t3ThreadId: "mcp:launch:offline", t3ThreadTitle: "仅用于桥接",
    },
  }));
  const output = await start(suggestions.summary);
  assert.equal(output.status, "queued");
  assert.equal(output.queued, true);
  assert.equal(output.t3Bound, null);
  assert.equal(output.inboxPath, inboxPath);
  const raw = await readFile(inboxPath, "utf8");
  const validated = validateInboxRequest(JSON.parse(raw));
  assert.ok(validated.ok);
  assert.deepEqual(validated.request, {
    schemaVersion: 1, documentPath: filePath, requestId, baseVersionId: "v1",
    baseMarkdownHash: hashMarkdown(markdown), createdAt: validated.request.createdAt, ...suggestions,
  });
  assert.equal((await start("重试不得覆盖")).status, "queued");
  assert.equal(await readFile(inboxPath, "utf8"), raw);
  assert.deepEqual(await readdir(getAidocInboxDir(filePath)), [requestId + ".json"]);
  await assert.rejects(access(sidecarPath), { code: "ENOENT" });
  assert.equal(await readFile(filePath, "utf8"), markdown);
});

test("默认等待提交，发送递增心跳并只处理匹配的文件与 waitId", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, startClient } = await fixture(t);
  const opened = deferred<BridgeOpenSessionRequest>();
  const bridge = await startMockBridge(filePath, discoveryPath, { onOpen: opened.resolve });
  t.after(() => bridge.close());
  const client = await startClient();
  const seenHeartbeats: number[] = [];
  const heartbeats = deferred<void>();
  const pending = client.callTool({
    name: "open_review_session", arguments: {
      filePath, timeoutMs: 10_000, heartbeatMs: 50, t3ThreadId: "mcp:launch:wait-review", t3ThreadTitle: "等待提交",
    },
  }, CallToolResultSchema, {
    timeout: 1_000,
    resetTimeoutOnProgress: true,
    onprogress: ({ progress, message }) => {
      assert.match(message ?? "", /等待人工审阅/);
      seenHeartbeats.push(progress);
      if (seenHeartbeats.length === 2) heartbeats.resolve();
    },
  });
  const request = await opened.promise;
  await heartbeats.promise;
  const submission = summarizeHumanSubmission(humanDraft(filePath));
  assert.ok(request.waitId);
  assert.equal(request.t3ThreadId, "mcp:launch:wait-review");
  assert.equal(request.t3ThreadTitle, "等待提交");
  const event = { type: "human_submitted", filePath, waitId: request.waitId, submission, note: "请先看批注" } as const;
  bridge.broadcast({ ...event, waitId: "another-request", note: "不匹配的会话" });
  bridge.broadcast({ ...event, filePath: filePath + ".other.md", note: "不匹配的文件" });
  bridge.broadcast(event);

  const response = CallToolResultSchema.parse(await pending);
  const output = content(response);
  assert.deepEqual(seenHeartbeats.slice(0, 2), [1, 2]);
  assert.equal(output.status, "submitted");
  assert.equal(output.t3Bound, true);
  assert.equal(output.waitId, request.waitId);
  assert.equal(output.note, event.note);
  assert.deepEqual(output.submission, submission);
  assert.deepEqual(submission.groups[0], { group: humanGroup, changes: [humanChange], comments: [humanComment] });
  assert.deepEqual(submission.ungrouped.comments, [ungrouped]);
  assert.match(String(output.message), /1 个理由分组、1 条改动、2 条批注/);
  assert.equal(response.content[1]?.type, "text");
  assert.deepEqual(JSON.parse(response.content[1].text), output);
});

test("提交事件先于 HTTP 响应时立即返回，留言可省略", { timeout: 4_000 }, async (t) => {
  const { filePath, discoveryPath, startClient } = await fixture(t);
  const bridge = await startMockBridge(filePath, discoveryPath, {
    onOpen(request) {
      assert.ok(request.waitId);
      bridge.broadcast({
        type: "human_submitted", filePath, waitId: request.waitId, submission: summarizeHumanSubmission(humanDraft(filePath)),
      });
      return true;
    },
  });
  t.after(() => bridge.close());
  const client = await startClient();
  const output = content(await client.callTool({ name: "open_review_session", arguments: { filePath } }));
  assert.equal(output.status, "submitted");
  assert.equal(output.note, null);
});

test("在线推送保存新版本并保留 AI 对人类修订的反馈", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, sidecarPath, startClient } = await fixture(t);
  const bridge = await startMockBridge(filePath, discoveryPath);
  t.after(() => bridge.close());
  const client = await startClient();
  const output = content(await client.callTool({ name: "push_ai_suggestions", arguments: { filePath, ...suggestions } }));
  assert.equal(output.source, "bridge");
  assert.equal(output.versionId, "v2");
  const saved = JSON.parse(await readFile(sidecarPath, "utf8")) as ReviewDocumentFile;
  assert.equal(saved.versions.at(-1)?.summary, suggestions.summary);
  assert.deepEqual(saved.activeGroups, [aiGroup]);
  assert.deepEqual(saved.activeItems, [aiItem]);
  assert.equal(await readFile(filePath, "utf8"), markdown);
});

test("桥接写入后断开时要求核对版本，避免再次离线写入", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, sidecarPath, startClient } = await fixture(t);
  const bridge = await startMockBridge(filePath, discoveryPath, {
    afterPush(response) {
      response.destroy();
      return true;
    },
  });
  t.after(() => bridge.close());
  const client = await startClient();
  const response = await client.callTool({ name: "push_ai_suggestions", arguments: { filePath, ...suggestions } });
  assert.match(errorText(response), /get_review_state/);
  const saved = JSON.parse(await readFile(sidecarPath, "utf8")) as ReviewDocumentFile;
  assert.deepEqual(saved.versions.map(({ id }) => id), ["v1", "v2"]);
});

for (const status of ["timeout", "disconnected"] as const) {
  test(`等待以 ${status} 结束时返回最新落盘草稿`, { timeout: 5_000 }, async (t) => {
    const { filePath, discoveryPath, sidecarPath, startClient } = await fixture(t);
    const draft = humanDraft(filePath);
    const bridge = await startMockBridge(filePath, discoveryPath, {
      async onOpen() {
        await writeFile(sidecarPath, JSON.stringify(draft));
        if (status === "disconnected") bridge.disconnect();
      },
    });
    t.after(() => bridge.close());
    const client = await startClient();
    const response = await client.callTool({
      name: "open_review_session", arguments: { filePath, timeoutMs: 350 },
    });
    const output = content(response);
    assert.equal(output.status, status);
    assert.equal(output.source, "sidecar");
    assert.deepEqual(output.review, draft);
  });
}

test("离线旧推送接口创建伴生版本，并将已保存草稿归档到上一版", { timeout: 5_000 }, async (t) => {
  const { filePath, sidecarPath, startClient } = await fixture(t);
  const client = await startClient();
  const first = content(await client.callTool({ name: "push_ai_suggestions", arguments: { filePath, ...suggestions } }));
  assert.equal(first.source, "sidecar");
  assert.equal(first.versionId, "v2");
  const saved = JSON.parse(await readFile(sidecarPath, "utf8")) as ReviewDocumentFile;
  assert.deepEqual(saved.versions.map(({ id }) => id), ["v1", "v2"]);
  assert.deepEqual(saved.activeGroups, suggestions.groups);
  assert.deepEqual(saved.activeItems, suggestions.items);

  const draft = humanDraft(filePath);
  await writeFile(sidecarPath, JSON.stringify({ ...saved, activeGroups: draft.activeGroups, activeItems: draft.activeItems }));
  const second = content(await client.callTool({ name: "push_ai_suggestions", arguments: { filePath, ...suggestions } }));
  assert.equal(second.versionId, "v3");
  const state = content(await client.callTool({ name: "get_review_state", arguments: { filePath } }));
  const review = state.review as ReviewDocumentFile;
  assert.deepEqual(review.versions[1]?.items, draft.activeItems);
  assert.deepEqual(review.versions[1]?.groups, draft.activeGroups);
  assert.deepEqual(review.activeItems, suggestions.items);
  assert.equal(await readFile(filePath, "utf8"), markdown);
});

test("多个离线 MCP 进程同时推送时保留各自的版本", { timeout: 5_000 }, async (t) => {
  const { filePath, sidecarPath, startClient } = await fixture(t);
  const clients = await Promise.all([startClient(), startClient(), startClient()]);
  const results = await Promise.all(clients.map(async (client, index) => content(await client.callTool({
    name: "push_ai_suggestions", arguments: { filePath, ...suggestions, summary: `建议 ${index}` },
  }))));
  assert.deepEqual(results.map(({ versionId }) => versionId).sort(), ["v2", "v3", "v4"]);
  const review = JSON.parse(await readFile(sidecarPath, "utf8")) as ReviewDocumentFile;
  assert.deepEqual(review.versions.slice(1).map(({ summary }) => summary).sort(), ["建议 0", "建议 1", "建议 2"]);
});

test("离线打开返回状态，等待模式给出可操作错误", { timeout: 5_000 }, async (t) => {
  const { filePath, startClient } = await fixture(t);
  const client = await startClient();
  const response = await client.callTool({ name: "open_review_session", arguments: { filePath, waitForUser: false } });
  assert.equal(content(response).status, "offline");
  const waiting = await client.callTool({ name: "open_review_session", arguments: { filePath } });
  assert.match(errorText(waiting), /手动启动桌面应用.*AIDOC_DESKTOP_LAUNCH_CMD/);
});

test("桌面启动命令公布桥接地址后，MCP 继续打开文档", { timeout: 5_000 }, async (t) => {
  const { directory, filePath, discoveryPath, startClient } = await fixture(t);
  const staged = join(directory, "staged-bridge.json");
  const bridge = await startMockBridge(filePath, staged);
  t.after(() => bridge.close());
  const client = await startClient({
    AIDOC_TEST_BRIDGE_STAGED: staged,
    AIDOC_DESKTOP_LAUNCH_CMD: "node -e \"require('node:fs').copyFileSync(process.env.AIDOC_TEST_BRIDGE_STAGED, process.env.AIDOC_BRIDGE_PATH)\"",
  });
  const response = await client.callTool({ name: "open_review_session", arguments: { filePath, waitForUser: false } });
  assert.equal(content(response).status, "opened");
  assert.equal(await readFile(discoveryPath, "utf8"), await readFile(staged, "utf8"));
});

test("start_review 先投递，再尝试启动桌面端并打开原稿", { timeout: 5_000 }, async (t) => {
  const { directory, filePath, sidecarPath, startClient } = await fixture(t);
  const staged = join(directory, "staged-bridge.json");
  const requestId = "startup-request";
  const inboxPath = getInboxRequestPath(filePath, requestId);
  const bridge = await startMockBridge(filePath, staged, {
    async onOpen(request, _response, review) {
      assert.equal(review.currentVersionId, "v1", "重连后仍由桌面端消费 inbox");
      assert.equal(request.t3ThreadId, "mcp:launch:cold-start");
      assert.equal(request.t3ThreadTitle, "冷启动");
      const input = validateInboxRequest(JSON.parse(await readFile(inboxPath, "utf8")));
      assert.ok(input.ok);
      assert.equal(input.request.requestId, requestId);
    },
  });
  t.after(() => bridge.close());
  const client = await startClient({
    AIDOC_TEST_BRIDGE_STAGED: staged,
    AIDOC_TEST_INBOX_PATH: inboxPath,
    AIDOC_DESKTOP_LAUNCH_CMD: "node -e \"const fs = require('node:fs'); fs.accessSync(process.env.AIDOC_TEST_INBOX_PATH); fs.copyFileSync(process.env.AIDOC_TEST_BRIDGE_STAGED, process.env.AIDOC_BRIDGE_PATH)\"",
  });
  const output = content(await client.callTool({
    name: "start_review", arguments: {
      filePath, requestId, ...suggestions, t3ThreadId: "mcp:launch:cold-start", t3ThreadTitle: "冷启动",
    },
  }));
  assert.equal(output.status, "opened");
  assert.equal(output.queued, true);
  assert.equal(output.t3Bound, true);
  assert.equal(output.source, "bridge");
  await assert.rejects(access(sidecarPath), { code: "ENOENT" });
});

test("离线遇到无效伴生 JSON 时保留已有内容", { timeout: 5_000 }, async (t) => {
  const { filePath, sidecarPath, startClient } = await fixture(t);
  const client = await startClient();
  const raw = "{broken";
  await writeFile(sidecarPath, raw);
  const response = await client.callTool({ name: "push_ai_suggestions", arguments: { filePath, ...suggestions } });
  assert.match(errorText(response), /JSON/);
  assert.equal(await readFile(sidecarPath, "utf8"), raw);
});
