import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron } from "playwright-core";
import { WebSocket } from "ws";
import { BRIDGE_ROUTES, createQuoteAnchor, getReviewSidecarPath } from "@aidoc-collab/shared";
import { selectText } from "./select-text.mjs";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
const screenshotDir = process.argv[2] ? resolve(process.argv[2]) : undefined;

async function launch(mode) {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "aidoc-verify-")));
  const bridgePath = join(scratch, "bridge.json");
  let electron;
  try {
    const userData = join(scratch, "electron");
    await mkdir(userData);
    electron = await _electron.launch({
      cwd: packageDir,
      args: [packageDir, ...(mode ? ["--demo=" + mode] : [])],
      env: { ...process.env, AIDOC_BRIDGE_PATH: bridgePath, AIDOC_DESKTOP_USER_DATA: userData },
      timeout: 15000,
    });
    const page = await electron.firstWindow();
    page.setDefaultTimeout(7000);
    page.on("pageerror", (error) => console.error(error));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByText("AI协作文档", { exact: true }).waitFor();
    const discovery = JSON.parse(await readFile(bridgePath, "utf8"));
    assert.equal((await stat(bridgePath)).mode & 0o777, 0o600);
    return { electron, page, scratch, bridgePath, discovery };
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

async function verifyBridge() {
  const running = await launch();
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
    await running.electron.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, filePath);
    await page.getByRole("button", { name: "打开本地 Markdown", exact: true }).click();
    await page.getByRole("heading", { name: "验收文档" }).waitFor();
    assert.equal(await page.getByText("离线模式", { exact: true }).count(), 1);
    assert.deepEqual(await get(BRIDGE_ROUTES.health), { ok: true });
    assert.equal((await fetch(origin + BRIDGE_ROUTES.state)).status, 401);
    const open = await post(BRIDGE_ROUTES.openSession, { filePath, waitId: "wait-verify" });
    assert.equal(open.review.currentVersionId, "v1");
    await page.getByText("AI 会话已连接", { exact: true }).waitFor();
    assert.equal(await page.locator(".article ul, .article blockquote").count(), 2);
    await selectText(page, "第一句可以写得更直接。");
    await page.keyboard.insertText("开门见山。");
    await page.locator(".article .revision.added").filter({ hasText: "开门见山" }).waitFor();
    await selectText(page, "第二句保留为批注。");
    await page.getByRole("button", { name: "仅批注" }).click();
    await page.locator(".article .revision.commented").waitFor();
    await page.getByRole("checkbox", { name: "勾选改字" }).check();
    await page.getByRole("checkbox", { name: "勾选纯批注" }).check();
    await page.getByRole("button", { name: /^合并为同一理由/ }).click();
    await page.getByRole("textbox", { name: "共用理由" }).fill("把要说的事提前。");
    await page.getByRole("button", { name: "提交给 AI (2)", exact: true }).click();
    await page.getByText("已提交给原 AI 会话", { exact: true }).waitFor();
    const event = events.find(({ type }) => type === "human_submitted");
    assert.equal(event.waitId, "wait-verify");
    assert.equal(event.submission.groups[0].group.reason, "把要说的事提前。");
    assert.equal(event.submission.groups[0].changes.length, 1);
    assert.equal(event.submission.groups[0].comments.length, 1);
    assert.equal(await readFile(filePath, "utf8"), raw);
    const state = await get(BRIDGE_ROUTES.state + "?filePath=" + encodeURIComponent(filePath));
    assert.equal(state.review.activeItems.length, 2);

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
    await verifyViewLabels(page);
    await page.getByLabel("正文视图").selectOption("clean");
    assert.match(await page.locator(".article").innerText(), /先讲结论。随后举例。/u);
    assert.equal(await page.locator(".article .revision").count(), 0);
    await page.getByLabel("正文视图").selectOption("review");
    await page.getByLabel("版本历史").selectOption("v1");
    await page.getByText("v1 只读", { exact: true }).waitFor();
    await page.getByLabel("版本历史").selectOption("");
    await page.getByRole("button", { name: /提早说结论/ }).click();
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
    await page.getByText("已拒绝修订", { exact: true }).waitFor();
    assert.equal(await readFile(filePath, "utf8"), finalMarkdown);
    await page.getByLabel("版本历史").selectOption("v5");
    await page.getByRole("button", { name: /提早说结论/ }).click();
    await page.getByText("已拒绝", { exact: true }).waitFor();
    console.log("离线打开、桥接、混合修订、合并、回传、历史和逐条采纳／拒绝均通过。");
  } finally {
    socket.close();
    await close(running);
  }
}

async function verifyArticleFits(page) {
  const visible = await page.locator(".article > :last-child").evaluate((paragraph) => {
    const body = paragraph.getBoundingClientRect();
    const viewport = paragraph.closest(".editor-shell").getBoundingClientRect();
    return body.top >= viewport.top && body.bottom <= viewport.bottom;
  });
  assert.equal(visible, true, "整篇演示原文应显示到最后一段");
}

async function verifyViewLabels(page) {
  const select = page.getByLabel("正文视图");
  for (const value of ["review", "clean"]) {
    await select.selectOption(value);
    const { label, available, width } = await select.evaluate((control) => {
      const style = getComputedStyle(control);
      const canvas = document.createElement("canvas").getContext("2d");
      canvas.font = `${style.fontSize} ${style.fontFamily}`;
      const label = control.selectedOptions[0].text;
      const available = control.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return { label, available, width: canvas.measureText(label).width };
    });
    assert.ok(available >= width + 6, `${label}需要保留至少 6 像素的文字余量`);
  }
  await select.selectOption("review");
}

async function screenshots() {
  await mkdir(screenshotDir, { recursive: true });
  const ai = await launch("ai");
  try {
    await ai.page.getByRole("heading", { name: "AI 修订原因" }).waitFor();
    const a = ai.page.locator(".article .revision-badge").filter({ hasText: /^A$/u });
    const b = ai.page.locator(".article .revision-badge").filter({ hasText: /^B$/u });
    await b.click();
    await a.first().click();
    await ai.page.mouse.move(18, 110);
    assert.equal(await ai.page.locator(".article .revision-widget.hot[data-target=A]").count(), 2);
    assert.equal(await ai.page.locator(".article .revision.hot[data-target=B]").count(), 0);
    assert.ok(await ai.page.locator(".revision-outlines > span").count() >= 2);
    await verifyViewLabels(ai.page);
    await verifyArticleFits(ai.page);
    await ai.page.screenshot({ path: join(screenshotDir, "01-AI建议与方案A联动态.png") });
  } finally { await close(ai); }

  const human = await launch("human");
  try {
    await human.page.getByRole("textbox", { name: "共用理由" }).waitFor();
    assert.equal(await human.page.locator(".article .revision.commented").count(), 1);
    assert.equal(await human.page.locator(".article .revision.added").count(), 1);
    await verifyViewLabels(human.page);
    await verifyArticleFits(human.page);
    await human.page.screenshot({ path: join(screenshotDir, "02-人类混合修订与合并理由态.png") });
  } finally { await close(human); }
}

await verifyBridge();
if (screenshotDir) await screenshots();
