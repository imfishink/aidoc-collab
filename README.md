# AI 协作文档

在桌面端和 AI 会话里协作审阅同一份 Markdown。采纳后，原 `.md` 保存干净正文，同目录的 `<文件名>.review.json` 保存修订、批注、理由和版本历史。

## 快速启动

需要 Node.js 22.13 或更新版本，以及支持 Electron 的图形桌面。以下命令在 `app/` 中执行。

```sh
npm ci
npm run build
npm start
```

点击「打开 Markdown」即可离线审阅本地文档。安装并构建完成后，可用以下命令离线打开两种内置演示。

```sh
npm start -- --demo=ai     # AI 建议与同因联动
npm start -- --demo=human  # 人工改字、纯批注与合并理由
```

切换演示前请先退出正在运行的应用。macOS 可用 `⌘Q`。

## 接入 MCP

将下例的 `/绝对路径/app` 替换成当前工程的绝对路径。如果客户端的 `PATH` 找不到 Node，把 `node` 换成 `command -v node` 输出的绝对路径。

### T3 Code

添加名为 `aidoc-collab` 的本地 stdio MCP，并使用以下 `command` 和 `args`。

```json
{
  "command": "node",
  "args": ["/绝对路径/app/packages/mcp-server/dist/cli.js"]
}
```

### Claude Code

将以下配置合并到使用该工具的项目根目录下的 `.mcp.json`。

```json
{
  "mcpServers": {
    "aidoc-collab": {
      "type": "stdio",
      "command": "node",
      "args": ["/绝对路径/app/packages/mcp-server/dist/cli.js"]
    }
  }
}
```

也可在该项目目录运行 `claude mcp add --transport stdio --scope project aidoc-collab -- node "/绝对路径/app/packages/mcp-server/dist/cli.js"`。[Claude Code MCP 配置文档](https://code.claude.com/docs/en/mcp)

客户端会以 `node /绝对路径/app/packages/mcp-server/dist/cli.js` 建立 stdio 连接。首次调用 `open_review_session` 时，如果本机桥接尚未运行，CLI 会用项目安装的 Electron 打开已构建的桌面端。可以通过 `AIDOC_DESKTOP_LAUNCH_CMD` 指定自定义启动命令。桥接默认在 `127.0.0.1` 监听，通过 `~/.aidoc-collab/bridge.json` 发现。

1. 让 AI 调用 `push_ai_suggestions`，把同因修订归入同一理由组。
2. 让 AI 以绝对 `.md` 路径调用 `open_review_session`，在桌面端改字、加批注并提交理由。
3. AI 收到反馈并推回下一轮建议后，在桌面端采纳需要的内容并写回原稿。AI 可用 `get_review_state` 核对版本历史。

## 验证

```sh
npm run build      # 依次构建 shared、mcp-server、desktop
npm run typecheck  # 检查三个工作区的 TypeScript
npm test           # 三个工作区的测试，含桌面端桥接检查
npm run test:e2e   # 真实 Electron 与 MCP stdio 两轮闭环及按需启动
```

桌面端测试需要图形桌面与本机回环连接，使用独立的临时文档、桥接文件和 Electron 配置目录。伴生文件的 JSON Schema 可从 `@aidoc-collab/shared/review-document.schema.json` 读取。
