import assert from "node:assert/strict";
import { access, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  createInitialReviewFile,
  createQuoteAnchor,
  getReviewSidecarPath,
  summarizeHumanSubmission,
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

test("stdio 注册三个工具，非阻塞打开返回状态并可通过桥接查询", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, directory, startClient } = await fixture(t);
  let opened: BridgeOpenSessionRequest | undefined;
  const bridge = await startMockBridge(filePath, discoveryPath, { onOpen: (request) => { opened = request; } });
  t.after(() => bridge.close());
  const client = await startClient();
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), [
    "open_review_session", "get_review_state", "push_ai_suggestions",
  ]);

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

test("默认等待提交，发送递增心跳并只处理匹配的文件与 waitId", { timeout: 5_000 }, async (t) => {
  const { filePath, discoveryPath, startClient } = await fixture(t);
  const opened = deferred<BridgeOpenSessionRequest>();
  const bridge = await startMockBridge(filePath, discoveryPath, { onOpen: opened.resolve });
  t.after(() => bridge.close());
  const client = await startClient();
  const seenHeartbeats: number[] = [];
  const heartbeats = deferred<void>();
  const pending = client.callTool({
    name: "open_review_session", arguments: { filePath, timeoutMs: 10_000, heartbeatMs: 50 },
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
  const event = { type: "human_submitted", filePath, waitId: request.waitId, submission, note: "请先看批注" } as const;
  bridge.broadcast({ ...event, waitId: "another-request", note: "不匹配的会话" });
  bridge.broadcast({ ...event, filePath: filePath + ".other.md", note: "不匹配的文件" });
  bridge.broadcast(event);

  const response = CallToolResultSchema.parse(await pending);
  const output = content(response);
  assert.deepEqual(seenHeartbeats.slice(0, 2), [1, 2]);
  assert.equal(output.status, "submitted");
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

test("桥接缺失时读取初始状态并创建伴生版本，已保存的草稿归档到上一版", { timeout: 5_000 }, async (t) => {
  const { filePath, sidecarPath, startClient } = await fixture(t);
  const client = await startClient();
  const initial = content(await client.callTool({ name: "get_review_state", arguments: { filePath } }));
  assert.equal(initial.source, "sidecar");
  const initialReview = initial.review as ReviewDocumentFile;
  assert.equal(initialReview.currentVersionId, "v1");
  assert.equal(initialReview.versions[0]?.markdown, markdown);
  await assert.rejects(access(sidecarPath), { code: "ENOENT" });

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

test("离线遇到无效伴生 JSON 时保留已有内容", { timeout: 5_000 }, async (t) => {
  const { filePath, sidecarPath, startClient } = await fixture(t);
  const client = await startClient();
  const raw = "{broken";
  await writeFile(sidecarPath, raw);
  const response = await client.callTool({ name: "push_ai_suggestions", arguments: { filePath, ...suggestions } });
  assert.match(errorText(response), /JSON/);
  assert.equal(await readFile(sidecarPath, "utf8"), raw);
});
