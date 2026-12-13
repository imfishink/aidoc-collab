import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  BRIDGE_ROUTES, createQuoteAnchor, getAidocChannelDir, getAidocOutboxDir, getInboxRequestPath, getOutboxSubmissionPath,
  getReviewSidecarPath, hashMarkdown, writeOpenRequest,
} from "@aidoc-collab/shared";
import { _electron } from "playwright-core";
import { selectText } from "../packages/desktop/scripts/select-text.mjs";
import { assertRail } from "../packages/desktop/scripts/assert-rail.mjs";
import { createMockT3 } from "../packages/desktop/test/mock-t3.mjs";

const desktopDir = fileURLToPath(new URL("../packages/desktop/", import.meta.url));
const cliPath = fileURLToPath(new URL("../packages/mcp-server/dist/cli.js", import.meta.url));
const aidocPath = fileURLToPath(new URL("../packages/mcp-server/bin/aidoc", import.meta.url));
const exec = promisify(execFile);
const lead = "第一句可以写得更直接。";
const aside = "第二句留给读者判断。";
const closing = "第三句补上一个例子。";
const markdown = `# 全链路验收\n\n${lead}${aside}${closing}\n\n- 保留列表\n\n> 保留引用\n`;
const createdAt = "2026-12-13T00:00:00.000Z";

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidoc-e2e-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "验收 文档 #1.md");
  const discovery = join(directory, "bridge.json");
  const profile = join(directory, "electron");
  await mkdir(profile);
  await writeFile(filePath, markdown);
  const mockT3 = await createMockT3(directory);
  return { directory, filePath, discovery, mockT3, env: {
    AIDOC_HEADLESS: process.env.AIDOC_HEADLESS ?? "1",
    AIDOC_BRIDGE_PATH: discovery,
    AIDOC_DESKTOP_USER_DATA: profile,
    AIDOC_BINDINGS_PATH: join(directory, "bindings.json"),
    T3CODE_CLI_PATH: mockT3.cli,
  } };
}

async function withDesktop({ env, discovery }, run) {
  const electron = await _electron.launch({
    cwd: desktopDir, args: [desktopDir], env: { ...process.env, ...env }, timeout: 15_000,
  });
  const child = electron.process();
  try {
    const page = await electron.firstWindow({ timeout: 8_000 });
    page.setDefaultTimeout(7_000);
    await page.getByText("AI协作文档", { exact: true }).waitFor();
    assert.equal((await readJson(discovery)).pid, child.pid);
    await run(page, electron);
  } finally {
    if (child.exitCode === null && child.signalCode === null) await electron.close();
    await assert.rejects(stat(discovery), { code: "ENOENT" });
  }
}

async function withClient({ directory, env }, run) {
  const client = new Client({ name: "aidoc-collab-e2e", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath],
    cwd: directory,
    env,
    stderr: "inherit",
  });
  try {
    await client.connect(transport);
    return await run(client);
  } finally {
    const pid = transport.pid;
    await client.close();
    if (pid !== null) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
}

async function call(client, name, args, options) {
  const result = await client.callTool({ name, arguments: args }, CallToolResultSchema, options);
  assert.ok(!result.isError && result.structuredContent, JSON.stringify(result.content));
  return result.structuredContent;
}

function reasonGroup(id, color, title, reason) {
  return { id, label: id, color, title, reason, author: "ai", createdAt };
}

function edit(id, groupId, originalText, proposedText) {
  const start = markdown.indexOf(originalText);
  assert.ok(start >= 0);
  return {
    id, groupId, originalText, proposedText, author: "ai", kind: "edit", status: "pending", createdAt,
    anchor: createQuoteAnchor(markdown, start, start + originalText.length),
  };
}

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

async function fileSnapshot(path) {
  const [content, info] = await Promise.all([readFile(path, "utf8"), stat(path, { bigint: true })]);
  return { content, inode: info.ino, modified: info.mtimeNs };
}

test("真实桌面端与 MCP stdio 完成两轮审阅和定稿", { timeout: 50_000 }, async (t) => {
  const setup = await fixture(t);
  const { filePath } = setup;
  const sidecar = getReviewSidecarPath(filePath);
  await withDesktop(setup, async (page) => {
    await withClient(setup, async (client) => {
      const first = {
        filePath,
        groups: [
          reasonGroup("A", "orange", "由结果带出例子", "先给结论，再给具体例子。"),
          reasonGroup("B", "cyan", "留个问题", "让读者想一想。"),
        ],
        items: [edit("a1", "A", lead, "先讲结论。"), edit("a2", "A", closing, "随后举一个例子。"),
          edit("b1", "B", aside, "你会怎么判断？")],
      };
      const progress = [];
      const heartbeat = Promise.withResolvers();
      let waiting = true;
      const opening = call(client, "start_review", {
        ...first, title: "MCP 全链路审阅", waitForUser: true, timeoutMs: 25_000, heartbeatMs: 100,
      }, { timeout: 30_000, onprogress: (entry) => {
        progress.push(entry);
        if (progress.length === 2) heartbeat.resolve();
      } }).finally(() => { waiting = false; });
      // 页面断言失败时也接住可能随后返回的 RPC 错误。
      void opening.catch(() => {});
      await page.getByRole("button", { name: "MCP 全链路审阅", exact: true }).waitFor();
      await page.getByRole("button", { name: "已连 AI", exact: true }).waitFor();
      await page.getByRole("heading", { name: "AI 修订原因" }).waitFor();
      assert.equal(await page.locator(".article .revision-badge").filter({ hasText: /^A$/u }).count(), 2);
      assert.equal(await page.locator(".article .revision-badge").filter({ hasText: /^B$/u }).count(), 1);
      await Promise.race([heartbeat.promise, delay(3_000, null, { ref: false }).then(() => assert.fail("未收到两次 MCP 心跳"))]);
      assert.deepEqual(progress.slice(0, 2).map(({ progress }) => progress), [1, 2]);
      assert.match(progress[0].message, /等待人工审阅提交/u);
      assert.ok(waiting, "收到心跳时 MCP 调用仍应等待提交");

      const initial = await readJson(sidecar);
      assert.deepEqual(initial.versions.map(({ id }) => id), ["v1", "v2"]);
      assert.deepEqual(initial.versions[1].groups, first.groups);
      assert.deepEqual(initial.versions[1].items, first.items);
      assert.equal(await readFile(filePath, "utf8"), markdown);

      assert.equal(await page.locator(".article").getAttribute("contenteditable"), "false");
      await page.getByRole("button", { name: "全部拒绝", exact: true }).click();
      await page.getByRole("heading", { name: "人工修订与理由" }).waitFor();
      const originalLead = lead.slice(0, -1);
      const edited = "先把结论说清楚";
      await selectText(page, originalLead);
      await page.keyboard.insertText(edited);
      await page.locator(".article .revision.added").filter({ hasText: edited }).waitFor();
      await selectText(page, aside);
      await page.getByRole("button", { name: "仅批注" }).click();
      await page.locator(".article .revision.commented").waitFor();
      const reason = "先把结论说清楚，再邀请读者判断。";
      const commentReason = "让读者自己判断。";
      await page.getByRole("textbox", { name: "填写改字理由" }).fill(reason);
      await page.getByRole("textbox", { name: "填写纯批注理由" }).fill(commentReason);
      assert.ok(waiting, "未点击提交前 MCP 调用应继续等待");
      await page.getByRole("button", { name: "提交给 AI (2)", exact: true }).click();
      const answer = await Promise.race([opening,
        delay(2_000, null, { ref: false }).then(() => assert.fail("点击提交后 2 秒内 MCP 尚未解除等待")),
      ]);
      assert.equal(answer.status, "submitted");
      assert.equal(answer.source, "bridge");
      assert.equal(answer.filePath, filePath);
      assert.equal(answer.submission.versionId, "v3");
      assert.equal(answer.submission.markdown, markdown);
      assert.deepEqual(answer.submission.groups, []);
      const { changes, comments } = answer.submission.ungrouped;
      assert.equal(changes.length, 1);
      assert.equal(comments.length, 1);
      assert.equal(changes[0].kind, "edit");
      assert.equal(changes[0].note, reason);
      assert.equal(changes[0].originalText, originalLead);
      assert.equal(changes[0].proposedText, edited);
      assert.equal(comments[0].kind, "comment");
      assert.equal(comments[0].note, commentReason);
      assert.equal(comments[0].anchor.exact, aside);
      assert.equal(comments[0].proposedText, "");
      await page.getByText("已提交给 AI", { exact: true }).waitFor();
      await page.getByRole("button", { name: "离线", exact: true }).waitFor();
      assert.equal(await readFile(filePath, "utf8"), markdown);

      const feedback = { status: "accepted", message: "已采纳开场改字，并按批注保留判断空间。",
        refItemIds: [changes[0].id, comments[0].id] };
      const second = await call(client, "start_review", {
        filePath, summary: "按人工反馈定稿",
        groups: [{ ...reasonGroup("C", "emerald", "采纳人工修改", reason), humanFeedback: feedback }],
        items: [edit("c1", "C", originalLead, edited), edit("c2", "C", aside, "你会怎么判断？")],
      });
      assert.equal(second.status, "opened");
      assert.equal(second.source, "bridge");
      assert.equal(second.versionId, "v4");
      await page.getByText(feedback.message, { exact: true }).waitFor();
      await page.getByRole("button", { name: "全部采纳" }).click();
      await page.getByText("已采纳修订", { exact: true }).waitFor();
      const finalMarkdown = markdown.replace(originalLead, edited).replace(aside, "你会怎么判断？");
      assert.equal(await readFile(filePath, "utf8"), finalMarkdown);
      const preview = page.getByRole("button", { name: "纯净预览", pressed: false });
      await preview.click();
      await page.getByRole("button", { name: "纯净预览", pressed: true }).waitFor();
      assert.equal(await page.locator(".article .revision, .article .revision-badge").count(), 0);

      const persisted = await readJson(sidecar);
      assert.equal(persisted.currentVersionId, "v5");
      assert.deepEqual(persisted.activeItems, []);
      assert.deepEqual(persisted.activeGroups, []);
      assert.deepEqual(persisted.versions.map(({ id, markdown }) => [id, markdown]), [
        ["v1", markdown], ["v2", markdown], ["v3", markdown], ["v4", markdown], ["v5", finalMarkdown],
      ]);
      assert.deepEqual(persisted.versions[2].groups, []);
      assert.deepEqual(persisted.versions[2].items, [...changes, ...comments]);
      assert.deepEqual(persisted.versions[3].groups[0].humanFeedback, feedback);
      assert.deepEqual(persisted.versions[3].items.map(({ id, status }) => [id, status]), [
        ["c1", "accepted"], ["c2", "accepted"],
      ]);
      const state = await call(client, "get_review_state", { filePath });
      assert.equal(state.source, "bridge");
      assert.deepEqual(state.review, persisted);

      const timed = call(client, "start_review", { filePath, waitForUser: true, timeoutMs: 1_000 });
      void timed.catch(() => {});
      await page.getByRole("button", { name: "已连 AI", exact: true }).waitFor();
      assert.equal((await timed).status, "timeout");
      await page.getByRole("button", { name: "离线", exact: true }).waitFor();
    });
  });
});

test("v1.1 文件通道、在线幂等和正式提交只读查询", { timeout: 50_000 }, async (t) => {
  const setup = await fixture(t);
  const { filePath } = setup;
  const sidecar = getReviewSidecarPath(filePath);
  const original = await fileSnapshot(filePath);
  let outboxPath;
  let frozenOutbox;
  let frozenRecord;

  async function checkUnopened(client, source) {
    const state = await call(client, "get_review_state", { filePath });
    assert.equal(state.source, source);
    assert.equal(state.review.currentVersionId, "v1");
    const submission = await call(client, "get_submission", { filePath });
    assert.equal(submission.status, "no_submission");
    await assert.rejects(stat(sidecar), { code: "ENOENT" });
    await assert.rejects(stat(getAidocChannelDir(filePath)), { code: "ENOENT" });
    assert.deepEqual(await fileSnapshot(filePath), original);
  }

  await withClient(setup, (client) => checkUnopened(client, "sidecar"));
  await withDesktop(setup, async (page) => {
    await withClient(setup, async (client) => {
      await checkUnopened(client, "bridge");
      const group = reasonGroup("A", "orange", "缩短开场", "第一句先给结论。");
      const online = {
        filePath, requestId: "v11-online", title: "v1.1 文件通道验收", waitForUser: false,
        groups: [group], items: [edit("online-1", "A", lead, "先给结论。")],
      };
      const start = (input) => call(client, "start_review", input, { timeout: 8_000 });
      const results = await Promise.all([start(online), start(online)]);
      for (const opened of results) {
        assert.equal(opened.source, "bridge");
        assert.equal(opened.status, "opened");
        assert.equal(opened.requestId, online.requestId);
        assert.equal(opened.versionId, "v2");
        assert.equal(opened.waitId, undefined);
        assert.equal(opened.review.submissions?.length ?? 0, 0);
        assert.deepEqual(opened.review.activeItems, online.items);
      }
      await page.getByRole("button", { name: online.title, exact: true }).waitFor();
      await page.locator(".article .revision.added").filter({ hasText: "先给结论。" }).waitFor();
      const current = await readJson(sidecar);
      assert.deepEqual(current.versions.map(({ id }) => id), ["v1", "v2"]);
      assert.deepEqual(current.processedRequestIds, [online.requestId]);

      const request = {
        schemaVersion: 1, requestId: "v11-inbox", documentPath: filePath, sessionId: current.sessionId,
        roundId: current.activeRoundId, baseVersionId: current.currentVersionId, baseMarkdownHash: hashMarkdown(markdown),
        groups: [group], items: [edit("inbox-1", "A", lead, "先写清楚结论。")], createdAt,
      };
      const pending = getInboxRequestPath(filePath, request.requestId);
      const archived = join(dirname(pending), "processed", request.requestId + ".json");
      await mkdir(dirname(pending), { recursive: true });
      await writeFile(pending + ".tmp", JSON.stringify(request));
      await rename(pending + ".tmp", pending);
      await page.getByText(/新一轮建议正在排队/u).waitFor();
      assert.deepEqual((await readJson(sidecar)).activeItems, online.items);
      await page.getByRole("button", { name: "全部拒绝", exact: true }).click();
      await page.locator(".article .revision.added").filter({ hasText: "先写清楚结论。" }).waitFor();
      assert.deepEqual(await readJson(archived), request);
      await assert.rejects(stat(pending), { code: "ENOENT" });
      const afterInbox = await fileSnapshot(sidecar);
      const replayed = await start({ ...online, requestId: request.requestId, groups: request.groups, items: request.items });
      assert.equal(replayed.versionId, "v4");
      assert.deepEqual(replayed.review.processedRequestIds, [online.requestId, request.requestId]);
      assert.deepEqual(replayed.review.activeItems, request.items);
      assert.deepEqual(await fileSnapshot(sidecar), afterInbox);

      await page.getByRole("button", { name: "全部拒绝", exact: true }).click();
      await page.getByRole("heading", { name: "人工修订与理由" }).waitFor();
      await selectText(page, aside);
      await page.getByRole("button", { name: "仅批注" }).click();
      await page.locator(".article .revision.commented").waitFor();
      const note = "请在下一轮保留这个问题。";
      await page.getByRole("textbox", { name: "填写纯批注理由" }).fill(note);
      await page.getByRole("button", { name: "提交给 AI (1)", exact: true }).click();
      await page.getByText("已保存修订（未连 AI）", { exact: true }).waitFor();
      const saved = await readJson(sidecar);
      const [record] = saved.submissions;
      assert.equal(saved.submissions.length, 1);
      assert.equal(saved.latestSubmissionId, record.submissionId);
      assert.equal(record.baseVersionId, "v5");
      assert.equal(record.baseMarkdownHash, hashMarkdown(markdown));
      assert.equal(record.note, undefined);
      assert.equal(record.submission.ungrouped.comments[0].note, note);
      assert.equal(record.submission.ungrouped.comments[0].anchor.exact, aside);
      outboxPath = getOutboxSubmissionPath(filePath, record.submissionId);
      assert.deepEqual(await readJson(outboxPath), { schemaVersion: 1, ...record });
      frozenOutbox = await fileSnapshot(outboxPath);
      frozenRecord = record;

      // 下一轮建立新的活动版本，已提交的用户意见应保持原样。
      const next = await start({ ...online, requestId: "v11-followup" });
      assert.equal(next.versionId, "v6");
      assert.deepEqual(next.review.submissions, [record]);
      const persisted = await fileSnapshot(sidecar);
      for (const query of [{}, { submissionId: record.submissionId }, { roundId: record.roundId }]) {
        const { message, filePath: path, source, status, ...submission } = await call(client, "get_submission", { filePath, ...query });
        assert.equal(path, filePath);
        assert.equal(source, "bridge");
        assert.equal(status, "submitted");
        assert.deepEqual(submission, record);
      }
      const state = await call(client, "get_review_state", { filePath });
      assert.equal(state.source, "bridge");
      assert.deepEqual(state.review, next.review);
      assert.deepEqual(await fileSnapshot(sidecar), persisted);
      assert.deepEqual(await fileSnapshot(outboxPath), frozenOutbox);
      assert.deepEqual(await readdir(getAidocOutboxDir(filePath)), [record.submissionId + ".json"]);
      assert.deepEqual(await fileSnapshot(filePath), original);
    });
  });

  const persisted = await fileSnapshot(sidecar);
  await withClient(setup, async (client) => {
    const state = await call(client, "get_review_state", { filePath });
    assert.equal(state.source, "sidecar");
    assert.equal(state.review.currentVersionId, "v6");
    const submission = await call(client, "get_submission", { filePath, submissionId: frozenRecord.submissionId });
    assert.equal(submission.source, "outbox");
    assert.deepEqual(submission.submission, frozenRecord.submission);
  });
  assert.deepEqual(await fileSnapshot(sidecar), persisted);
  assert.deepEqual(await fileSnapshot(outboxPath), frozenOutbox);
});

async function stopDetachedDesktop(discovery) {
  const info = await readJson(discovery).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return;
  assert.ok(Number.isInteger(info.pid) && info.pid > 0);
  process.kill(info.pid, "SIGTERM");
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      process.kill(info.pid, 0);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
      await assert.rejects(stat(discovery), { code: "ENOENT" });
      return;
    }
    await delay(50);
  }
  assert.fail("按需启动的 Electron 未在 5 秒内正常退出");
}

test("受信任 MCP 自动绑定并回传原 T3 会话，拒绝工作区伪造绑定", { timeout: 40_000 }, async (t) => {
  const setup = await fixture(t);
  const { filePath, discovery, env, mockT3 } = setup;
  const bindingsPath = env.AIDOC_BINDINGS_PATH;
  const threadId = "mcp:launch:" + "7".repeat(64);
  const threadTitle = "当前 T3 审阅会话";

  await withDesktop(setup, async (page) => {
    await withClient(setup, async (client) => {
      const start = (options = {}) => call(client, "start_review", { filePath, ...options });
      const unbound = await start({ t3ThreadId: "  ", t3ThreadTitle: "仅有标题" });
      assert.equal(unbound.t3Bound, false);
      const bindButton = page.getByRole("button", { name: "离线", exact: true });
      const boundButton = page.getByRole("button", { name: "已连 AI", exact: true });
      await bindButton.waitFor();

      const { port } = await readJson(discovery);
      const forgedTarget = { t3ThreadId: "mcp:launch:forged", t3ThreadTitle: "伪造会话" };
      const unauthorized = await fetch(`http://127.0.0.1:${port}${BRIDGE_ROUTES.openSession}`, {
        method: "POST",
        headers: { Authorization: "Bearer invalid", "Content-Type": "application/json" },
        body: JSON.stringify({ filePath, ...forgedTarget }),
      });
      assert.equal(unauthorized.status, 401);

      async function writeInboxPair(review, requestId, proposedText) {
        const request = {
          schemaVersion: 1, requestId, documentPath: filePath, baseVersionId: review.currentVersionId,
          baseMarkdownHash: hashMarkdown(markdown), createdAt,
          groups: [reasonGroup("A", "orange", "缩短开场", "先说结论。")],
          items: [edit(requestId, "A", lead, proposedText)],
        };
        const inbox = getInboxRequestPath(filePath, requestId);
        const forged = getInboxRequestPath(filePath, requestId + "-forged");
        await mkdir(dirname(inbox), { recursive: true });
        await writeFile(forged, JSON.stringify({ ...request, requestId: requestId + "-forged", ...forgedTarget }));
        await writeFile(inbox + ".tmp", JSON.stringify(request));
        await rename(inbox + ".tmp", inbox);
        await page.locator(".article .revision.added").filter({ hasText: proposedText }).waitFor();
        assert.ok((await stat(forged)).isFile());
        const { review: updated } = await call(client, "get_review_state", { filePath });
        assert.ok(updated.processedRequestIds.includes(requestId));
        assert.ok(!updated.processedRequestIds.includes(requestId + "-forged"));
        return updated;
      }

      await writeInboxPair(unbound.review, "v12-before-binding", "先概括结论。");
      await assert.rejects(stat(bindingsPath), { code: "ENOENT" });
      await bindButton.waitFor();

      const opened = await start({ t3ThreadId: `  ${threadId}  `, t3ThreadTitle: threadTitle });
      assert.equal(opened.status, "opened");
      assert.equal(opened.t3Bound, true);
      await boundButton.waitFor();
      const [binding] = await readJson(bindingsPath);
      assert.equal(binding.documentPath, filePath);
      assert.equal(binding.host, "t3");
      assert.equal(binding.enabled, true);
      assert.equal(binding.threadId, threadId);
      assert.equal(binding.threadTitle, threadTitle);
      assert.equal((await stat(bindingsPath)).mode & 0o777, 0o600);
      const savedBinding = await fileSnapshot(bindingsPath);
      await page.getByRole("button", { name: "全部拒绝", exact: true }).click();
      await page.getByRole("heading", { name: "人工修订与理由" }).waitFor();
      const { review: ready } = await call(client, "get_review_state", { filePath });
      await writeInboxPair(ready, "v12-after-binding", "直接说结论。");
      assert.deepEqual(await fileSnapshot(bindingsPath), savedBinding);

      await boundButton.click();
      const threadField = page.getByLabel("T3 threadId");
      assert.equal(await threadField.inputValue(), threadId);
      assert.equal(await page.getByRole("dialog").getByRole("textbox").count(), 1);
      await page.getByRole("checkbox", { name: "提交时自动通知该 T3 会话" }).uncheck();
      await page.getByRole("button", { name: "保存", exact: true }).click();
      await bindButton.waitFor();
      assert.equal((await start()).t3Bound, false);

      assert.equal((await start({ t3ThreadId: threadId })).t3Bound, true);
      await boundButton.waitFor();
      assert.equal((await readJson(bindingsPath))[0].threadTitle, threadTitle);
      const note = "请在原会话继续确认结论。";
      await page.getByRole("button", { name: "全部拒绝", exact: true }).click();
      await page.getByRole("heading", { name: "人工修订与理由" }).waitFor();
      await selectText(page, aside);
      await page.getByRole("button", { name: "仅批注" }).click();
      await page.getByRole("textbox", { name: "填写纯批注理由" }).fill(note);
      await page.getByRole("button", { name: "提交给 AI (1)", exact: true }).click();
      await page.getByText("已提交，AI 正在排队处理", { exact: true }).waitFor();
      const { submissionId, submission } = await call(client, "get_submission", { filePath });
      assert.equal(submission.ungrouped.comments[0].note, note);
      const outbox = getOutboxSubmissionPath(filePath, submissionId);
      const { args, message } = await readJson(mockT3.log);
      assert.deepEqual(args, ["thread", "send", "--json", threadId, "-"]);
      for (const part of [outbox, submissionId]) assert.ok(message.includes(part));

      await boundButton.click();
      await page.getByRole("button", { name: "解除绑定", exact: true }).click();
      await bindButton.waitFor();
      assert.deepEqual(await readJson(bindingsPath), []);
    });
  });
});

test("从其他目录启动独立 CLI 后按需拉起真实桌面端", { timeout: 30_000 }, async (t) => {
  const setup = await fixture(t);
  const { filePath, discovery } = setup;
  setup.env.ELECTRON_RUN_AS_NODE = "1";
  await assert.rejects(stat(discovery), { code: "ENOENT" });
  try {
    await withClient(setup, async (client) => {
      const opened = await call(client, "start_review", { filePath }, { timeout: 20_000 });
      assert.equal(opened.status, "opened");
      assert.equal(opened.source, "bridge");
      assert.equal(opened.review.documentPath, filePath);
      assert.equal(opened.review.versions[0].markdown, markdown);
      process.kill((await readJson(discovery)).pid, 0);
    });
  } finally {
    await stopDetachedDesktop(discovery);
  }
});

test("aidoc open --request 冷启动 Electron，命令退出后自动打开文档并保留当前 T3 绑定", { timeout: 30_000 }, async (t) => {
  const setup = await fixture(t);
  const { directory, filePath, discovery, env } = setup;
  const aidoc = join(directory, "aidoc");
  const threadId = "mcp:launch:" + "4".repeat(64);
  const requestId = randomUUID();
  const inboxRequestId = randomUUID();
  const pending = getInboxRequestPath(filePath, inboxRequestId);
  await symlink(aidocPath, aidoc);
  await mkdir(dirname(pending), { recursive: true });
  await writeFile(pending, JSON.stringify({
    schemaVersion: 1, requestId: inboxRequestId, documentPath: filePath, baseVersionId: "v1",
    baseMarkdownHash: hashMarkdown(markdown), createdAt,
    groups: [reasonGroup("A", "orange", "开场", "压缩一句。")], items: [edit("cold-open", "A", lead, "先说结论。")],
  }));
  await writeOpenRequest(directory, { schemaVersion: 1, requestId, documentPath: filePath, inboxRequestId, createdAt });
  await assert.rejects(stat(discovery), { code: "ENOENT" });
  try {
    const launchEnv = { ...process.env, ...env, T3CODE_THREAD_ID: threadId };
    delete launchEnv.AIDOC_DESKTOP_LAUNCH_CMD;
    const result = await exec(aidoc, ["open", "--request", requestId], { cwd: directory, env: launchEnv, timeout: 20_000 });
    assert.equal(result.stdout, "已打开 验收 文档 #1.md（已绑定当前 T3 会话）\n");
    assert.equal(result.stderr, "");
    const { pid } = await readJson(discovery);
    process.kill(pid, 0);
    const [binding] = await readJson(env.AIDOC_BINDINGS_PATH);
    assert.equal(binding.threadId, threadId);
    assert.equal(binding.documentPath, filePath);
    const archived = join(dirname(pending), "processed", inboxRequestId + ".json");
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await stat(archived).then(() => true, () => false)) break;
      await delay(25);
    }
    assert.equal((await readJson(archived)).requestId, inboxRequestId);
    const review = await readJson(getReviewSidecarPath(filePath));
    assert.deepEqual(review.processedRequestIds, [inboxRequestId]);
    assert.equal(review.activeItems[0].id, "cold-open");
  } finally {
    await stopDetachedDesktop(discovery);
  }
});

async function closeLastWindow(electron, page) {
  const child = electron.process();
  const exit = once(child, "exit", { signal: AbortSignal.timeout(7000) });
  const browser = await electron.browserWindow(page);
  await browser.evaluate((window) => { setTimeout(() => window.close(), 0); });
  assert.deepEqual(await exit, [0, null]);
}

test("编辑与卡片共享滚动，删除批注和撤销改字后保持锚点与草稿一致", { timeout: 50_000 }, async (t) => {
  const setup = await fixture(t);
  const { filePath } = setup;
  const sidecar = getReviewSidecarPath(filePath);
  const later = "保留这一条批注。";
  const original = `# 核对锚点\n\n${lead}${aside}\n\n${closing}\n\n${later}\n`;
  await writeFile(filePath, original);
  await withDesktop(setup, async (page) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    await withClient(setup, async (client) => {
      function suggestion(id, text, proposed) {
        const start = original.indexOf(text);
        return { ...edit("anchor-" + id, id, text, proposed), anchor: createQuoteAnchor(original, start, start + text.length) };
      }
      await call(client, "start_review", {
        filePath,
        groups: [reasonGroup("B", "cyan", "调整提问", "给读者一个问题。"), reasonGroup("A", "orange", "缩短开头", "先说结论。")],
        items: [suggestion("B", aside, "读者会怎么判断？"), suggestion("A", lead, "先说结论。")],
      });
      const aiAnchors = [
        ["A", '.article .removed[data-revision="anchor-A"]'],
        ["B", '.article .removed[data-revision="anchor-B"]'],
      ];
      await assertRail(page, aiAnchors);
      const b = page.locator('.reason-card[data-target="B"]');
      const beforeExpansion = (await b.boundingBox()).y;
      await page.locator('.reason-card[data-target="A"]').getByRole("button", { name: "拒绝", exact: true }).click();
      await page.getByRole("textbox", { name: "拒绝理由" }).waitFor();
      await assertRail(page, aiAnchors);
      assert.ok((await b.boundingBox()).y > beforeExpansion);
      await page.setViewportSize({ width: 850, height: 565 });
      await assertRail(page, aiAnchors);
      await page.getByRole("button", { name: "全部拒绝", exact: true }).click();
      await page.getByRole("heading", { name: "人工修订与理由" }).waitFor();

      for (const [before, after] of [[closing.slice(0, -1), "演示用法"], [lead.slice(0, -1), "开门见山"]]) {
        await selectText(page, before);
        await page.keyboard.insertText(after);
        await page.locator(".article .revision.added").filter({ hasText: after }).waitFor();
      }
      for (const quote of [aside, later]) {
        await selectText(page, quote);
        await page.getByRole("button", { name: "仅批注" }).click();
        const comment = page.locator(".article .revision.commented").filter({ hasText: quote });
        await comment.waitFor();
        await page.waitForFunction((id) => document.activeElement?.dataset.note === id, await comment.getAttribute("data-revision"));
      }
      const edits = page.locator(".human-card");
      const first = edits.filter({ hasText: "开门见山" });
      const preserved = edits.filter({ hasText: later });
      const preservedId = await preserved.getAttribute("data-target");
      const mark = page.locator(`.article .commented[data-revision="${preservedId}"]`);
      const article = page.locator(".article");
      const workspace = page.locator(".workspace");
      const stageTop = await workspace.evaluate((stage) => stage.getBoundingClientRect().top);
      await first.getByRole("textbox").fill(Array.from({ length: 17 }, () => "多行理由验证扩展。").join("\n"));
      await workspace.evaluate((stage) => { stage.scrollTop = 0; });
      const originalTop = (await mark.boundingBox()).y;
      assert.ok(originalTop > stageTop && originalTop < 565, "点击前批注原文应在视口内");
      assert.ok((await preserved.boundingBox()).y > 565, "多行理由应把后续卡片推到视口外");
      await mark.click();
      await page.waitForFunction((id) => {
        const item = [...document.querySelectorAll(".reason-card.focused")].find((node) => node.dataset.target === id);
        const stage = document.querySelector(".workspace");
        if (!item || stage.scrollTop < 100) return false;
        const { top, bottom } = item.getBoundingClientRect();
        return top >= stage.getBoundingClientRect().top && bottom <= stage.getBoundingClientRect().bottom;
      }, preservedId);
      assert.ok((await mark.boundingBox()).y < originalTop - 100, "正文应跟随卡片共用的滚动容器");
      assert.equal(await page.getByRole("checkbox").count(), 0);
      assert.equal(await page.getByRole("button", { name: /合并为同一理由/u }).count(), 0);
      await page.getByRole("button", { name: "提交给 AI (4)", exact: true }).waitFor();

      const deleted = edits.filter({ hasText: aside });
      const deletedId = await deleted.getAttribute("data-target");
      await deleted.getByRole("button", { name: "删除", exact: true }).click();
      await page.getByRole("button", { name: "提交给 AI (3)", exact: true }).waitFor();
      assert.equal(await page.locator(`.article [data-revision="${deletedId}"]`).count(), 0);
      assert.match(await article.innerText(), new RegExp(aside, "u"));

      const undoneId = await first.getAttribute("data-target");
      await first.getByRole("button", { name: "撤销", exact: true }).click();
      await page.getByRole("button", { name: "提交给 AI (2)", exact: true }).waitFor();
      await page.getByText("草稿已保存", { exact: true }).waitFor();
      assert.equal(await first.count(), 0);
      assert.equal(await page.locator(`.article [data-revision="${undoneId}"]`).count(), 0);
      assert.match(await article.innerText(), new RegExp(lead, "u"));
      assert.doesNotMatch(await article.innerText(), /开门见山/u);
      assert.equal(await mark.textContent(), later);
      const persisted = await readJson(sidecar);
      assert.deepEqual(persisted.activeItems.map(({ originalText, proposedText }) => [originalText, proposedText]), [
        [closing.slice(0, -1), "演示用法"], [later, ""],
      ]);
      assert.equal(await readFile(filePath, "utf8"), original);
      const remaining = persisted.activeItems[0].id;
      await assertRail(page, [
        [remaining, `.article [data-revision="${remaining}"] .revision.removed`],
        [preservedId, `.article .commented[data-revision="${preservedId}"]`],
      ]);
    });
  });
  await withDesktop(setup, async (page) => {
    await withClient(setup, async (client) => {
      await call(client, "start_review", { filePath });
      await page.getByRole("button", { name: "提交给 AI (2)", exact: true }).waitFor();
      assert.equal(await page.locator(".article .revision.commented").textContent(), later);
      assert.match(await page.locator(".article").innerText(), new RegExp(lead, "u"));
      assert.doesNotMatch(await page.locator(".article").innerText(), /开门见山/u);
    });
  });
});

test("模型 C 在关窗退出后恢复审阅，纯拒绝反馈可回传，人工草稿也可重开", { timeout: 50_000 }, async (t) => {
  const setup = await fixture(t);
  const { filePath, discovery, mockT3 } = setup;
  const sidecar = getReviewSidecarPath(filePath);
  const threadId = "mcp:launch:" + "3".repeat(64);
  const proposedClosing = "把最后一句写成命令。";
  const group = reasonGroup("A", "orange", "调整文稿", "更直接一些。");
  const originalReason = "结尾需要留出判断空间。";
  const updatedReason = "保留开放式结尾，读者可自行判断。";
  const draftNote = "下次补一个读者熟悉的例子。";
  const newLead = "开门见山。";

  await withDesktop(setup, async (page, electron) => {
    await withClient(setup, async (client) => {
      await call(client, "start_review", {
        filePath, t3ThreadId: threadId, groups: [group], items: [
          edit("review-1", "A", lead, newLead), edit("review-2", "A", closing, proposedClosing),
          edit("review-3", "A", aside, "换一个问法。"),
        ],
      });
      await page.getByText("待审 AI 建议 · 3 处", { exact: true }).waitFor();
      assert.equal(await page.locator(".article").getAttribute("contenteditable"), "false");
      await page.getByRole("button", { name: /调整文稿/u }).click();
      const first = page.locator(".ai-row").filter({ hasText: newLead });
      await first.getByRole("button", { name: "采纳", exact: true }).click();
      await page.getByText("待审 AI 建议 · 2 处", { exact: true }).waitFor();
      await page.getByRole("button", { name: /调整文稿/u }).click();
      const second = page.locator(".ai-row").filter({ hasText: proposedClosing });
      await second.getByRole("button", { name: "拒绝", exact: true }).click();
      await second.getByRole("textbox", { name: "拒绝理由" }).fill(originalReason);
      await second.getByRole("textbox", { name: "拒绝理由" }).press("Enter");
      await page.getByText("待审 AI 建议 · 1 处", { exact: true }).waitFor();
      await closeLastWindow(electron, page);
      await assert.rejects(stat(discovery), { code: "ENOENT" });
      const review = await readJson(sidecar);
      assert.equal(review.pendingRejections[0].reason, originalReason);
      assert.deepEqual(review.activeItems.map(({ id }) => id), ["review-3"]);
      assert.equal(await readFile(filePath, "utf8"), markdown.replace(lead, newLead));
    });
  });

  await withDesktop(setup, async (page, electron) => {
    await withClient(setup, async (client) => {
      await call(client, "start_review", { filePath });
      await page.getByText("待审 AI 建议 · 1 处", { exact: true }).waitFor();
      await page.getByRole("button", { name: "已连 AI", exact: true }).waitFor();
      await page.getByRole("button", { name: "拒绝", exact: true }).click();
      await page.getByRole("button", { name: "取消", exact: true }).click();
      await page.getByRole("button", { name: "拒绝", exact: true }).click();
      await page.getByRole("textbox", { name: "拒绝理由" }).press("Enter");
      await page.getByRole("heading", { name: "拒绝反馈" }).waitFor();
      const feedbackCard = page.locator(".rejected-card");
      const feedbackId = await feedbackCard.getAttribute("data-target");
      await assertRail(page, [[feedbackId, ".article .rejected-anchor"]], { exact: true });
      assert.equal(await page.locator(".article").getAttribute("contenteditable"), "true");
      await page.getByRole("button", { name: "编辑理由", exact: true }).click();
      await page.getByRole("textbox", { name: "编辑拒绝理由" }).fill(updatedReason);
      await page.getByRole("button", { name: "保存理由", exact: true }).click();
      await page.getByRole("button", { name: "提交给 AI (1)", exact: true }).click();
      await page.getByText("已提交，AI 正在排队处理", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "提交给 AI (0)", exact: true }).isDisabled(), true);
      const review = await readJson(sidecar);
      const [record] = review.submissions;
      const outbox = getOutboxSubmissionPath(filePath, record.submissionId);
      assert.deepEqual(await readJson(outbox), { schemaVersion: 1, ...record });
      assert.deepEqual(record.submission.ungrouped, { changes: [], comments: [] });
      assert.equal(record.submission.groups.length, 0);
      assert.equal(record.submission.rejectedSuggestions.length, 1);
      assert.equal(record.submission.rejectedSuggestions[0].reason, updatedReason);
      assert.deepEqual(review.pendingRejections, []);
      const delivery = await readJson(mockT3.log);
      assert.deepEqual(delivery.args, ["thread", "send", "--json", threadId, "-"]);
      assert.match(delivery.message, /本次有 0 条改动、0 条批注、1 条拒绝反馈/u);

      await selectText(page, aside);
      await page.getByRole("button", { name: "仅批注" }).click();
      await page.getByRole("textbox", { name: "填写纯批注理由" }).fill(draftNote);
      await closeLastWindow(electron, page);
    });
  });

  await withDesktop(setup, async (page) => {
    await withClient(setup, async (client) => {
      await call(client, "start_review", { filePath });
      await page.getByRole("heading", { name: "人工修订与理由" }).waitFor();
      assert.equal(await page.getByRole("textbox", { name: "填写纯批注理由" }).inputValue(), draftNote);
      await page.getByRole("button", { name: "提交给 AI (1)", exact: true }).waitFor();
      assert.match(await page.locator(".article").innerText(), new RegExp(newLead, "u"));
    });
  });
});
