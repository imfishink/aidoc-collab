import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { writeOpenRequest } from "@aidoc-collab/shared";
import type { BridgeOpenSessionRequest } from "@aidoc-collab/shared";
import { startMockBridge } from "./mock-bridge.js";

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL("../bin/aidoc", import.meta.url));

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "aidoc-cli-")));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const root = join(directory, "项目");
  const filePath = join(root, "原稿 #1.md");
  const discoveryPath = join(directory, "bridge.json");
  const aidoc = join(directory, "aidoc");
  const cwd = join(root, "子目录", "草稿");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(root, ".git"));
  await writeFile(filePath, "# 原稿");
  await symlink(cliPath, aidoc);
  return {
    directory, root, cwd, filePath, discoveryPath,
    run(args: string[], env: NodeJS.ProcessEnv = {}, workdir = cwd) {
      return exec(process.platform === "win32" ? process.execPath : aidoc,
        process.platform === "win32" ? [aidoc, ...args] : args, {
        cwd: workdir,
        env: {
          ...process.env,
          AIDOC_BRIDGE_PATH: discoveryPath,
          AIDOC_DESKTOP_LAUNCH_CMD: process.platform === "win32" ? "exit /b 1" : "exit 1",
          T3CODE_THREAD_ID: "",
          ...env,
        },
        timeout: 6_000,
      });
    },
  };
}

test("从子目录查找最近的索引，显式工作区也能从项目外打开", async (t) => {
  const { directory, root, cwd, filePath, discoveryPath, run } = await fixture(t);
  const request = { schemaVersion: 1, requestId: randomUUID(), documentPath: filePath, createdAt: new Date().toISOString() } as const;
  await writeOpenRequest(root, { ...request, inboxRequestId: randomUUID() });
  const opened: BridgeOpenSessionRequest[] = [];
  const bridge = await startMockBridge(filePath, discoveryPath, { onOpen: (body) => { opened.push(body); } });
  t.after(() => bridge.close());
  const args = ["open", "--request", request.requestId];
  const automatic = await run(args, { T3CODE_THREAD_ID: "  mcp:launch:current  " });
  assert.equal(automatic.stdout, "已打开 原稿 #1.md（已绑定当前 T3 会话）\n");
  assert.equal(automatic.stderr, "");
  const explicit = await run([...args, "--workspace", root], { T3CODE_THREAD_ID: "  " }, directory);
  assert.equal(explicit.stdout, "已打开 原稿 #1.md（未绑定当前 T3 会话）\n");
  const direct = await run(["open", "../../原稿 #1.md"]);
  assert.equal(direct.stdout, explicit.stdout);
  assert.deepEqual(opened, [{ filePath, t3ThreadId: "mcp:launch:current" }, { filePath }, { filePath }]);

  // 发现较近但无效的索引时，不能跳过它去打开另一条同 ID 的索引。
  const nearby = join(cwd, ".aidoc", "open");
  await mkdir(nearby, { recursive: true });
  await writeFile(join(nearby, request.requestId + ".json"), JSON.stringify({
    ...request, t3ThreadId: "mcp:launch:forged",
  }));
  await assert.rejects(run(args), { code: 1, stderr: /不符合文件通道协议/ });
  assert.equal(opened.length, 3);
});

test("限制向上查找的边界，并为无效参数及文档返回非零状态", async (t) => {
  const { directory, root, filePath, run } = await fixture(t);
  const requestId = randomUUID();
  await writeOpenRequest(directory, { schemaVersion: 1, requestId, documentPath: filePath, createdAt: new Date().toISOString() });
  const args = ["open", "--request", requestId];
  await assert.rejects(run(args), { code: 1, stderr: /找不到打开请求/ });
  await assert.rejects(run([...args, "--workspace", root]), { code: 1, stderr: /找不到打开请求/ });
  const home = join(directory, "用户主目录");
  await mkdir(home);
  await assert.rejects(run(args, { HOME: home, USERPROFILE: home }, home), { code: 1, stderr: /找不到打开请求/ });
  for (const badArgs of [[], ["wat"], ["open"], ["open", "--request"], ["open", "--workspace", root, filePath],
    [...args, filePath], [...args, "--request", requestId], ["open", "--t3ThreadId", "forged", filePath]]) {
    await assert.rejects(run(badArgs), { code: 1, stderr: /用法：aidoc open/ });
  }
  await assert.rejects(run(["open", "--request", "../outside"]), { code: 1, stderr: /必须是合法的 UUID/ });
  await assert.rejects(run(["open", "不存在.md"]), { code: 1, stderr: /找不到文档/ });
  await assert.rejects(run(["open", "原稿.txt"]), { code: 1, stderr: /请选择 .md 文件/ });
  await assert.rejects(run(["open", filePath]), { code: 1, stderr: /无法启动或连接/ });
});

test("冷启动进程不继承会话 ID，CLI 退出后启动进程仍继续运行", { timeout: 10_000 }, async (t) => {
  const { directory, filePath, discoveryPath, run } = await fixture(t);
  const ready = join(directory, "mock-bridge.json");
  const launch = join(directory, "launch.mjs");
  const exited = join(directory, "cli-exited");
  const alive = join(directory, "desktop-alive");
  let opened: BridgeOpenSessionRequest | undefined;
  const bridge = await startMockBridge(filePath, discoveryPath, { onOpen: (body) => { opened = body; } });
  t.after(() => bridge.close());
  await rename(discoveryPath, ready);
  await writeFile(launch, `
    import { existsSync } from "node:fs";
    import { copyFile, rename, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    const directory = process.env.AIDOC_TEST_DIRECTORY;
    await copyFile(join(directory, "mock-bridge.json"), join(directory, "bridge.json"));
    for (let count = 0; count < 100; count++) {
      if (existsSync(join(directory, "cli-exited"))) {
        const report = join(directory, "desktop-alive.tmp");
        await writeFile(report, process.env.T3CODE_THREAD_ID === undefined ? "alive" : "inherited");
        await rename(report, join(directory, "desktop-alive"));
        break;
      }
      await delay(30);
    }
  `);
  const result = await run(["open", filePath], {
    T3CODE_THREAD_ID: "mcp:launch:cold",
    AIDOC_DESKTOP_LAUNCH_CMD: process.platform === "win32"
      ? 'call "%AIDOC_TEST_NODE%" "%AIDOC_TEST_LAUNCHER%"'
      : 'exec "$AIDOC_TEST_NODE" "$AIDOC_TEST_LAUNCHER"',
    AIDOC_TEST_NODE: process.execPath,
    AIDOC_TEST_LAUNCHER: launch,
    AIDOC_TEST_DIRECTORY: directory,
  });
  assert.equal(result.stdout, "已打开 原稿 #1.md（已绑定当前 T3 会话）\n");
  assert.deepEqual(opened, { filePath, t3ThreadId: "mcp:launch:cold" });
  await writeFile(exited, "");
  for (let count = 0; count < 50; count++) {
    try {
      assert.equal(await readFile(alive, "utf8"), "alive");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await delay(30);
    }
  }
  assert.fail("CLI 退出后未收到后台启动进程的存活确认");
});
