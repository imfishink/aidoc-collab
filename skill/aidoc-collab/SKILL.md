---
name: aidoc-collab
description: 在 T3 Code（含 Antigravity）或其他可读写工作区的 AI 宿主中，用「AI协作文档」打开 Markdown、投递同因修订、接收创作者提交并继续下一轮。支持 aidoc open 一键打开及自动绑定当前 T3 会话。
---

# AI 协作文档

首次打开或窗口已关闭时，**优先由 AI 直接在宿主命令工具中静默执行 `aidoc open <原稿路径>`**（无需向创作者展示命令行代码块，不展开底部终端；命令会自动继承宿主环境变量 `T3CODE_THREAD_ID` 完成会话绑定并在拉起窗口后立即退出）。文档已在桌面端打开时，AI 只需写入收件箱，桌面端会自动刷新，后续各轮全程零审批弹窗。投递后结束本次回复，由桌面端或创作者在提交后唤醒会话。

## 首次打开与自动回传

1. **首选方式（AI 直接静默拉起，推荐）**：
   - 有建议时，先按下一节将建议原子写入原稿目录的 `.aidoc/inbox/<requestId>.json`；
   - 由 AI 直接调用本机命令工具执行 `aidoc open <原稿相对或绝对路径>`（macOS 若受终端沙箱限制拉起 GUI，以沙箱外模式执行该单条命令，保持命令简洁以利于宿主权限策略匹配）；
   - 命令会按需冷启动桌面端、自动读取环境中的 `T3CODE_THREAD_ID` 并通过本机鉴权 Bridge 完成绑定，确认窗口已前置后打印一行状态并立即退出；
   - 打开成功后，AI 只用自然语言告知创作者「已打开《文件名》并标好建议」，**不要在对话里输出命令行代码块让用户手动点运行**。
2. **退化方式（仅在宿主无本机命令执行权限或处于受限远程环境时使用）**：
   - 先生成打开请求 UUID，在工作区根目录原子发布 `.aidoc/open/<requestId>.json`（包含 `schemaVersion: 1`、`requestId`、原稿真实绝对路径 `documentPath`、ISO 8601 `createdAt`，有配套建议时附 `inboxRequestId`），再提供单行 `aidoc open --request <uuid>` 给创作者在项目终端执行；
   - 若已配置受信任的本机 MCP，也可调用 `start_review` 传入 `filePath` 和当前会话的真实 `t3ThreadId`（保持默认 `waitForUser: false`）。使用 `get_review_state` 和 `get_submission` 只读查询审阅状态和正式提交。

桌面端打开原稿后会自动读取原稿目录的收件箱。只有运行环境提供 `T3CODE_THREAD_ID` 且 Bridge 确认时，命令才显示已绑定当前 T3 会话。未自动绑定时，创作者可在桌面端手动绑定，或在提交后回会话通知。

## 1. 投递同因建议

1. 读取原稿（如 `文稿.md`）和同目录的 `文稿.review.json`（若有）。使用原稿的绝对真实路径。伴生文件存在时，把 `currentVersionId` 填入 `baseVersionId`，并核对对应版本的 `markdown` 是否和当前原稿一致。两者不一致时，先请创作者在桌面端打开并同步原稿，再重新读取。伴生文件尚不存在时省略 `baseVersionId`。
2. 用当前原稿定位改动，按同一原因合并分组。对原稿的 UTF-8 内容计算 SHA-256，保留全部换行和空白，把小写十六进制结果填入 `baseMarkdownHash`。
3. 为本轮生成新的 UUID 作为 `requestId`，将 `InboxSuggestionRequest` 写入原稿目录下的 `.aidoc/inbox/<requestId>.json`。先在收件箱写入非 `.json` 结尾的临时文件，写完整后原子改名为目标文件。重试同一次投递时沿用原 ID，只在目标文件缺失时重新发布原请求。
4. 文档已打开时，告诉创作者建议已投递，桌面端会自动读取，结束本次回复。首次打开或窗口已关闭时，按上节优先由 AI 直接静默执行 `aidoc open <原稿路径>` 拉起窗口并告知创作者，仅在受限环境下退化为生成索引与启动命令。

下面的模板基于原稿 `# 章节\n\n原句需要斟酌。\n`。替换路径、ID、时间、哈希和文稿内容。

```json
{
  "schemaVersion": 1,
  "requestId": "b7b19511-ff75-49dd-8fff-c02dd5597dd0",
  "documentPath": "/工作区/文稿.md",
  "baseVersionId": "v1",
  "baseMarkdownHash": "7a807f9c98236c02e43600e040ec5aba35043256711393ca97052542c13a300e",
  "summary": "把模糊措辞改成明确动作",
  "groups": [
    {
      "id": "ai-group-clarity",
      "label": "A",
      "color": "cyan",
      "author": "ai",
      "title": "明确行动",
      "reason": "用具体动作说明读者需要做什么。",
      "createdAt": "2026-12-13T12:00:00.000Z"
    }
  ],
  "items": [
    {
      "id": "ai-edit-1",
      "groupId": "ai-group-clarity",
      "author": "ai",
      "kind": "edit",
      "anchor": { "exact": "原句需要斟酌", "prefix": "# 章节\n\n", "suffix": "。\n" },
      "originalText": "原句需要斟酌",
      "proposedText": "请核对原句",
      "status": "pending",
      "createdAt": "2026-12-13T12:00:00.000Z"
    }
  ],
  "createdAt": "2026-12-13T12:00:00.000Z"
}
```

- `groups` 与 `items` 都是数组，缺项时用空数组。分组 ID 和修订 ID 各自唯一。相同原因的各条建议引用同一个 `groupId`。可用颜色为 `orange`、`cyan`、`violet`、`amber`、`emerald`。三个层级的 `createdAt` 都用 ISO 8601 时间。
- `anchor.exact` 引用原文，`prefix` 和 `suffix` 填紧邻的原始上下文，用于区分重复句。改字用 `edit`，删除用 `delete` 且 `proposedText` 为空，插入用 `insert` 并从锚点末尾添加文字，纯批注用 `comment` 并将意见放在 `note`，`proposedText` 为空。

## 2. 接收正式提交并继续

1. 创作者在桌面端点「提交给 AI」后，已绑定的 T3 会话可通过原生 `t3 thread send` 收到通知。创作者也可以手动告诉你已提交。按通知中的 `submissionId` 读取当前原稿目录下的 `.aidoc/outbox/<submissionId>.json`。只有口头通知时，按发件记录的 `submittedAt` 选取该文档最新一份。核对记录的 `documentPath`，同目录下可能还有其他文档。
2. 使用冻结的 `submission.groups[]` 和 `submission.ungrouped`，其中 `changes` 是改字，`comments` 是纯批注，`groups[].group` 保存合并后的分组理由。顶层 `note` 有值时一并读取。用 `baseVersionId` 和 `submission.markdown` 理解当时的审阅基准。发件箱为空时等待创作者完成提交。
3. 一并读取模型 C 的 `submission.rejectedSuggestions[]`，缺省时按空数组处理。用 `itemId` 定位被拒绝的 AI 建议，用 `originalText`、`proposedText` 和可选的 `groupId`、`groupTitle` 理解上下文，再按 `reason` 调整下一轮。每条记录另有反馈 `id` 和 `rejectedAt`。仅含拒绝反馈的提交也有效。
4. 按创作者反馈组织下一轮。重新读取当前原稿和伴生文件，更新锚点、版本与哈希，用新的 `requestId` 投递。对回应人工意见的分组加入 `humanFeedback`，用 `status` 标记 `accepted`、`modified` 或 `rejected`，用 `message` 说明处理理由。`refItemIds` 可引用发件记录里的人工修订或批注 ID。

## 文件边界

伴生 `*.review.json` 由桌面端维护，AI 只读。原始 `.md` 保持干净，AI 不写修订标记或直接应用建议。建议通过 `.aidoc/inbox/` 投递，正式提交从 `.aidoc/outbox/` 读取。所有工作区文件都禁止携带或修改绑定参数，包括 `.aidoc/inbox/` 和 `.aidoc/open/`。CLI 的会话 ID 只取自命令运行时的 `T3CODE_THREAD_ID`，并交给本机鉴权 Bridge。
