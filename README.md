# AI 协作文档

在桌面端和 AI 会话里协作审阅同一份 Markdown。采纳后，原 `.md` 保存干净正文，同目录的 `<文件名>.review.json` 保存修订、批注、理由和版本历史。

## 快速启动

需要 Node.js 22.13 或更新版本，以及支持 Electron 的图形桌面。以下命令在 `app/` 中执行。

```sh
npm ci
npm run build
npm start
```

点击「打开本地 Markdown」即可离线审阅本地文档。安装并构建完成后，可用以下命令离线打开两种内置演示。

```sh
npm start -- --demo=ai     # AI 建议与同因联动
npm start -- --demo=human  # 人工改字、纯批注与合并理由
```

切换演示前请先退出正在运行的应用。macOS 可用 `⌘Q`。

## v1.2 双通道

### 文件通道

把 [aidoc-collab Skill](skill/aidoc-collab/SKILL.md) 提供给 T3 Code 或其他可读写工作区的 AI 宿主。AI 按 Skill 将建议投递到原稿同目录的 `.aidoc/inbox/<requestId>.json`。桌面端打开原稿后会自动加载建议，并将已消费的请求移到 `inbox/processed/`。投递和读取均通过文件完成，可避开 MCP 审批弹窗。

在桌面端提交审阅后，`.aidoc/outbox/<submissionId>.json` 保存当轮修订、批注、理由和留言的不可变快照，`.review.json` 同步保存正式提交记录。桌面端通过本机 `t3 thread send` 把提交 ID 和文件路径发回已启用绑定的会话。点击右上角「已绑定 T3」可查看会话、暂停自动通知或解除绑定。只用文件通道时，可在桌面端通过「绑定 T3」手动绑定，也可手动回会话，让 AI 读取 outbox。

### MCP 通道

- `start_review` 一次推送建议并打开桌面审阅，默认 `waitForUser: false`，打开后立即返回。重试同一批建议时沿用 `requestId`，避免重复建版。
- `get_review_state` 只读查看当前版本、历史、修订和理由。
- `get_submission` 只读查询正式提交，默认返回最新一份，也可按 `submissionId` 或 `roundId` 查找。

现有 `push_ai_suggestions` 和 `open_review_session` 仍可用于原先的 MCP 工作流。

让 AI 首次通过本机 MCP 调用 `start_review` 时传入 `filePath` 和当前 T3 会话的 `t3ThreadId`，可选填 `t3ThreadTitle`。桌面端会自动保存并启用绑定，右上角显示绿色「已绑定 T3」。`open_review_session` 也支持这两个参数。结果中的 `t3Bound` 为 `true` 表示打开时已启用绑定，为 `false` 表示未启用，为 `null` 表示未能确认。首次调用所需审批由宿主决定。绑定完成后继续走文件通道，后续投递、提交和回传全程无需 MCP 审批弹窗。

绑定保存在 `~/.aidoc-collab/bindings.json`。自动绑定参数只能通过具备 Bearer 鉴权的本机桥接传入。工作区的 `.aidoc/inbox/` 只接收修订建议，不得包含绑定字段。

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

客户端会以 `node /绝对路径/app/packages/mcp-server/dist/cli.js` 建立 stdio 连接。调用 `start_review` 或 `open_review_session` 时，如果本机桥接尚未运行，CLI 会尝试用项目安装的 Electron 启动已构建的桌面端。可以通过 `AIDOC_DESKTOP_LAUNCH_CMD` 指定自定义启动命令。桥接默认在 `127.0.0.1` 监听，通过 `~/.aidoc-collab/bridge.json` 发现。

1. 让 AI 以原稿绝对路径、当前 `t3ThreadId` 和可选的分组建议调用 `start_review`。在 T3 以外的宿主可省略 `t3ThreadId`。
2. 在桌面端审阅、改字、加批注并提交理由。已绑定的会话收到通知后，AI 可直接从 outbox 读取反馈。
3. AI 通过 inbox 投递下一轮建议后，在桌面端采纳所需内容并写回原稿。

## 验证

```sh
npm run build      # 依次构建 shared、mcp-server、desktop
npm run typecheck  # 检查三个工作区的 TypeScript
npm test           # 三个工作区的测试，含桌面端桥接检查
npm run test:e2e   # 真实 Electron 与 MCP 闭环、文件通道、自动绑定与回传、按需启动
```

桌面端测试需要图形桌面与本机回环连接，使用独立的临时文档、桥接文件和 Electron 配置目录。伴生文件的 JSON Schema 可从 `@aidoc-collab/shared/review-document.schema.json` 读取。
