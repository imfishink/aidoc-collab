import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  BRIDGE_AUTH_SCHEME,
  BRIDGE_HOST,
  BRIDGE_ROUTES,
  electronSandboxArgs,
  getBridgeDiscoveryPath,
} from "@aidoc-collab/shared";
import type { BridgeDiscoveryInfo, BridgeHealthResponse, BridgeWsEvent } from "@aidoc-collab/shared";
import { humanSubmittedEvent } from "./schema.js";

type BridgeAddress = Pick<BridgeDiscoveryInfo, "port" | "token">;
type SubmissionEvent = Extract<BridgeWsEvent, { type: "human_submitted" }>;

const HEALTH_TIMEOUT_MS = 1_000;
const REQUEST_TIMEOUT_MS = 5_000;
const DESKTOP_STARTUP_MS = process.env.CI ? 45_000 : 15_000;

export class BridgeUnavailableError extends Error {
  constructor(readonly connectionRefused = false) {
    super("桌面桥接连接中断或请求超时。");
  }
}

function authHeaders(bridge: BridgeAddress) {
  return { Authorization: `${BRIDGE_AUTH_SCHEME} ${bridge.token}` };
}

export async function requestBridge<T extends { ok: true }>(
  bridge: BridgeAddress,
  route: string,
  signal: AbortSignal,
  body?: object,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`http://${BRIDGE_HOST}:${bridge.port}${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...authHeaders(bridge), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
  } catch (error) {
    signal.throwIfAborted();
    const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
    throw new BridgeUnavailableError(cause?.code === "ECONNREFUSED");
  }

  let data: { ok?: unknown; error?: unknown } | null;
  try {
    data = await response.json() as typeof data;
  } catch (error) {
    signal.throwIfAborted();
    if (!response.ok || error instanceof SyntaxError) {
      throw new Error(`桌面桥接返回了无效响应（HTTP ${response.status}）。`);
    }
    throw new BridgeUnavailableError();
  }
  if (!response.ok || data?.ok !== true) {
    throw new Error(typeof data?.error === "string" ? data.error : `桌面桥接请求失败（HTTP ${response.status}）。`);
  }
  return data as T;
}

export async function findLiveBridge(signal: AbortSignal): Promise<BridgeAddress | undefined> {
  try {
    const path = process.env.AIDOC_BRIDGE_PATH || getBridgeDiscoveryPath();
    const info = JSON.parse(await readFile(path, { encoding: "utf8", signal })) as Partial<BridgeDiscoveryInfo>;
    const { port, token } = info;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
        || typeof token !== "string" || !/^[\x21-\x7E]+$/.test(token)) return undefined;

    const bridge = { port, token };
    await requestBridge<BridgeHealthResponse>(bridge, BRIDGE_ROUTES.health, signal, undefined, HEALTH_TIMEOUT_MS);
    return bridge;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

let desktopStartup: Promise<BridgeAddress | undefined> | undefined;

export async function connectDesktop(signal: AbortSignal): Promise<BridgeAddress | undefined> {
  const bridge = await findLiveBridge(signal);
  if (bridge) return bridge;

  desktopStartup ??= launchDesktop().finally(() => { desktopStartup = undefined; });
  const scope = new AbortController();
  try {
    signal.throwIfAborted();
    return await Promise.race([
      desktopStartup,
      once(signal, "abort", { signal: scope.signal }).then((): never => { throw signal.reason; }),
    ]);
  } finally {
    scope.abort();
  }
}

async function launchDesktop(): Promise<BridgeAddress | undefined> {
  const options = { detached: true, stdio: "ignore", windowsHide: true } as const;
  const env = { ...process.env };
  // 当前会话只通过鉴权后的打开请求传递。
  delete env.T3CODE_THREAD_ID;
  const command = process.env.AIDOC_DESKTOP_LAUNCH_CMD;
  let child;
  if (command) {
    child = spawn(command, { ...options, shell: true, env });
  } else {
    const desktop = new URL("../../desktop/", import.meta.url);
    const requireDesktop = createRequire(new URL("package.json", desktop));
    try {
      const entry = requireDesktop("./package.json").main as string;
      const electron = requireDesktop("electron") as string;
      await Promise.all([access(new URL(entry, desktop)), access(new URL("dist/index.html", desktop))]);
      delete env.ELECTRON_RUN_AS_NODE;
      child = spawn(electron, [...electronSandboxArgs(), resolve(fileURLToPath(desktop))], { ...options, env });
    } catch {
      return undefined;
    }
  }
  const launchFailed = new AbortController();
  child.once("error", () => launchFailed.abort());
  child.once("exit", (code) => {
    if (code !== 0) launchFailed.abort();
  });
  child.unref();

  const signal = AbortSignal.any([AbortSignal.timeout(DESKTOP_STARTUP_MS), launchFailed.signal]);
  try {
    while (true) {
      const bridge = await findLiveBridge(signal);
      if (bridge) return bridge;
      await delay(150, undefined, { signal });
    }
  } catch (error) {
    if (signal.aborted) return undefined;
    throw error;
  }
}

export function watchSubmission(bridge: BridgeAddress, filePath: string, waitId: string, signal: AbortSignal) {
  const url = new URL(`ws://${BRIDGE_HOST}:${bridge.port}${BRIDGE_ROUTES.websocket}`);
  url.searchParams.set("waitId", waitId);
  const socket = new WebSocket(url, {
    headers: authHeaders(bridge),
    handshakeTimeout: REQUEST_TIMEOUT_MS,
  });
  const ready = once(socket, "open", { signal });
  const event = new Promise<SubmissionEvent | undefined>((resolve) => {
    socket.on("message", (raw, isBinary) => {
      if (isBinary) return;
      let message: unknown;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (typeof message !== "object" || message === null
          || !("type" in message && message.type === "human_submitted"
            && "filePath" in message && message.filePath === filePath
            && "waitId" in message && message.waitId === waitId)) return;

      const parsed = humanSubmittedEvent.safeParse(message);
      if (parsed.success) resolve(parsed.data as SubmissionEvent);
    });
    socket.on("error", () => resolve(undefined));
    socket.once("close", () => resolve(undefined));
  });
  return { ready, event, close: () => socket.close() };
}
