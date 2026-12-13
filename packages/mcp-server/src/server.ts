import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BRIDGE_ROUTES } from "@aidoc-collab/shared";
import type {
  BridgeOpenSessionRequest,
  BridgeOpenSessionResponse,
  BridgePushAiRequest,
  BridgePushAiResponse,
  BridgeStateResponse,
  HumanSubmissionSummary,
} from "@aidoc-collab/shared";
import {
  BridgeUnavailableError,
  connectDesktop,
  findLiveBridge,
  requestBridge,
  watchSubmission,
} from "./bridge-client.js";
import { parseReview, pushLocalSuggestions, readLocalReview, resolveMarkdownPath } from "./local-review.js";
import { getReviewInput, openReviewInput, pushAiInput } from "./schema.js";

function result(message: string, data: Record<string, unknown>): CallToolResult {
  const structuredContent = { ...data, message };
  return {
    content: [
      { type: "text", text: message },
      { type: "text", text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

function submissionMessage(submission: HumanSubmissionSummary, note?: string) {
  let changes = submission.ungrouped.changes.length;
  let comments = submission.ungrouped.comments.length;
  for (const group of submission.groups) {
    changes += group.changes.length;
    comments += group.comments.length;
  }
  const message = `已收到人工审阅（基于 ${submission.versionId}），共 ${submission.groups.length} 个理由分组、${changes} 条改动、${comments} 条批注。`;
  return note ? `${message} 用户留言：${note}` : message;
}

const fallbackMessages = {
  offline: "桌面端暂不可用，已读取本地审阅状态。手动打开 AI 协作文档后可重新发起审阅。",
  timeout: "等待人工提交超时，已读取本地保存的审阅状态。",
  disconnected: "桌面桥接已断开，已读取本地保存的审阅状态。桌面端恢复后可重新发起审阅。",
};

async function draftResult(filePath: string, status: keyof typeof fallbackMessages) {
  const review = await readLocalReview(filePath);
  return result(fallbackMessages[status], { filePath, status, source: "sidecar", review });
}

export function createServer() {
  const server = new McpServer({ name: "aidoc-collab", version: "0.1.0" });

  server.registerTool("open_review_session", {
    title: "打开文档审阅",
    description: "在桌面端打开 Markdown 文档，默认等待用户点击「提交给 AI」，并返回修订、批注和理由。",
    inputSchema: openReviewInput,
  }, async (input, extra) => {
    const filePath = await resolveMarkdownPath(input.filePath);
    const progressToken = extra._meta?.progressToken;
    let progress = 0;
    const heartbeat = input.waitForUser && progressToken !== undefined
      ? setInterval(() => {
        void extra.sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress: ++progress, message: "正在等待人工审阅提交。" },
        }).catch(() => {});
      }, input.heartbeatMs)
      : undefined;

    const scope = new AbortController();
    const signal = AbortSignal.any([extra.signal, scope.signal]);
    try {
      const bridge = await connectDesktop(signal);
      if (!bridge) {
        if (!input.waitForUser) return await draftResult(filePath, "offline");
        throw new Error("无法连接 AI 协作文档桌面端。请手动启动桌面应用后重试，或配置 AIDOC_DESKTOP_LAUNCH_CMD 指定启动命令。也可调用 get_review_state 查看本地审阅状态。");
      }

      const waitId = randomUUID();
      const session = watchSubmission(bridge, filePath, waitId, signal);
      try {
        try {
          await session.ready;
        } catch {
          signal.throwIfAborted();
          return await draftResult(filePath, "disconnected");
        }

        const body: BridgeOpenSessionRequest = { filePath, waitId };
        if (input.title !== undefined) body.title = input.title;
        const opening = requestBridge<BridgeOpenSessionResponse>(bridge, BRIDGE_ROUTES.openSession, signal, body);

        if (!input.waitForUser) {
          const { review } = await opening;
          return result("已在桌面端打开审阅文档。", {
            filePath, waitId, status: "opened", source: "bridge", review: parseReview(review, "桌面桥接"),
          });
        }

        // 桌面端可能先发 WebSocket 事件，再返回 HTTP 打开响应。
        const deadline = AbortSignal.timeout(input.timeoutMs);
        const outcome = await Promise.race([
          session.event,
          opening.then(() => session.event),
          once(deadline, "abort", { signal }).then(() => "timeout" as const),
        ]);
        if (outcome === "timeout") return await draftResult(filePath, "timeout");
        if (!outcome) return await draftResult(filePath, "disconnected");

        const { note, submission } = outcome;
        return result(submissionMessage(submission, note), {
          filePath, waitId, status: "submitted", source: "bridge", submission, note: note ?? null,
        });
      } catch (error) {
        if (error instanceof BridgeUnavailableError) return await draftResult(filePath, "disconnected");
        throw error;
      } finally {
        session.close();
      }
    } finally {
      clearInterval(heartbeat);
      scope.abort();
    }
  });

  server.registerTool("get_review_state", {
    title: "读取文档审阅状态",
    description: "读取当前与历史版本、修订及理由。桌面端不可用时可读取本地文件。",
    inputSchema: getReviewInput,
    annotations: { readOnlyHint: true },
  }, async (input, { signal }) => {
    const filePath = await resolveMarkdownPath(input.filePath);
    const bridge = await findLiveBridge(signal);
    if (bridge) {
      const query = new URLSearchParams({ filePath });
      try {
        const { review } = await requestBridge<BridgeStateResponse>(bridge, `${BRIDGE_ROUTES.state}?${query}`, signal);
        return result("已读取桌面端的审阅状态。", { filePath, source: "bridge", review: parseReview(review, "桌面桥接") });
      } catch (error) {
        if (!(error instanceof BridgeUnavailableError)) throw error;
      }
    }
    const review = await readLocalReview(filePath);
    return result("已读取本地审阅状态。", { filePath, source: "sidecar", review });
  });

  server.registerTool("push_ai_suggestions", {
    title: "推送 AI 修订建议",
    description: "保存分组理由和修订项，创建一个审阅版本。桌面端在线时同步刷新界面。",
    inputSchema: pushAiInput,
  }, async (input, { signal }) => {
    // MCP 参数通过 JSON 传递，Zod 校验过的可选字段要么有值，要么不存在。
    const request = { ...input, filePath: await resolveMarkdownPath(input.filePath) } as BridgePushAiRequest;
    const { filePath } = request;
    const bridge = await findLiveBridge(signal);
    if (bridge) {
      try {
        const { review } = await requestBridge<BridgePushAiResponse>(bridge, BRIDGE_ROUTES.pushAi, signal, request);
        const { currentVersionId: versionId } = parseReview(review, "桌面桥接");
        return result(`已向桌面端推送建议并创建 ${versionId}。`, { filePath, source: "bridge", versionId });
      } catch (error) {
        if (!(error instanceof BridgeUnavailableError)) throw error;
        // 请求可能已经写入快照，只有连接被拒绝时才可安全改走本地写入。
        if (!error.connectionRefused) {
          throw new Error("桌面桥接中断，暂时无法确认建议是否已保存。请调用 get_review_state 核对当前版本后再决定是否重试。");
        }
      }
    }
    const { currentVersionId: versionId } = await pushLocalSuggestions(request, signal);
    return result(`已将建议保存到本地审阅伴生文件，版本为 ${versionId}。`, { filePath, source: "sidecar", versionId });
  });

  return server;
}
