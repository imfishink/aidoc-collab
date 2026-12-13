import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { BRIDGE_AUTH_SCHEME, BRIDGE_HOST, BRIDGE_ROUTES, getBridgeDiscoveryPath } from "@aidoc-collab/shared";
import type {
  BridgeDiscoveryInfo, BridgeOpenSessionRequest, BridgeOpenSessionResponse,
  BridgePushAiRequest, BridgePushAiResponse, BridgeStateResponse,
  BridgeSubmitHumanRequest, BridgeSubmitHumanResponse, BridgeWsEvent,
} from "@aidoc-collab/shared";
import { RequestError, writeDiscovery, errno } from "./store.js";

interface BridgeHandlers {
  open(request: BridgeOpenSessionRequest): Promise<BridgeOpenSessionResponse>;
  closeWait(waitId: string): Promise<void>;
  push(request: BridgePushAiRequest): Promise<BridgePushAiResponse>;
  state(filePath: string): Promise<BridgeStateResponse>;
  submit(request: BridgeSubmitHumanRequest): Promise<BridgeSubmitHumanResponse>;
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  }).end(JSON.stringify(body));
}

async function body<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  const maxBytes = 8 * 1024 * 1024;
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(chunk);
  }
  if (size > maxBytes) throw new RequestError("请求超过 8 MiB", 413);
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as T;
  } catch {
    // 统一返回 JSON 格式错误。
  }
  throw new RequestError("请求正文须为 JSON 对象");
}

export async function startBridge(handlers: BridgeHandlers) {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(BRIDGE_AUTH_SCHEME + " " + token);
  const discoveryPath = process.env.AIDOC_BRIDGE_PATH
    ? resolve(process.env.AIDOC_BRIDGE_PATH)
    : getBridgeDiscoveryPath();

  const authorized = (request: IncomingMessage) => {
    const provided = Buffer.from(request.headers.authorization ?? "");
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  };

  const clients = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://" + BRIDGE_HOST);
      if (url.pathname === BRIDGE_ROUTES.health && request.method === "GET") {
        send(response, 200, { ok: true });
        return;
      }
      if (!authorized(request)) throw new RequestError("本机桥接验证失败", 401);
      if (request.method === "GET" && url.pathname === BRIDGE_ROUTES.state) {
        send(response, 200, await handlers.state(url.searchParams.get("filePath") ?? ""));
        return;
      }
      if (request.method === "POST") {
        switch (url.pathname) {
          case BRIDGE_ROUTES.openSession:
            send(response, 200, await handlers.open(await body(request)));
            return;
          case BRIDGE_ROUTES.pushAi:
            send(response, 200, await handlers.push(await body(request)));
            return;
          case BRIDGE_ROUTES.submitHuman:
            send(response, 200, await handlers.submit(await body(request)));
            return;
        }
      }
      throw new RequestError("桥接接口不存在", 404);
    } catch (error) {
      const status = error instanceof RequestError ? error.status : 500;
      send(response, status, { ok: false, error: error instanceof Error ? error.message : "本机桥接请求失败" });
    }
  });

  server.on("upgrade", (request, socket, head) => {
    const [path, query] = request.url?.split("?", 2) ?? [];
    if (path !== BRIDGE_ROUTES.websocket || !authorized(request)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    clients.handleUpgrade(request, socket, head, (client) => {
      const waitId = new URLSearchParams(query).get("waitId");
      if (waitId) client.once("close", () => { void handlers.closeWait(waitId).catch(console.error); });
      client.on("error", () => client.terminate());
      client.on("message", (payload) => {
        try {
          if (JSON.parse(payload.toString())?.type === "ping") client.send(JSON.stringify({ type: "pong" }));
        } catch {
          client.close(1003, "Invalid JSON");
        }
      });
    });
  });

  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, BRIDGE_HOST, done);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本机桥接无法取得端口");
  const discovery: BridgeDiscoveryInfo = {
    port: address.port, pid: process.pid, token, updatedAt: new Date().toISOString(),
  };
  try {
    await writeDiscovery(discoveryPath, JSON.stringify(discovery) + "\n");
  } catch (error) {
    server.close();
    clients.close();
    throw error;
  }

  return {
    broadcast(event: BridgeWsEvent) {
      const message = JSON.stringify(event);
      for (const client of clients.clients) {
        if (client.readyState !== WebSocket.OPEN) continue;
        if (client.bufferedAmount > 8 * 1024 * 1024) client.terminate();
        else client.send(message);
      }
    },
    async close() {
      for (const client of clients.clients) client.terminate();
      clients.close();
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
      try {
        const existing = JSON.parse(await readFile(discoveryPath, "utf8"));
        if (existing.token === token) await rm(discoveryPath, { force: true });
      } catch (error) {
        if (!errno(error, "ENOENT")) throw error;
      }
    },
  };
}
