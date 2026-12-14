import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright-core";
import { WebSocket } from "ws";
import {
  BRIDGE_ROUTES, createQuoteAnchor, electronSandboxArgs, getAidocInboxDir, getOutboxSubmissionPath, getReviewSidecarPath, hashMarkdown,
} from "@aidoc-collab/shared";
import { selectText } from "./select-text.mjs";
import { assertRail } from "./assert-rail.mjs";
import { createMockT3 } from "../test/mock-t3.mjs";

const packageDir = resolve(fileURLToPath(new URL("../", import.meta.url)));
const screenshotDir = process.argv[2] ? resolve(process.argv[2]) : undefined;
const headless = process.env.AIDOC_HEADLESS ?? "1";
const launchTimeout = process.env.CI ? 45_000 : 15_000;

async function launch(mode, theme) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "aidoc-verify-")));
  const bridgePath = join(scratch, "bridge.json");
  let electron;
  try {
    const userData = join(scratch, "electron");
    await mkdir(userData);
    const mock = await createMockT3(scratch);
    electron = await _electron.launch({
      cwd: packageDir,
      colorScheme: null,
      args: [...electronSandboxArgs(), packageDir, ...(mode ? ["--demo=" + mode] : []), ...(theme ? ["--theme=" + theme] : [])],
      env: {
        ...process.env, AIDOC_HEADLESS: headless, AIDOC_BRIDGE_PATH: bridgePath, AIDOC_DESKTOP_USER_DATA: userData,
        AIDOC_BINDINGS_PATH: join(scratch, "本机设置", "bindings.json"), T3CODE_CLI_PATH: mock.cli,
        AIDOC_PREFERENCES_PATH: join(scratch, "本机设置", "preferences.json"),
      },
      timeout: launchTimeout,
    });
    const page = await electron.firstWindow({ timeout: launchTimeout });
    page.setDefaultTimeout(process.env.CI ? 15_000 : 7_000);
    page.on("pageerror", (error) => console.error(error));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByText("AI协作文档", { exact: true }).waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), theme ?? "dark");
    if (headless === "1") {
      const state = await electron.evaluate(({ app, BrowserWindow }) => ({
        visible: BrowserWindow.getAllWindows()[0].isVisible(),
        focused: BrowserWindow.getAllWindows()[0].isFocused(),
        dockVisible: app.dock?.isVisible() ?? false,
      }));
      assert.deepEqual(state, { visible: false, focused: false, dockVisible: false });
    }
    const discovery = JSON.parse(await readFile(bridgePath, "utf8"));
    const bridgeFile = await stat(bridgePath);
    assert.ok(bridgeFile.isFile());
    if (process.platform !== "win32") assert.equal(bridgeFile.mode & 0o777, 0o600);
    return { electron, page, scratch, bridgePath, discovery, mock };
  } catch (error) {
    try { await electron?.close(); }
    finally { await rm(scratch, { recursive: true, force: true }); }
    throw error;
  }
}

async function close({ electron, bridgePath, scratch }) {
  try {
    await electron.close();
    await assert.rejects(stat(bridgePath), { code: "ENOENT" });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function verifyBridge(theme) {
  const running = await launch(undefined, theme);
  const { page, scratch, discovery } = running;
  const filePath = join(scratch, "验收文档.md");
  const raw = "# 验收文档\n\n第一句可以写得更直接。第二句保留为批注。\n\n- 保留列表\n\n> 保留引用\n";
  await writeFile(filePath, raw);
  const origin = "http://127.0.0.1:" + discovery.port;
  const headers = { Authorization: "Bearer " + discovery.token, "Content-Type": "application/json" };
  const get = async (route) => {
    const response = await fetch(origin + route, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const post = async (route, input) => {
    const response = await fetch(origin + route, { method: "POST", headers, body: JSON.stringify(input) });
    const json = await response.json();
    assert.equal(response.status, 200, JSON.stringify(json));
    return json;
  };
  const socket = new WebSocket("ws://127.0.0.1:" + discovery.port + BRIDGE_ROUTES.websocket, { headers });
  const events = [];
  socket.on("message", (data) => events.push(JSON.parse(data.toString())));
  try {
    await once(socket, "open");
    if (theme === "light") {
      await assertReadable(page.locator(".empty-workspace span"), page.locator("html"));
      await assertReadable(page.getByRole("button", { name: "打开本地 Markdown", exact: true }));
    }
    const route = BRIDGE_ROUTES.state + "?filePath=" + encodeURIComponent(filePath);
    assert.equal((await get(route)).review.currentVersionId, "v1");
    await assert.rejects(stat(getReviewSidecarPath(filePath)), { code: "ENOENT" });
    await running.electron.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, filePath);
    await page.getByRole("button", { name: "打开本地 Markdown", exact: true }).click();
    await page.getByRole("heading", { name: "验收文档" }).waitFor();
    await page.getByRole("button", { name: "离线", exact: true }).waitFor();
    assert.equal(await page.locator(".toolbar [aria-haspopup=dialog]").count(), 1);
    assert.equal(await page.locator(".toolbar .file-control").count(), 1);
    assert.equal(await page.getByRole("button", { name: "打开本地文件", exact: true }).count(), 0);
    assert.deepEqual(await get(BRIDGE_ROUTES.health), { ok: true });
    assert.equal((await fetch(origin + BRIDGE_ROUTES.state)).status, 401);
    const open = await post(BRIDGE_ROUTES.openSession, { filePath, waitId: "wait-verify" });
    assert.equal(open.review.currentVersionId, "v1");
    if (headless === "1") {
      const window = await running.electron.browserWindow(page);
      assert.equal(await window.evaluate((browser) => browser.isVisible() || browser.isFocused()), false);
      assert.equal(await window.evaluate(async (browser) => (await browser.capturePage()).isEmpty()), false);
    }
    const connected = page.getByRole("button", { name: "已连 AI", exact: true });
    await connected.click();
    await page.getByText("已检测到 t3 CLI", { exact: true }).waitFor();
    if (theme === "light") {
      await assertReadable(page.getByLabel("T3 threadId"));
      await assertReadable(page.locator(".t3-cli-status"), page.locator(".t3-popover"));
      await assertReadable(page.locator(".select-control option").first());
      await assertReadable(page.locator(".article blockquote"), page.locator(".editor-shell"));
      await assertReadable(page.locator(".article li"), page.locator(".editor-shell"), "::marker");
    }
    await page.getByLabel("T3 threadId").fill("mcp:launch:verify-test");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await connected.waitFor();
    assert.equal(await page.locator(".article ul, .article blockquote").count(), 2);
    await selectText(page, "第一句可以写得更直接。");
    await page.keyboard.insertText("开门见山。");
    await page.locator(".article .revision.added").filter({ hasText: "开门见山" }).waitFor();
    await selectText(page, "第二句保留为批注。");
    if (theme === "light") await assertReadable(page.getByRole("button", { name: "仅批注" }));
    await page.getByRole("button", { name: "仅批注" }).click();
    await page.locator(".article .revision.commented").waitFor();
    assert.equal(await page.getByRole("checkbox").count(), 0);
    await page.getByRole("textbox", { name: "填写改字理由" }).fill("把要说的事提前。");
    await page.getByRole("textbox", { name: "填写纯批注理由" }).fill("这里保持原样。");
    assert.equal(await page.getByRole("textbox", { name: "给 AI 留言" }).count(), 0);
    const submit = page.getByRole("button", { name: "提交给 AI (2)", exact: true });
    assert.equal(await submit.count(), 1);
    await submit.click();
    await page.getByText("已提交，AI 正在排队处理", { exact: true }).waitFor();
    if (theme === "light") {
      await assertReadable(page.getByText("等待 AI 回复中…", { exact: true }), page.locator(".toolbar"));
      await assertReadable(page.getByRole("button", { name: "继续编辑", exact: true }));
    }
    const event = events.find(({ type }) => type === "human_submitted");
    assert.equal(event.waitId, "wait-verify");
    assert.deepEqual(event.submission.groups, []);
    assert.deepEqual(event.submission.ungrouped.changes.map(({ note }) => note), ["把要说的事提前。"]);
    assert.deepEqual(event.submission.ungrouped.comments.map(({ note }) => note), ["这里保持原样。"]);
    assert.equal(event.note, undefined);
    assert.equal(await readFile(filePath, "utf8"), raw);
    const state = await get(route);
    assert.equal(state.review.activeItems.length, 2);
    const outboxPath = getOutboxSubmissionPath(filePath, state.review.latestSubmissionId);
    const outbox = JSON.parse(await readFile(outboxPath, "utf8"));
    assert.deepEqual(outbox.submission, event.submission);
    const t3 = JSON.parse(await readFile(running.mock.log, "utf8"));
    assert.deepEqual(t3.args, ["thread", "send", "--json", "mcp:launch:verify-test", "-"]);
    assert.ok(t3.message.includes(outboxPath));

    const stamp = new Date().toISOString();
    const group = { id: "A", label: "A", color: "orange", author: "ai", title: "提早说结论", reason: "先说重点", createdAt: stamp };
    function change(id, originalText, proposedText) {
      const start = raw.indexOf(originalText);
      return { id, groupId: "A", author: "ai", kind: "edit", originalText, proposedText, status: "pending",
        anchor: createQuoteAnchor(raw, start, start + originalText.length), createdAt: stamp };
    }
    await post(BRIDGE_ROUTES.pushAi, { filePath, groups: [group], items: [
      change("a1", "第一句可以写得更直接。", "先讲结论。"),
      change("a2", "第二句保留为批注。", "随后举例。"),
    ] });
    await page.getByRole("heading", { name: "AI 修订原因" }).waitFor();
    assert.equal(await page.locator(".article .revision-badge").count(), 2);
    await verifyToolbarLabels(page);
    await page.getByRole("button", { name: "纯净预览", pressed: false }).click();
    assert.match(await page.locator(".article").innerText(), /先讲结论。随后举例。/u);
    assert.equal(await page.locator(".article .revision").count(), 0);
    await page.getByRole("button", { name: "纯净预览", pressed: true }).click();
    assert.equal(await page.locator(".article .revision-badge").count(), 2);
    await page.getByLabel("版本历史").selectOption("v1");
    await page.getByText("v1 只读", { exact: true }).waitFor();
    await page.getByLabel("版本历史").selectOption("");
    await page.getByRole("button", { name: "采纳", exact: true }).first().click();
    await page.getByText("已采纳修订", { exact: true }).waitFor();
    assert.match(await readFile(filePath, "utf8"), /先讲结论。第二句保留为批注。/u);
    await page.getByRole("button", { name: "全部采纳" }).click();
    await page.getByRole("heading", { name: "人工修订与理由" }).waitFor();
    assert.equal(await readFile(filePath, "utf8"), raw.replace("第一句可以写得更直接。第二句保留为批注。", "先讲结论。随后举例。"));
    const persisted = JSON.parse(await readFile(getReviewSidecarPath(filePath), "utf8"));
    assert.deepEqual(persisted.versions.map(({ id }) => id), ["v1", "v2", "v3", "v4"]);
    assert.deepEqual(persisted.activeItems, []);
    await page.getByLabel("版本历史").selectOption("v3");
    await page.getByRole("heading", { name: "AI 修订原因" }).waitFor();
    assert.equal(await page.locator(".article .revision-badge").count(), 1);
    await page.getByLabel("版本历史").selectOption("");
    assert.ok(events.some(({ type, waitId }) => type === "session_opened" && waitId === "wait-verify"));
    assert.ok(events.some(({ type, review }) => type === "state_updated" && review.currentVersionId === "v2"));
    const external = await post(BRIDGE_ROUTES.submitHuman, { filePath, groups: [], items: [], note: "验收" });
    assert.equal(external.note, "验收");
    assert.equal((await readFile(running.mock.log, "utf8")).trim().split("\n").length, 1);
    const finalMarkdown = await readFile(filePath, "utf8");
    const originalText = "先讲结论。";
    const start = finalMarkdown.indexOf(originalText);
    await post(BRIDGE_ROUTES.pushAi, {
      filePath, groups: [group], items: [{
        ...change("a3", "第一句可以写得更直接。", "依然先讲结论。"),
        originalText, anchor: createQuoteAnchor(finalMarkdown, start, start + originalText.length),
      }],
    });
    await page.getByRole("button", { name: "拒绝", exact: true }).click();
    await page.getByRole("textbox", { name: "拒绝理由" }).press("Enter");
    await page.getByText("已拒绝修订", { exact: true }).waitFor();
    assert.equal(await readFile(filePath, "utf8"), finalMarkdown);
    await page.getByLabel("版本历史").selectOption("v5");
    await page.getByText("已拒绝", { exact: true }).waitFor();
    await page.getByLabel("版本历史").selectOption("");
    const latest = (await get(route)).review;
    const inbox = getAidocInboxDir(filePath);
    await mkdir(inbox, { recursive: true });
    const request = {
      schemaVersion: 1, requestId: "electron-inbox", documentPath: filePath, sessionId: latest.sessionId,
      roundId: latest.activeRoundId, baseVersionId: latest.currentVersionId, baseMarkdownHash: hashMarkdown(finalMarkdown),
      groups: [group], items: [{ ...change("inbox-ai", "第一句可以写得更直接。", "从结论说起。"),
        originalText, anchor: createQuoteAnchor(finalMarkdown, start, start + originalText.length) }], createdAt: stamp,
    };
    async function writeInbox(input) {
      const target = join(inbox, input.requestId + ".json");
      await writeFile(target + ".tmp", JSON.stringify(input));
      await rename(target + ".tmp", target);
    }
    await writeInbox(request);
    await page.getByRole("heading", { name: "AI 修订原因" }).waitFor();
    await page.setViewportSize({ width: 850, height: 570 });
    assert.ok(await page.locator(".toolbar").evaluate((toolbar) => toolbar.scrollWidth <= toolbar.clientWidth));
    await page.setViewportSize({ width: 1440, height: 900 });
    assert.ok((await stat(join(inbox, "processed", "electron-inbox.json"))).isFile());
    await writeInbox({ ...request, requestId: "electron-conflict" });
    await page.getByText(/新一轮建议正在排队/u).waitFor();
    await page.getByRole("button", { name: "全部拒绝" }).click();
    await page.getByText(/AI 建议与当前文档版本不一致/u).waitFor();
    if (theme === "light") await assertReadable(page.locator(".inbox-conflict"));
    assert.deepEqual((await get(route)).review.processedRequestIds, ["electron-inbox"]);
    assert.ok((await stat(join(inbox, "electron-conflict.json"))).isFile());
    await connected.click();
    await page.getByRole("button", { name: "解除绑定", exact: true }).click();
    await page.getByRole("button", { name: "离线", exact: true }).waitFor();
    console.log("离线打开、桥接、混合修订、独立理由、回传、历史和逐条采纳／拒绝均通过。");
    console.log("只读状态、outbox、T3 绑定与队列回执、inbox 实时更新与版本冲突提示均通过。");
  } finally {
    socket.close();
    await close(running);
  }
}

async function verifyArticleFits(page) {
  const visible = await page.locator(".article > :last-child").evaluate((paragraph) => {
    const body = paragraph.getBoundingClientRect();
    const viewport = paragraph.closest(".workspace").getBoundingClientRect();
    return body.top >= viewport.top && body.bottom <= viewport.bottom;
  });
  assert.equal(visible, true, "整篇演示原文应显示到最后一段");
}

async function verifyToolbarLabels(page) {
  const clipped = await page.locator(".toolbar").evaluate((toolbar) => {
    const bounds = toolbar.getBoundingClientRect();
    const range = document.createRange();
    return [...toolbar.querySelectorAll("button")].filter((button) => {
      range.selectNodeContents(button);
      const text = range.getBoundingClientRect();
      const control = button.getBoundingClientRect();
      return text.left < control.left || text.right > control.right || control.right > bounds.right;
    }).map((button) => button.textContent.trim());
  });
  assert.deepEqual(clipped, [], "顶栏按钮应完整显示");
  const versionFits = await page.getByLabel("版本历史").evaluate((select) => {
    const style = getComputedStyle(select);
    const canvas = document.createElement("canvas").getContext("2d");
    canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const width = canvas.measureText(select.selectedOptions[0].text).width;
    const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return width <= available;
  });
  assert.equal(versionFits, true, "顶栏当前版本名应完整显示");
}

async function assertReadable(locator, surface = locator, pseudo = null) {
  function luminance(rgb) {
    const channels = rgb.match(/\d+/g).slice(0, 3).map((channel) => {
      const fraction = Number(channel) / 255;
      return fraction <= 0.04045 ? fraction / 12.92 : ((fraction + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  }
  const ink = await locator.evaluate((node, pseudo) => getComputedStyle(node, pseudo).color, pseudo);
  const fill = await surface.evaluate((node) => getComputedStyle(node).backgroundColor);
  const colors = [luminance(ink), luminance(fill)].sort((left, right) => right - left);
  const ratio = (colors[0] + 0.05) / (colors[1] + 0.05);
  assert.ok(ratio >= 4.5, locator + " 对比度 " + ratio.toFixed(2) + "（" + ink + " / " + fill + "）");
}

async function screenshots(theme, aiName, humanName) {
  const ai = await launch("ai", theme);
  try {
    await ai.page.setViewportSize({ width: 1440, height: 960 });
    await ai.page.getByRole("heading", { name: "AI 修订原因" }).waitFor();
    const a1 = ai.page.locator('.ai-card[data-target="ai-1"]');
    const a2 = ai.page.locator('.ai-card[data-target="ai-3"]');
    const b = ai.page.locator('.ai-card[data-target="ai-2"]');
    await b.getByRole("button", { name: "拒绝", exact: true }).click();
    await b.getByRole("textbox", { name: "拒绝理由" }).waitFor();
    await ai.page.locator(".workspace").evaluate((stage) => { stage.scrollTop = 0; });
    await ai.page.locator('.article .revision.removed[data-revision="ai-1"]').hover();
    await a1.and(ai.page.locator(".focused")).waitFor();
    await a2.and(ai.page.locator(".linked")).waitFor();
    assert.equal(await a1.locator(".reason-count").textContent(), "1/2");
    assert.equal(await a2.locator(".reason-count").textContent(), "2/2");
    assert.equal(await b.locator(".reason-count, .group-actions").count(), 0);
    assert.equal(await ai.page.locator(".article .revision.removed.linked").count(), 1);
    await assertRail(ai.page, [
      ["ai-1", '.article .revision.removed[data-revision="ai-1"]'],
      ["ai-3", '.article .revision.removed[data-revision="ai-3"]'],
      ["ai-2", '.article .revision.removed[data-revision="ai-2"]'],
    ], { exact: true });
    await verifyToolbarLabels(ai.page);
    await verifyArticleFits(ai.page);
    if (theme === "light") {
      await assertReadable(ai.page.locator(".article .revision.removed").first());
      await assertReadable(ai.page.locator(".article .revision.added").first());
      await assertReadable(ai.page.locator('.article [data-revision="ai-1"] .revision-badge'));
      await assertReadable(a1.locator(".reason-letter"));
      await assertReadable(b.locator(".reason-letter"));
      const reason = b.getByRole("textbox", { name: "拒绝理由" });
      await assertReadable(reason, reason, "::placeholder");
      await assertReadable(b.getByRole("button", { name: "确认拒绝" }));
    }
    await ai.page.screenshot({ path: join(screenshotDir, aiName) });
  } finally { await close(ai); }

  const human = await launch("human", theme);
  try {
    await human.page.setViewportSize({ width: 1440, height: 960 });
    await human.page.getByRole("textbox", { name: "填写改字理由" }).waitFor();
    await human.page.getByRole("heading", { name: "拒绝反馈" }).waitFor();
    assert.equal(await human.page.getByRole("button", { name: "撤销", exact: true }).count(), 1);
    assert.equal(await human.page.getByRole("button", { name: "删除", exact: true }).count(), 1);
    assert.equal(await human.page.getByRole("checkbox").count(), 0);
    assert.equal(await human.page.getByRole("button", { name: "提交给 AI (3)" }).isEnabled(), true);
    assert.equal(await human.page.locator(".article .revision.commented").count(), 1);
    assert.equal(await human.page.locator(".article .revision.added").count(), 1);
    await assertRail(human.page, [
      ["human-1", '.article [data-revision="human-1"] .revision.removed'],
      ["human-2", '.article .revision.commented[data-revision="human-2"]'],
      ["demo-rejection", '.article .rejected-anchor[data-revision="demo-rejection"]'],
    ], { exact: true });
    await human.page.locator(theme === "light"
      ? '.article .revision.added[data-revision="human-1"]'
      : '.article [data-revision="human-1"] .revision.removed').hover();
    await human.page.locator('.human-card.focused[data-target="human-1"]').waitFor();
    if (theme === "light") {
      await human.page.locator(".revision-outlines > span").first().waitFor();
      await assertReadable(human.page.locator(".article .revision.commented"));
      await assertReadable(human.page.locator(".article .rejected-anchor"));
      const notes = human.page.getByRole("textbox", { name: "填写改字理由" });
      await assertReadable(notes);
    }
    await verifyToolbarLabels(human.page);
    await verifyArticleFits(human.page);
    await human.page.screenshot({ path: join(screenshotDir, humanName) });
  } finally { await close(human); }
}

await verifyBridge();
await verifyBridge("light");
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
  await screenshots("dark", "01-AI建议与方案A联动态.png", "02-人类混合修订与合并理由态.png");
  await screenshots("light", "03-亮色模式AI建议态.png", "04-亮色模式人工修订态.png");
}
