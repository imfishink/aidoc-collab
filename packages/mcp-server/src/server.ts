import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { BRIDGE_ROUTES, getInboxRequestPath, getOutboxSubmissionPath } from "@aidoc-collab/shared";
import type {
  BridgeOpenSessionRequest,
  BridgeOpenSessionResponse,
  BridgePushAiRequest,
  BridgePushAiResponse,
  BridgeStateResponse,
  HumanSubmissionSummary,
  ReviewDocumentFile,
} from "@aidoc-collab/shared";
import type { z } from "zod";
import {
  BridgeUnavailableError,
  connectDesktop,
  findLiveBridge,
  requestBridge,
  watchSubmission,
} from "./bridge-client.js";
import { findSubmission, queueSuggestions } from "./file-channel.js";
import { parseReview, pushLocalSuggestions, readLocalReview, resolveMarkdownPath } from "./local-review.js";
import { getReviewInput, getSubmissionInput, openReviewInput, pushAiInput, startReviewInput } from "./schema.js";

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

async function draftResult(filePath: string, status: keyof typeof fallbackMessages, data: Record<string, unknown> = {}) {
  const review = await readLocalReview(filePath);
  return result(fallbackMessages[status], { ...data, filePath, status, source: "sidecar", review });
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function reviewIds(review: ReviewDocumentFile) {
  return { sessionId: review.sessionId, roundId: review.activeRoundId, versionId: review.currentVersionId };
}

async function readBridgeReview(filePath: string, signal: AbortSignal) {
  const bridge = await findLiveBridge(signal);
  if (!bridge) return undefined;
  const query = new URLSearchParams({ filePath });
  try {
    const { review } = await requestBridge<BridgeStateResponse>(bridge, `${BRIDGE_ROUTES.state}?${query}`, signal);
    return parseReview(review, "桌面桥接");
  } catch (error) {
    if (!(error instanceof BridgeUnavailableError)) throw error;
    return undefined;
  }
}

type ReviewInput = z.output<typeof startReviewInput> & { timeoutMs?: number; heartbeatMs?: number };
type ReviewContext = Parameters<ToolCallback<typeof startReviewInput>>[1];

async function openReview(input: ReviewInput, extra: ReviewContext, legacy = false) {
  const filePath = await resolveMarkdownPath(input.filePath);
  const hasSuggestions = input.groups !== undefined || input.items !== undefined || (legacy && input.summary !== undefined);
  const requestId = input.requestId ?? (!legacy || hasSuggestions ? randomUUID() : undefined);
  if (requestId !== undefined) getInboxRequestPath(filePath, requestId);

  const progressToken = extra._meta?.progressToken;
  let progress = 0;
  const heartbeat = input.waitForUser && progressToken !== undefined
    ? setInterval(() => {
      void extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress: ++progress, message: "正在等待人工审阅提交。" },
      }).catch(() => {});
    }, input.heartbeatMs ?? 15_000)
    : undefined;

  const scope = new AbortController();
  const signal = AbortSignal.any([extra.signal, scope.signal]);
  try {
    let delivery: Awaited<ReturnType<typeof queueSuggestions>> | undefined;
    let bridge = hasSuggestions ? await findLiveBridge(signal) : await connectDesktop(signal);
    if (hasSuggestions && requestId !== undefined) {
      // MCP 参数来自 JSON，Zod 校验后的可选字段有值或不存在。
      const suggestions = {
        filePath, requestId, groups: input.groups ?? [], items: input.items ?? [],
        ...(input.summary === undefined ? {} : { summary: input.summary }),
      } as BridgePushAiRequest & { requestId: string };
      if (bridge) {
        try {
          await requestBridge<BridgePushAiResponse>(bridge, BRIDGE_ROUTES.pushAi, signal, suggestions);
        } catch (error) {
          if (!(error instanceof BridgeUnavailableError)) throw error;
          if (!error.connectionRefused) {
            throw new Error(`桌面桥接中断，暂时无法确认建议是否已入库。如需重试，请沿用请求 ID ${requestId}。`);
          }
          bridge = undefined;
        }
      }
      if (!bridge) {
        delivery = await queueSuggestions(suggestions, signal);
        bridge = await connectDesktop(signal);
      }
    }

    const { inboxPath } = delivery ?? {};
    let t3Bound: BridgeOpenSessionResponse["t3Bound"] = null;
    const requestData = {
      ...(requestId === undefined ? {} : { requestId }),
      ...(hasSuggestions ? { queued: inboxPath !== undefined } : {}),
      ...(inboxPath === undefined ? {} : { inboxPath }),
    };
    function offlineDelivery() {
      if (!delivery) return undefined;
      if (inboxPath !== undefined) {
        return result("建议已投递到收件箱。请在桌面端打开原稿审阅。", {
          filePath, ...requestData, t3Bound, status: "queued", source: "inbox",
        });
      }
      return result("此请求的建议已入库。请在桌面端打开原稿审阅。", {
        filePath, ...requestData, t3Bound, ...reviewIds(delivery.review), status: "applied", source: "sidecar",
      });
    }

    if (!bridge) {
      const delivered = offlineDelivery();
      if (delivered) return delivered;
      if (!input.waitForUser) return await draftResult(filePath, "offline", { ...requestData, t3Bound });
      throw new Error("无法连接 AI 协作文档桌面端。请手动启动桌面应用后重试，或配置 AIDOC_DESKTOP_LAUNCH_CMD 指定启动命令。也可调用 get_review_state 查看本地审阅状态。");
    }

    // 旧入口继续返回 waitId。新入口只在明确等待人工提交时创建 WebSocket。
    const waitId = legacy || input.waitForUser ? randomUUID() : undefined;
    const session = waitId === undefined ? undefined : watchSubmission(bridge, filePath, waitId, signal);
    try {
      try {
        await session?.ready;
      } catch {
        signal.throwIfAborted();
        return offlineDelivery() ?? await draftResult(filePath, "disconnected", { ...requestData, t3Bound });
      }

      const body: BridgeOpenSessionRequest = {
        filePath,
        ...(waitId === undefined ? {} : { waitId }),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.t3ThreadId === undefined ? {} : { t3ThreadId: input.t3ThreadId }),
        ...(input.t3ThreadTitle === undefined ? {} : { t3ThreadTitle: input.t3ThreadTitle }),
      };
      const opening = requestBridge<BridgeOpenSessionResponse>(bridge, BRIDGE_ROUTES.openSession, signal, body)
        .then((opened) => {
          t3Bound = opened.t3Bound ?? null;
          return opened;
        });
      if (!input.waitForUser || !session) {
        const review = parseReview((await opening).review, "桌面桥接");
        return result("已在桌面端打开审阅文档。", {
          filePath, ...(waitId === undefined ? {} : { waitId }), ...requestData,
          ...reviewIds(review), t3Bound, status: "opened", source: "bridge", review,
        });
      }

      // 兼容早于 HTTP 响应到达的提交。请求自动绑定时，先取得桌面端确认。
      const deadline = AbortSignal.timeout(input.timeoutMs ?? 1_800_000);
      const outcome = await Promise.race([
        ...(input.t3ThreadId?.trim() ? [] : [session.event]),
        opening.then(() => session.event),
        once(deadline, "abort", { signal }).then(() => "timeout" as const),
      ]);
      if (outcome === "timeout") return await draftResult(filePath, "timeout", { ...requestData, t3Bound });
      if (!outcome) return offlineDelivery() ?? await draftResult(filePath, "disconnected", { ...requestData, t3Bound });

      const { note, submission } = outcome;
      return result(submissionMessage(submission, note), {
        filePath, ...requestData, t3Bound, waitId, status: "submitted", source: "bridge", submission, note: note ?? null,
      });
    } catch (error) {
      if (error instanceof BridgeUnavailableError) {
        return offlineDelivery() ?? await draftResult(filePath, "disconnected", { ...requestData, t3Bound });
      }
      throw error;
    } finally {
      session?.close();
    }
  } finally {
    clearInterval(heartbeat);
    scope.abort();
  }
}

export function createServer() {
  const server = new McpServer({ name: "aidoc-collab", version: "0.1.0" });

  server.registerTool("open_review_session", {
    title: "打开文档审阅",
    description: "在桌面端打开 Markdown 文档。可先推送建议，默认等待用户提交并返回修订、批注和理由。",
    inputSchema: openReviewInput,
  }, (input, extra) => openReview(input, extra, true));

  server.registerTool("start_review", {
    title: "发起文档审阅",
    description: "可推送建议后打开桌面审阅，默认立即返回。桌面端离线时将建议投递到收件箱。",
    inputSchema: startReviewInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, openReview);

  server.registerTool("get_review_state", {
    title: "读取文档审阅状态",
    description: "读取当前与历史版本、修订及理由。桌面端不可用时可读取本地文件。",
    inputSchema: getReviewInput,
    annotations: readOnly,
  }, async (input, { signal }) => {
    const filePath = await resolveMarkdownPath(input.filePath);
    const current = await readBridgeReview(filePath, signal);
    if (current) return result("已读取桌面端的审阅状态。", { filePath, source: "bridge", review: current });
    const review = await readLocalReview(filePath);
    return result("已读取本地审阅状态。", { filePath, source: "sidecar", review });
  });

  server.registerTool("get_submission", {
    title: "读取正式审阅提交",
    description: "读取冻结的人工审阅提交。可指定提交或轮次，默认返回最新一次正式提交。",
    inputSchema: getSubmissionInput,
    annotations: readOnly,
  }, async (input, { signal }) => {
    const filePath = await resolveMarkdownPath(input.filePath);
    if (input.submissionId !== undefined) getOutboxSubmissionPath(filePath, input.submissionId);
    const review = await readBridgeReview(filePath, signal);
    const found = await findSubmission(filePath, input, review);
    if (!found) return result("暂无匹配的正式审阅提交。", { status: "no_submission" });
    const { record, source } = found;
    return result(submissionMessage(record.submission, record.note), {
      ...record, filePath, source, status: "submitted",
    });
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
