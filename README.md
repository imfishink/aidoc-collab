# AI 协作文档

在桌面端和 AI 会话里协作审阅同一份 Markdown。采纳后，原 `.md` 保存干净正文，同目录的 `<文件名>.review.json` 保存修订、批注、理由和版本历史。

## 快速启动

需要 Node.js 22.13 或更新版本，以及支持 Electron 的图形桌面。以下命令在 `app/` 中执行。

```sh
npm ci
npm run build
```

将 `aidoc` 软链到已在 `PATH` 中的目录（例如 `~/.local/bin/aidoc`），或将 `app/packages/mcp-server/bin` 加入 `PATH`。配置完成后，在 T3 Code（`auto` 模式）等具备本地命令执行能力的 AI 宿主中，创作者只需在对话里说「打开这篇稿子」，AI 即可直接静默执行 `aidoc open` 拉起窗口（零审批弹窗、不出现命令行、不展开底部终端）；也支持手动在终端执行：

```sh
ln -sf "/绝对路径/app/packages/mcp-server/dist/cli.js" "$HOME/.local/bin/aidoc"
aidoc open "./文稿.md"
aidoc open --request b7b19511-ff75-49dd-8fff-c02dd5597dd0
```

`aidoc open` 会按需冷启动桌面端，自动读取 `T3CODE_THREAD_ID` 绑定原会话（顶栏亮起「已连 AI」），打开确认后立即退出。关掉最后一个窗口即彻底退出应用、无后台常驻，重开同一文档会恢复已保存的审阅和草稿。

也可以在 `app/` 运行 `npm start`，点击「打开本地 Markdown」开始离线修订。顶栏文件名可以换文档，「纯净预览」可以切换正文视图。构建后可用以下命令打开内置演示。

```sh
npm start -- --demo=ai     # AI 建议与同因联动
npm start -- --demo=human  # 人工改字、纯批注与拒绝反馈
```

切换演示前请先退出正在运行的应用。

## 亮色与暗色主题

点击标题栏右上角的太阳或月亮即可切换主题。首次启动默认使用暗色，手动选择会保存在本机，下次启动自动恢复。

可通过启动参数临时指定主题，例如 `npm start -- --demo=ai --theme=light` 或 `npm start -- --theme=dark`。参数与当次运行中的主题切换只影响这一次启动，原偏好会在常规启动时恢复。请先退出已打开的窗口，让参数在冷启动时生效。

## 审阅流程

1. 有待审的 AI 建议时，每处建议在对应原文旁各有一张卡片，可逐条采纳或拒绝。同因建议使用同色组标，悬停任意一处会同步突出整组。组内至少有两处待审时，每张卡片会显示组内进度，并提供「整组采纳」「整组拒绝」。逐条或整组拒绝时，可填理由或留空直接回车。采纳结果立即写进原稿。
2. 审完最后一处建议后，桌面端自动开放人工改字、插入、删除和批注。每条人工修订和批注可单独填写理由。点击卡片上的「撤销」恢复该处原文，点击「删除」移除纯批注及其正文高亮。拒绝反馈可编辑、移除或单独提交。
3. 正文与侧栏一起滚动，卡片贴着对应的原文行，空间不足时按 12 px 间距向下排开。悬停原文高亮或卡片会双向联动，点击整段高亮或角标可平滑定位到对应卡片。
4. 「提交给 AI」成功写入发件箱后，正文进入「等待 AI 回复中…」只读状态。点击「继续编辑」可立即恢复人工修订。收到下一轮建议后自动进入审阅。关窗重开时，如无待审建议，可直接编辑。

### 文件通道

把 [aidoc-collab Skill](skill/aidoc-collab/SKILL.md) 提供给 T3 Code 或其他可读写工作区的 AI 宿主。AI 按 Skill 投递建议到原稿同目录的 `.aidoc/inbox/<requestId>.json`，并为首次启动生成 `.aidoc/open/<uuid>.json`。桌面端打开原稿后会读取建议，并将已消费的请求移到 `inbox/processed/`。当前建议待审或拒绝反馈待提交时，新轮次会留在收件箱排队。若采纳导致排队建议的基准失效，界面会提示请 AI 基于最新原稿重投。

点击顶栏「提交给 AI」后，`.aidoc/outbox/<submissionId>.json` 保存当轮修订、批注及 `submission.rejectedSuggestions` 的不可变快照，`.review.json` 同步保存正式提交记录并清空已提交的拒绝反馈。桌面端通过本机 `t3 thread send` 把提交 ID、文件路径和各类反馈条数发回已启用绑定的会话。点击状态按钮「已连 AI」或「离线」可查看、修改或解除 T3 绑定。也可以手动回会话，让 AI 读取提交文件。

桌面端提交的人工修订和批注放在 `submission.ungrouped`，各自的理由保存在 `note`。打开含共用理由的旧草稿时，可在每条原分组卡片上编辑该理由。历史提交仍按原协议读取。

### MCP 通道

- `start_review` 打开桌面审阅，可同时投递建议。默认 `waitForUser: false`，打开后立即返回。需要等待提交时可显式设为 `true`，并可指定毫秒单位的 `timeoutMs` 和 `heartbeatMs`。重试同一批建议时沿用 `requestId`，避免重复建版。当前轮仍在审阅时，可用文件通道安排下一轮。
- `get_review_state` 只读查看当前版本、历史、修订和理由。
- `get_submission` 只读查询正式提交，默认返回最新一份，也可按 `submissionId` 或 `roundId` 查找。

让 AI 首次通过本机 MCP 调用 `start_review` 时传入 `filePath` 和当前 T3 会话的 `t3ThreadId`。桌面端会自动保存并启用绑定，状态按钮亮绿点并显示「已连 AI」。结果中的 `t3Bound` 为 `true` 表示打开时已启用绑定，为 `false` 表示未启用，为 `null` 表示未能确认。首次调用所需审批由宿主决定。绑定完成后继续走文件通道，后续投递、提交和回传全程无需 MCP 审批弹窗。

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

客户端会以 `node /绝对路径/app/packages/mcp-server/dist/cli.js` 建立 stdio 连接。调用 `start_review` 时，如果本机桥接尚未运行，CLI 会尝试用项目安装的 Electron 启动已构建的桌面端。可以通过 `AIDOC_DESKTOP_LAUNCH_CMD` 指定自定义启动命令。桥接默认在 `127.0.0.1` 监听，通过 `~/.aidoc-collab/bridge.json` 发现。

1. 让 AI 以原稿绝对路径、当前 `t3ThreadId` 和可选的分组建议调用 `start_review`。在 T3 以外的宿主可省略 `t3ThreadId`。
2. 在桌面端审阅、改字、加批注并提交理由。已绑定的会话收到通知后，AI 可直接从 outbox 读取反馈。
3. AI 通过 inbox 投递下一轮建议后，在桌面端采纳所需内容并写回原稿。

## 验证

```sh
npm run build      # 依次构建 shared、mcp-server、desktop
npm run typecheck  # 检查三个工作区的 TypeScript
AIDOC_HEADLESS=1 npm test         # 三个工作区的测试，含桌面端桥接检查
AIDOC_HEADLESS=1 npm run test:e2e # 主题切换与冷启动恢复、审阅交互、MCP、文件通道与 T3 回传
```

桌面端测试需要图形桌面与本机回环连接，使用独立的临时文档、桥接文件、主题偏好和 Electron 配置目录。构建后可用 `AIDOC_HEADLESS=1 node packages/desktop/scripts/verify.mjs <截图目录>` 生成两种主题的审阅验收截图。伴生文件的 JSON Schema 可从 `@aidoc-collab/shared/review-document.schema.json` 读取。

### GitHub Actions 多平台与多 Agent 测试

- **多平台回归**（`.github/workflows/ci-cross-platform.yml`）在推送到 `main`、面向 `main` 的拉取请求以及手动触发时，检查 Skill、MCP stdio、构建、类型、单测和 Electron E2E。私有仓日常运行 Linux 和 Windows，需要时手动开启 `include_macos`。公开仓默认包含 macOS。Linux 用 Xvfb 跑桌面测试，各平台的 E2E 失败时保留日志。
- **多 Agent 冷启动评测**（`.github/workflows/eval-multi-agent.yml`）只接受手动触发。可选系统和 Agent，适合先在 Ubuntu 上运行 `dry_run`，再按需运行真实评测。每个用例使用独立的临时工作区和配置目录，检查自然投递、按拒绝反馈继续下一轮和普通任务防误触。运行结果写入 Actions 摘要，JSONL 轨迹、标准错误和报告保存在 Artifact。

真实评测使用仓库 Actions Secrets。Codex 读取 `CODEX_API_KEY`，缺省时使用 `OPENAI_API_KEY`。Claude Code 读取 `ANTHROPIC_API_KEY`。缺少对应 Secret 或 CLI 时报告 `SKIPPED`。本机传入 `--require-keys` 可让跳过导致失败。离线校验使用以下命令。

```sh
npm ci
npm run build
npm run verify:skill-mcp
npm run eval:agents:dry
```

也可用 `node scripts/eval-skill-agents.mjs --agent codex --dry-run --summary-file test-results/summary.md` 单跑 Codex 的离线自测。通过 `--artifacts-dir` 可指定轨迹和报告的保存目录。

本机已在 Codex CLI 登录 ChatGPT 订阅账号时，运行 `npm run eval:codex:local` 即可联网评测三条 Codex 冷启动用例。每条用例只读复制 `~/.codex/auth.json` 中的本机登录凭据到独立的临时配置目录，凭据文件权限为 `0600`。评测只保留结果汇总，临时目录内的凭据和原始日志会随用例清理。

`--codex-auth` 默认为 `api`，继续使用 API Key。`subscription` 显式使用本机订阅凭据。`auto` 优先使用 API Key，缺少 Key 时尝试本机订阅凭据。
