import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { detectT3Cli, getBinding, notifyT3, saveBinding } from "../electron/t3-adapter.ts";
import { loadReviewForEdit, submitHuman } from "../electron/store.ts";
import { createMockT3 } from "./mock-t3.mjs";

test("T3 仅使用本机启用绑定，并对每次保存只发送一次", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "aidoc-t3-mock-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const { cli, log, mode } = await createMockT3(scratch);
  const bindings = join(scratch, "本机设置", "bindings.json");
  const original = { AIDOC_BINDINGS_PATH: process.env.AIDOC_BINDINGS_PATH, T3CODE_CLI_PATH: process.env.T3CODE_CLI_PATH };
  Object.assign(process.env, { AIDOC_BINDINGS_PATH: bindings, T3CODE_CLI_PATH: cli });
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const document = join(scratch, "工作区", "带 空格.md");
  await mkdir(dirname(document));
  await writeFile(document, "原稿\n");
  const review = await loadReviewForEdit(document);
  const { record, outboxPath } = await submitHuman(review, { groups: [], items: [] }, "请再检查一遍");
  const outbox = await readFile(outboxPath, "utf8");
  const binding = { threadId: "mcp:launch:mock-thread-id", threadTitle: "协作", enabled: true };
  await writeFile(join(dirname(document), ".aidoc", "bindings.json"), JSON.stringify([{
    ...binding, documentPath: document, host: "t3", boundAt: record.submittedAt, updatedAt: record.submittedAt,
  }]));
  assert.equal(await detectT3Cli(), cli);
  assert.deepEqual(await notifyT3(record, outboxPath), { status: "unbound" });
  await assert.rejects(stat(log), { code: "ENOENT" });
  await assert.rejects(saveBinding(document, { ...binding, threadId: "--wait" }), /有效的 T3 threadId/u);
  await saveBinding(document, { ...binding, enabled: false });
  assert.deepEqual(await notifyT3(record, outboxPath), { status: "disabled" });
  await assert.rejects(stat(log), { code: "ENOENT" });
  await saveBinding(document, { ...binding, threadId: `  ${binding.threadId}  `, threadTitle: "  协作  " });
  if (process.platform !== "win32") assert.equal((await stat(bindings)).mode & 0o777, 0o600);
  const enabled = await getBinding(document);
  assert.equal(enabled.host, "t3");
  assert.equal(enabled.threadId, binding.threadId);
  assert.equal(enabled.threadTitle, binding.threadTitle);
  assert.equal(enabled.enabled, true);
  const reopened = await saveBinding(document, { threadId: binding.threadId, enabled: true });
  assert.equal(reopened.threadTitle, binding.threadTitle);
  assert.equal(reopened.boundAt, enabled.boundAt);
  const reassigned = await saveBinding(document, { threadId: "mcp:launch:another", enabled: true });
  assert.equal(reassigned.threadTitle, undefined);
  await saveBinding(document, binding);

  for (const [mockMode, expected] of [
    ["sent", "sent"], ["queued", "queued"], ["answered", "answered"], ["failed", "failed"],
    ["malformed", "uncertain"], ["timeout", "uncertain"],
  ]) {
    await writeFile(mode, mockMode);
    const result = await notifyT3(record, outboxPath, mockMode === "timeout" ? 500 : 4000);
    assert.equal(result.status, expected, JSON.stringify(result));
    if (mockMode === "failed") assert.equal(result.reason, "原会话已关闭");
    if (mockMode === "malformed") assert.match(result.reason, /回执/u);
    if (mockMode === "timeout") assert.match(result.reason, /超时/u);
  }

  const messages = (await readFile(log, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(messages.length, 6);
  for (const { args, message } of messages) {
    assert.deepEqual(args, ["thread", "send", "--json", binding.threadId, "-"]);
    for (const text of [document, record.submissionId, outboxPath, "0 条改动、0 条批注、0 条拒绝反馈", "请再检查一遍"]) {
      assert.ok(message.includes(text), text);
    }
  }
  assert.equal(await readFile(outboxPath, "utf8"), outbox);
  await saveBinding(document, null);
  assert.equal(await getBinding(document), null);
  const link = join(dirname(bindings), "link.json");
  await symlink(join(dirname(document), ".aidoc", "bindings.json"), link);
  process.env.AIDOC_BINDINGS_PATH = link;
  assert.equal((await notifyT3(record, outboxPath)).status, "failed");
  assert.equal((await readFile(log, "utf8")).trimEnd().split("\n").length, 6);
});
