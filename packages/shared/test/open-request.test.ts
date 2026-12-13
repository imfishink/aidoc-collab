import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { readOpenRequest, writeOpenRequest } from "../src/index.js";
import type { OpenRequestFile } from "../src/index.js";

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidoc-open-")));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const root = join(directory, "项目");
  const documentPath = join(root, "原稿.md");
  await mkdir(root);
  await writeFile(documentPath, "# 原稿");
  const request: OpenRequestFile = {
    schemaVersion: 1,
    requestId: randomUUID(),
    documentPath,
    createdAt: "2026-12-13T00:00:00Z",
  };
  const openDirectory = join(root, ".aidoc", "open");
  return { directory, root, request, openDirectory, index: join(openDirectory, request.requestId + ".json") };
}

test("原子发布索引，读取返回真实绝对路径并兼容可选 inboxRequestId", async (t) => {
  const { root, request, openDirectory, index } = await fixture(t);
  assert.equal(await readOpenRequest(root, request.requestId), undefined);
  await writeOpenRequest(root, { ...request, documentPath: "原稿.md" });
  assert.deepEqual(await readOpenRequest(root, request.requestId), request);
  const linkedDocument = join(root, "别名.md");
  await symlink(request.documentPath, linkedDocument);
  const withInbox = { ...request, inboxRequestId: randomUUID() };
  await writeOpenRequest(root, { ...withInbox, documentPath: linkedDocument });
  assert.deepEqual(JSON.parse(await readFile(index, "utf8")), withInbox);
  assert.deepEqual(await readOpenRequest(root, request.requestId), withInbox);
  assert.deepEqual(await readdir(openDirectory), [request.requestId + ".json"]);
});

test("拒绝路径型 ID、非 UUID、伪造绑定和无效 JSON 结构", async (t) => {
  const { root, request, openDirectory, index } = await fixture(t);
  for (const requestId of ["../a", "ordinary-channel-id", request.requestId + "\n",
    "x" + request.requestId.slice(1), "e7b19511-ff75-09dd-8fff-c02dd5597dd0"]) {
    await assert.rejects(readOpenRequest(root, requestId), /UUID/);
    await assert.rejects(writeOpenRequest(root, { ...request, requestId }), /协议/);
  }
  const forged = { ...request, t3ThreadId: "mcp:launch:forged" };
  await assert.rejects(writeOpenRequest(root, forged), /协议/);
  await mkdir(openDirectory, { recursive: true });
  for (const raw of [
    JSON.stringify(forged),
    JSON.stringify({ ...request, schemaVersion: 2 }),
    JSON.stringify({ ...request, requestId: randomUUID() }),
    JSON.stringify({ ...request, inboxRequestId: "../a" }),
    JSON.stringify({ ...request, documentPath: "带\0空字符" }),
    JSON.stringify({ ...request, createdAt: null }),
    "[]",
  ]) {
    await writeFile(index, raw);
    await assert.rejects(readOpenRequest(root, request.requestId), /协议/);
  }
  await writeFile(index, "{");
  await assert.rejects(readOpenRequest(root, request.requestId), /不是有效的 JSON/);
});

test("拒绝越界绝对路径、相对路径和文档符号链接", async (t) => {
  const { root, request, openDirectory, index } = await fixture(t);
  const neighbor = root + "-其他";
  const external = join(neighbor, "外部.md");
  const link = join(root, "外链.md");
  await mkdir(neighbor);
  await writeFile(external, "# 外部");
  await symlink(neighbor, join(root, "链接目录"));
  await symlink(external, link);
  await mkdir(openDirectory, { recursive: true });
  for (const documentPath of [external, "../项目-其他/外部.md", link, "链接目录/外部.md"]) {
    const outside = { ...request, documentPath };
    await writeFile(index, JSON.stringify(outside));
    await assert.rejects(readOpenRequest(root, request.requestId), /位于工作区内/);
    await assert.rejects(writeOpenRequest(root, outside), /位于工作区内/);
  }
  await writeFile(index, JSON.stringify({ ...request, documentPath: "不存在.md" }));
  await assert.rejects(readOpenRequest(root, request.requestId), /无法定位打开请求中的文档/);
  await writeFile(index, JSON.stringify({ ...request, documentPath: openDirectory }));
  await assert.rejects(readOpenRequest(root, request.requestId), /普通文件/);
});

test("拒绝链接到外部的索引目录或索引文件", async (t) => {
  const { directory, root, request, openDirectory } = await fixture(t);
  const externalIndex = join(directory, request.requestId + ".json");
  await writeFile(externalIndex, JSON.stringify(request));
  await mkdir(join(root, ".aidoc"));
  await symlink(directory, openDirectory);
  await assert.rejects(readOpenRequest(root, request.requestId), /真实目录/);
  await assert.rejects(writeOpenRequest(root, request), /真实目录/);

  const otherRoot = join(directory, "第二个项目");
  const otherOpen = join(otherRoot, ".aidoc", "open");
  await mkdir(otherOpen, { recursive: true });
  await symlink(externalIndex, join(otherOpen, request.requestId + ".json"));
  await assert.rejects(readOpenRequest(otherRoot, request.requestId), /普通文件/);
  assert.equal(await readFile(externalIndex, "utf8"), JSON.stringify(request));
});
