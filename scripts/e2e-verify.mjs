import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createQuoteAnchor, getReviewSidecarPath } from "@aidoc-collab/shared";
import { _electron } from "playwright-core";
import { selectText } from "../packages/desktop/scripts/select-text.mjs";

const desktopDir = fileURLToPath(new URL("../packages/desktop/", import.meta.url));
const cliPath = fileURLToPath(new URL("../packages/mcp-server/dist/cli.js", import.meta.url));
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
  return { directory, filePath, discovery, env: { AIDOC_BRIDGE_PATH: discovery, AIDOC_DESKTOP_USER_DATA: profile } };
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
    await client.close();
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

test("真实桌面端与 MCP stdio 完成两轮审阅和定稿", { timeout: 50_000 }, async (t) => {
  const setup = await fixture(t);
  const { filePath, discovery, env } = setup;
  const sidecar = getReviewSidecarPath(filePath);
  const electron = await _electron.launch({
    cwd: desktopDir, args: [desktopDir], env: { ...process.env, ...env }, timeout: 15_000,
  });
  try {
    const page = await electron.firstWindow({ timeout: 8_000 });
    page.setDefaultTimeout(7_000);
    await page.getByText("AI协作文档", { exact: true }).waitFor();
    assert.equal((await readJson(discovery)).pid, electron.process().pid);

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
      const pushed = await call(client, "push_ai_suggestions", first);
      assert.equal(pushed.source, "bridge");
      assert.equal(pushed.versionId, "v2");
      const initial = await readJson(sidecar);
      assert.deepEqual(initial.versions.map(({ id }) => id), ["v1", "v2"]);
      assert.deepEqual(initial.versions[1].groups, first.groups);
      assert.deepEqual(initial.versions[1].items, first.items);
      assert.equal(await readFile(filePath, "utf8"), markdown);

      const progress = [];
      const heartbeat = Promise.withResolvers();
      let waiting = true;
      const opening = call(client, "open_review_session", {
        filePath, title: "MCP 全链路审阅", waitForUser: true, timeoutMs: 25_000, heartbeatMs: 100,
      }, { timeout: 30_000, onprogress: (entry) => {
        progress.push(entry);
        if (progress.length === 2) heartbeat.resolve();
      } }).finally(() => { waiting = false; });
      // 页面断言失败时也接住可能随后返回的 RPC 错误。
      void opening.catch(() => {});
      await page.getByRole("button", { name: "MCP 全链路审阅", exact: true }).waitFor();
      await page.getByText("AI 会话已连接", { exact: true }).waitFor();
      await page.getByRole("heading", { name: "AI 修订原因" }).waitFor();
      assert.equal(await page.locator(".article .revision-badge").filter({ hasText: /^A$/u }).count(), 2);
      assert.equal(await page.locator(".article .revision-badge").filter({ hasText: /^B$/u }).count(), 1);
      await Promise.race([heartbeat.promise, delay(3_000, null, { ref: false }).then(() => assert.fail("未收到两次 MCP 心跳"))]);
      assert.deepEqual(progress.slice(0, 2).map(({ progress }) => progress), [1, 2]);
      assert.match(progress[0].message, /等待人工审阅提交/u);
      assert.ok(waiting, "收到心跳时 MCP 调用仍应等待提交");

      await page.getByRole("button", { name: "人工修订", exact: true }).click();
      const originalLead = lead.slice(0, -1);
      const edited = "先把结论说清楚";
      await selectText(page, originalLead);
      await page.keyboard.insertText(edited);
      await page.locator(".article .revision.added").filter({ hasText: edited }).waitFor();
      await selectText(page, aside);
      await page.getByRole("button", { name: "仅批注" }).click();
      await page.locator(".article .revision.commented").waitFor();
      await page.getByRole("checkbox", { name: "勾选改字" }).check();
      await page.getByRole("checkbox", { name: "勾选纯批注" }).check();
      await page.getByRole("button", { name: /^合并为同一理由/u }).click();
      const reason = "先把结论说清楚，再邀请读者判断。";
      await page.getByRole("textbox", { name: "共用理由" }).fill(reason);
      assert.ok(waiting, "未点击提交前 MCP 调用应继续等待");
      await page.getByRole("button", { name: "提交给 AI (2)", exact: true }).click();
      const answer = await Promise.race([opening,
        delay(2_000, null, { ref: false }).then(() => assert.fail("点击提交后 2 秒内 MCP 尚未解除等待")),
      ]);
      assert.equal(answer.status, "submitted");
      assert.equal(answer.source, "bridge");
      assert.equal(answer.filePath, filePath);
      assert.deepEqual(answer.submission.ungrouped, { changes: [], comments: [] });
      assert.equal(answer.submission.versionId, "v2");
      assert.equal(answer.submission.markdown, markdown);
      assert.equal(answer.submission.groups.length, 1);
      const [{ group, changes, comments }] = answer.submission.groups;
      assert.equal(group.reason, reason);
      assert.equal(changes.length, 1);
      assert.equal(comments.length, 1);
      assert.equal(changes[0].kind, "edit");
      assert.equal(changes[0].groupId, group.id);
      assert.equal(changes[0].originalText, originalLead);
      assert.equal(changes[0].proposedText, edited);
      assert.equal(comments[0].kind, "comment");
      assert.equal(comments[0].groupId, group.id);
      assert.equal(comments[0].anchor.exact, aside);
      assert.equal(comments[0].proposedText, "");
      await page.getByText("已提交给原 AI 会话", { exact: true }).waitFor();
      assert.equal(await readFile(filePath, "utf8"), markdown);

      const feedback = { status: "accepted", message: "已采纳开场改字，并按批注保留判断空间。",
        refItemIds: [changes[0].id, comments[0].id] };
      const second = await call(client, "push_ai_suggestions", {
        filePath, summary: "按人工反馈定稿",
        groups: [{ ...reasonGroup("C", "emerald", "采纳人工修改", reason), humanFeedback: feedback }],
        items: [edit("c1", "C", originalLead, edited), edit("c2", "C", aside, "你会怎么判断？")],
      });
      assert.equal(second.source, "bridge");
      assert.equal(second.versionId, "v3");
      await page.getByText(feedback.message, { exact: true }).waitFor();
      await page.getByRole("button", { name: "全部采纳" }).click();
      await page.getByText("已采纳修订", { exact: true }).waitFor();
      const finalMarkdown = markdown.replace(originalLead, edited).replace(aside, "你会怎么判断？");
      assert.equal(await readFile(filePath, "utf8"), finalMarkdown);
      await page.getByLabel("正文视图").selectOption("clean");
      assert.equal(await page.locator(".article .revision, .article .revision-badge").count(), 0);

      const persisted = await readJson(sidecar);
      assert.equal(persisted.currentVersionId, "v4");
      assert.deepEqual(persisted.activeItems, []);
      assert.deepEqual(persisted.activeGroups, []);
      assert.deepEqual(persisted.versions.map(({ id, markdown }) => [id, markdown]), [
        ["v1", markdown], ["v2", markdown], ["v3", markdown], ["v4", finalMarkdown],
      ]);
      assert.deepEqual(persisted.versions[1].groups, [...first.groups, group]);
      assert.deepEqual(persisted.versions[1].items, [...first.items, ...changes, ...comments]);
      assert.deepEqual(persisted.versions[2].groups[0].humanFeedback, feedback);
      assert.deepEqual(persisted.versions[2].items.map(({ id, status }) => [id, status]), [
        ["c1", "accepted"], ["c2", "accepted"],
      ]);
      const state = await call(client, "get_review_state", { filePath });
      assert.equal(state.source, "bridge");
      assert.deepEqual(state.review, persisted);
    });
  } finally {
    await electron.close();
    await assert.rejects(stat(discovery), { code: "ENOENT" });
  }
});

async function stopDetachedDesktop(discovery) {
  const info = await readJson(discovery).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return;
  assert.ok(Number.isInteger(info.pid) && info.pid > 0);
  try {
    process.kill(info.pid, "SIGTERM");
    for (let attempt = 0; attempt < 100; attempt++) {
      process.kill(info.pid, 0);
      await delay(50);
    }
    process.kill(info.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

test("从其他目录启动独立 CLI 后按需拉起真实桌面端", { timeout: 30_000 }, async (t) => {
  const setup = await fixture(t);
  const { filePath, discovery } = setup;
  setup.env.ELECTRON_RUN_AS_NODE = "1";
  await assert.rejects(stat(discovery), { code: "ENOENT" });
  try {
    await withClient(setup, async (client) => {
      const opened = await call(client, "open_review_session", { filePath, waitForUser: false }, { timeout: 20_000 });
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
