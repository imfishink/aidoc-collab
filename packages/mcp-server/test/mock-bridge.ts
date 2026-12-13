import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  BRIDGE_HOST,
  BRIDGE_ROUTES,
  createInitialReviewFile,
  getReviewSidecarPath,
  pushVersionSnapshot,
} from "@aidoc-collab/shared";
import type {
  BridgeDiscoveryInfo, BridgeOpenSessionRequest, BridgePushAiRequest, BridgeWsEvent, ReviewDocumentFile,
} from "@aidoc-collab/shared";

const token = "test-bridge-token";
const authorization = `Bearer ${token}`;

async function payload<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

function send(response: ServerResponse, body: object, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

interface Hooks {
  initialReview?: ReviewDocumentFile;
  onOpen?: (
    request: BridgeOpenSessionRequest, response: ServerResponse, review: ReviewDocumentFile,
  ) => Promise<boolean | void> | boolean | void;
  afterPush?: (response: ServerResponse) => boolean | void;
}

export async function startMockBridge(filePath: string, discoveryPath: string, hooks: Hooks = {}) {
  let review = hooks.initialReview ?? createInitialReviewFile(filePath, await readFile(filePath, "utf8"));
  const clients = new WebSocketServer({ noServer: true });
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== authorization) {
      send(response, { ok: false, error: "测试桥接鉴权失败" }, 401);
      return;
    }
    try {
      const url = new URL(request.url ?? "", `http://${BRIDGE_HOST}`);
      if (request.method === "GET" && url.pathname === BRIDGE_ROUTES.health) {
        send(response, { ok: true });
        return;
      }
      if (request.method === "GET" && url.pathname === BRIDGE_ROUTES.state) {
        assert.equal(url.searchParams.get("filePath"), filePath);
        send(response, { ok: true, review });
        return;
      }
      if (request.method === "POST" && url.pathname === BRIDGE_ROUTES.openSession) {
        const open = await payload<BridgeOpenSessionRequest>(request);
        assert.equal(open.filePath, filePath);
        assert.equal(clients.clients.size > 0, open.waitId !== undefined, "仅带 waitId 的请求订阅 WebSocket");
        if (await hooks.onOpen?.(open, response, review)) return;
        const { waitId, t3ThreadId } = open;
        send(response, { ok: true, filePath, waitId, review, t3Bound: Boolean(t3ThreadId?.trim()) });
        return;
      }
      if (request.method === "POST" && url.pathname === BRIDGE_ROUTES.pushAi) {
        const push = await payload<BridgePushAiRequest>(request);
        assert.equal(push.filePath, filePath);
        if (push.requestId && review.processedRequestIds?.includes(push.requestId)) {
          send(response, { ok: true, review });
          return;
        }
        review = pushVersionSnapshot(review, {
          author: "ai",
          markdown: await readFile(filePath, "utf8"),
          summary: push.summary ?? "AI 修订建议",
          groups: push.groups,
          items: push.items,
        });
        review = { ...review, sessionId: "session-1", activeRoundId: `round-${review.currentVersionId}` };
        if (push.requestId) review.processedRequestIds = [...(review.processedRequestIds ?? []), push.requestId];
        await writeFile(getReviewSidecarPath(filePath), JSON.stringify(review));
        if (hooks.afterPush?.(response)) return;
        send(response, { ok: true, review });
        return;
      }
      send(response, { ok: false, error: "未知测试路由" }, 404);
    } catch (error) {
      send(response, { ok: false, error: String(error) }, 500);
    }
  });
  server.on("upgrade", (request, socket, head) => {
    const path = request.url?.split("?", 1)[0];
    if (path !== BRIDGE_ROUTES.websocket || request.headers.authorization !== authorization) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    clients.handleUpgrade(request, socket, head, () => {});
  });
  server.listen(0, BRIDGE_HOST);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const discovery = { token, port: address.port, pid: process.pid, updatedAt: new Date().toISOString() } satisfies BridgeDiscoveryInfo;
  await writeFile(discoveryPath, JSON.stringify(discovery));
  return {
    broadcast(event: BridgeWsEvent) {
      for (const client of clients.clients) {
        if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event));
      }
    },
    disconnect() {
      for (const client of clients.clients) client.terminate();
    },
    async close() {
      for (const client of clients.clients) client.terminate();
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      clients.close();
      await closed;
    },
  };
}
