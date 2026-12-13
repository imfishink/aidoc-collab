#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

try {
  await createServer().connect(new StdioServerTransport());
} catch (error) {
  console.error("AI 协作文档 MCP Server 启动失败", error);
  process.exitCode = 1;
}
