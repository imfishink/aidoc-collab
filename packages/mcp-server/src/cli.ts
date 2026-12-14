#!/usr/bin/env node
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { parseArgs } from "node:util";
import { BRIDGE_ROUTES, isOpenRequestId, readOpenRequest } from "@aidoc-collab/shared";
import type { BridgeOpenSessionRequest, BridgeOpenSessionResponse } from "@aidoc-collab/shared";
import { connectDesktop, requestBridge } from "./bridge-client.js";
import { resolveMarkdownPath } from "./local-review.js";

const usage = "用法：aidoc open --request <uuid> [--workspace <目录>] 或 aidoc open <Markdown 路径>";

async function findRequestedDocument(requestId: string, workspace?: string): Promise<string> {
  if (!isOpenRequestId(requestId)) throw new Error("打开请求 ID 必须是合法的 UUID。");
  let directory = await realpath(workspace ?? process.cwd()).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`无法读取工作区目录（${error.code ?? "路径错误"}）。`, { cause: error });
  });
  const home = await realpath(homedir()).catch(() => homedir());
  while (true) {
    const request = await readOpenRequest(directory, requestId);
    if (request) return request.documentPath;
    const parent = dirname(directory);
    if (workspace !== undefined || directory === home || parent === directory || dirname(parent) === parent
      || existsSync(join(directory, ".git"))) break;
    directory = parent;
  }
  throw new Error(`在工作区内找不到打开请求 ${requestId}。`);
}

async function openDocument(args: string[]): Promise<string> {
  if (args[0] !== "open") throw new Error(usage);
  const { values, positionals, tokens } = (() => {
    try {
      return parseArgs({
        args: args.slice(1),
        allowPositionals: true,
        tokens: true,
        options: { request: { type: "string" }, workspace: { type: "string" } },
      });
    } catch {
      throw new Error(`无法解析打开参数。${usage}`);
    }
  })();
  const optionCount = tokens.filter((token) => token.kind === "option").length;
  if (optionCount !== Object.keys(values).length || (values.request === undefined
    ? positionals.length !== 1 || values.workspace !== undefined
    : positionals.length !== 0 || values.workspace === "")) {
    throw new Error(usage);
  }

  const filePath = values.request === undefined
    ? await resolveMarkdownPath(positionals[0]!).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error(`找不到文档：${positionals[0]}`, { cause: error });
      throw error;
    })
    : await findRequestedDocument(values.request, values.workspace);
  if (extname(filePath).toLowerCase() !== ".md") throw new Error("请选择 .md 文件。");

  const t3ThreadId = process.env.T3CODE_THREAD_ID?.trim();
  const body: BridgeOpenSessionRequest = { filePath, ...(t3ThreadId ? { t3ThreadId } : {}) };
  const signal = new AbortController().signal;
  const bridge = await connectDesktop(signal);
  if (!bridge) throw new Error("无法启动或连接 AI 协作文档桌面端。请确认桌面端已构建，或手动打开后重试。");
  const { t3Bound } = await requestBridge<BridgeOpenSessionResponse>(bridge, BRIDGE_ROUTES.openSession, signal, body);
  const bindingStatus = t3ThreadId && t3Bound === true ? "已绑定当前 T3 会话" : "未绑定当前 T3 会话";
  return `已打开 ${basename(filePath)}（${bindingStatus}）`;
}

function exitWithLine(stream: NodeJS.WriteStream, line: string, code: number) {
  stream.write(line.replace(/[\r\n]+/g, " ") + "\n", () => process.exit(code));
}

const entry = basename(process.argv[1] ?? "").replace(/\.(?:cmd|exe)$/iu, "");
if (entry === "aidoc" || (entry !== "aidoc-collab-mcp" && process.argv.length > 2)) {
  try {
    exitWithLine(process.stdout, await openDocument(process.argv.slice(2)), 0);
  } catch (error) {
    exitWithLine(process.stderr, `打开失败：${error instanceof Error ? error.message : String(error)}`, 1);
  }
} else {
  try {
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    const { createServer } = await import("./server.js");
    await createServer().connect(new StdioServerTransport());
  } catch (error) {
    console.error("AI 协作文档 MCP Server 启动失败", error);
    process.exitCode = 1;
  }
}
