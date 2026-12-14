import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { JSONRPCMessageSchema, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { parseDocument } from "yaml";

const skillDir = fileURLToPath(new URL("../skill/aidoc-collab/", import.meta.url));
const cli = fileURLToPath(new URL("../packages/mcp-server/dist/cli.js", import.meta.url));
const tools = ["get_review_state", "get_submission", "start_review"];

async function verifySkill() {
  const markdown = (await readFile(join(skillDir, "SKILL.md"), "utf8")).replace(/\r\n/g, "\n");
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  assert.ok(frontmatter, "SKILL.md 缺少 YAML frontmatter");
  const yaml = parseDocument(frontmatter[1]);
  assert.equal(yaml.errors.length, 0, yaml.errors.map(({ message }) => message).join("\n"));
  const metadata = yaml.toJS();
  assert.equal(metadata?.name, "aidoc-collab");
  assert.ok(typeof metadata.description === "string" && metadata.description.trim(), "Skill 缺少 description");

  const body = markdown.slice(frontmatter[0].length);
  const prose = body.replace(/^([ \t]*)(?:```|~~~)[^\n]*\n[\s\S]*?^\1(?:```|~~~)[ \t]*$/gm, "");
  for (const pattern of [
    /^## .+投递同因建议/mu, /^## .+接收正式提交并继续/mu, /^## .*边界/mu,
    /\.aidoc\/inbox\//u, /\.aidoc\/outbox\//u, /aidoc open\b/u,
    /原始 .{0,12}\.md.{0,12}保持干净/u, /禁止携带或修改绑定参数/u, /T3CODE_THREAD_ID/u,
  ]) assert.match(prose, pattern, "SKILL.md 缺少关键协议或文件边界");

  const references = [
    ...prose.matchAll(/\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/gu),
    ...prose.matchAll(/^ {0,3}\[[^\]\n]+\]:[ \t]*(?:<([^>\n]+)>|(\S+))/gmu),
    ...prose.matchAll(/`((?:\.\/)?(?:references|assets|scripts)\/[^`\n]+)`/gu),
  ];
  const root = await realpath(skillDir);
  for (const [, wrapped, plain] of references) {
    const ref = wrapped ?? plain;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu.test(ref)) continue;
    const target = decodeURIComponent(ref.split(/[?#]/u, 1)[0]);
    const path = resolve(root, target);
    const real = await realpath(path).catch(() => assert.fail("Skill 引用不存在 " + ref));
    const fromRoot = relative(root, real);
    assert.ok(fromRoot !== ".." && !fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot), "Skill 引用超出分发目录 " + ref);
    assert.ok((await stat(real)).isFile(), "Skill 引用须指向文件 " + ref);
  }
  console.log("PASS SKILL.md frontmatter、协议章节、边界与本地引用");
}

async function* messages(stdout) {
  stdout.setEncoding("utf8");
  let pending = "";
  for await (const chunk of stdout) {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      try {
        yield JSONRPCMessageSchema.parse(JSON.parse(line));
      } catch (error) {
        throw new Error("MCP stdout 含无效 JSON-RPC 行 " + JSON.stringify(line.slice(0, 200)), { cause: error });
      }
    }
  }
  assert.equal(pending, "", "MCP stdout 末尾缺少换行或混入日志");
}

function deadline(promise, label) {
  return Promise.race([
    promise,
    delay(8_000, undefined, { ref: false }).then(() => assert.fail(label + " 超时")),
  ]);
}

async function verifyMcp() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "aidoc-mcp-")));
  const filename = "原稿 cold start.md";
  const markdown = "# 冷启动原稿\n\n这里仅供读取。\n";
  try {
    await writeFile(join(cwd, filename), markdown);
    const child = spawn(process.execPath, [cli], {
      cwd, windowsHide: true,
      env: {
        ...process.env,
        AIDOC_BRIDGE_PATH: join(cwd, "bridge.json"),
        AIDOC_DESKTOP_LAUNCH_CMD: process.platform === "win32" ? "exit /b 1" : "exit 1",
      },
    });
    const closed = new Promise((done) => {
      child.once("error", (error) => done({ error }));
      child.once("close", (code, signal) => done({ code, signal }));
    });
    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const stdout = messages(child.stdout);
    function send(message) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    }
    async function request(id, method, params) {
      send({ id, method, params });
      const next = await deadline(stdout.next(), method);
      assert.equal(next.done, false, method + " 没有响应\n" + stderr);
      assert.equal(next.value.id, id);
      assert.ok("result" in next.value, JSON.stringify(next.value));
      return next.value.result;
    }
    try {
      const init = await request(1, "initialize", {
        protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {},
        clientInfo: { name: "aidoc-cold-start", version: "1.0.0" },
      });
      assert.equal(init.protocolVersion, LATEST_PROTOCOL_VERSION);
      assert.equal(init.serverInfo.name, "aidoc-collab");
      assert.ok(init.capabilities.tools);
      send({ method: "notifications/initialized" });

      const listed = await request(2, "tools/list", {});
      assert.deepEqual(listed.tools.map(({ name }) => name).sort(), tools);
      assert.equal(listed.nextCursor, undefined, "工具清单应完整返回");
      assert.equal(listed.tools.find(({ name }) => name === "get_review_state").annotations.readOnlyHint, true);
      const answer = await request(3, "tools/call", {
        name: "get_review_state", arguments: { filePath: filename },
      });
      assert.ok(!answer.isError && answer.structuredContent, JSON.stringify(answer.content));
      const { filePath, source, review } = answer.structuredContent;
      assert.equal(filePath, join(cwd, filename));
      assert.equal(source, "sidecar");
      assert.equal(review.currentVersionId, "v1");
      assert.equal(review.versions[0].markdown, markdown);
      assert.equal(await readFile(filePath, "utf8"), markdown);
      assert.deepEqual(await readdir(cwd), [filename], "只读调用不能创建任何文件");

      child.stdin.end();
      const [last, exit] = await deadline(Promise.all([stdout.next(), closed]), "MCP 关闭 stdin 后退出");
      assert.ok(last.done, "MCP stdout 出现额外消息");
      assert.deepEqual(exit, { code: 0, signal: null }, stderr);
      assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
      console.log("PASS MCP stdio 握手、三个工具、只读调用、stdout 与 EOF 退出");
    } finally {
      child.stdin.destroy();
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

try {
  await verifySkill();
  await verifyMcp();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
