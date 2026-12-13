import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { summarizeHumanSubmission } from "@aidoc-collab/shared";
import type {
  BridgeOpenSessionRequest, BridgePushAiRequest, BridgeSubmitHumanRequest, BridgeWsEvent, ReviewDocumentFile,
} from "@aidoc-collab/shared";
import type { DesktopSession, DraftRequest, ReviewDecision } from "./api.js";
import { startBridge } from "./bridge-service.js";
import { decide, documentPath, humanDraft, loadReview, pushAi, RequestError, requireRevision, saveReview } from "./store.js";

let window: BrowserWindow | null = null;
let current: DesktopSession | null = null;
let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
let operations: Promise<unknown> = Promise.resolve();
let quitting = false;
const sessions = new Map<string, { title?: string; waitId?: string }>();

const demo = process.argv.find((arg) => arg.startsWith("--demo="))?.split("=")[1]
  ?? (process.argv.includes("--demo") ? "ai" : undefined);

function queue<T>(task: () => Promise<T>): Promise<T> {
  const next = operations.then(task);
  operations = next.catch(() => undefined);
  return next;
}

function createWindow() {
  if (window && !window.isDestroyed()) return window;
  const browser = new BrowserWindow({
    title: "AI协作文档",
    width: 1440, height: 900, minWidth: 850, minHeight: 570,
    backgroundColor: "#18191C",
    autoHideMenuBar: true,
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  browser.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  browser.webContents.on("will-navigate", (event) => event.preventDefault());
  browser.on("closed", () => { if (window === browser) window = null; });
  void browser.loadFile(fileURLToPath(new URL("../../dist/index.html", import.meta.url)), {
    query: { ...(demo === "ai" || demo === "human" ? { demo } : {}), ...(process.platform === "darwin" ? { platform: "darwin" } : {}) },
  });
  window = browser;
  return browser;
}

function foreground() {
  const browser = createWindow();
  if (browser.isMinimized()) browser.restore();
  browser.show();
  app.focus({ steal: true });
  browser.focus();
}

function session(review: ReviewDocumentFile): DesktopSession {
  return { review, ...sessions.get(review.documentPath) };
}

function publish(review: ReviewDocumentFile, opened = false, local = false) {
  const next = session(review);
  if (opened || current?.review.documentPath === review.documentPath) {
    current = next;
    window?.webContents.send("document:changed", { session: current, opened, local });
  }
  bridge?.broadcast({ type: "state_updated", filePath: review.documentPath, review });
  return next;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new RequestError(field + " 须为字符串");
  return value;
}

async function openSession(request: BridgeOpenSessionRequest) {
  const filePath = await documentPath(request.filePath);
  const title = optionalString(request.title, "title");
  const waitId = optionalString(request.waitId, "waitId");
  const review = await loadReview(filePath);
  sessions.set(filePath, {
    ...(title ? { title } : {}),
    ...(waitId ? { waitId } : {}),
  });
  foreground();
  const event = { filePath, ...(waitId ? { waitId } : {}) };
  bridge?.broadcast({ type: "session_opened", ...event });
  publish(review, true);
  return { ok: true as const, ...event, review };
}

async function submitHuman(request: BridgeSubmitHumanRequest, updatedAt?: string) {
  const filePath = await documentPath(request.filePath);
  const providedWaitId = optionalString(request.waitId, "waitId");
  const note = optionalString(request.note, "note");
  const previous = await loadReview(filePath);
  if (updatedAt !== undefined) requireRevision(previous, updatedAt);
  const currentSession = sessions.get(filePath);
  const activeWaitId = currentSession?.waitId;
  if (providedWaitId && providedWaitId !== activeWaitId) {
    throw new RequestError("原 AI 会话已切换，请检查当前连接", 409);
  }
  const review = humanDraft(previous, request);
  const submission = summarizeHumanSubmission(review);
  await saveReview(review);
  if (currentSession) {
    delete currentSession.waitId;
    sessions.set(filePath, currentSession);
  }

  const data = { filePath, submission, ...(activeWaitId ? { waitId: activeWaitId } : {}), ...(note !== undefined ? { note } : {}) };
  const event: BridgeWsEvent = { type: "human_submitted", ...data };
  bridge?.broadcast(event);
  return { response: { ok: true as const, ...data }, session: publish(review, false, updatedAt !== undefined) };
}

function assertRenderer(event: Electron.IpcMainInvokeEvent) {
  if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new RequestError("IPC 请求来自未知窗口", 403);
  }
}

function registerIpc() {
  ipcMain.handle("document:current", (event) => {
    assertRenderer(event);
    return current;
  });
  ipcMain.handle("document:open-file", async (event) => {
    assertRenderer(event);
    if (!window) return null;
    const selection = await dialog.showOpenDialog(window, {
      properties: ["openFile"], filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    const selected = selection.filePaths[0];
    if (selection.canceled || !selected) return null;
    return queue(async () => {
      const filePath = await documentPath(selected);
      return publish(await loadReview(filePath), true, true);
    });
  });
  ipcMain.handle("document:save-draft", (event, request: DraftRequest) => {
    assertRenderer(event);
    return queue(async () => {
      const review = await loadReview(await documentPath(request.filePath));
      requireRevision(review, request.updatedAt);
      const draft = humanDraft(review, request);
      await saveReview(draft);
      return publish(draft, false, true);
    });
  });
  ipcMain.handle("document:decide", (event, request: ReviewDecision) => {
    assertRenderer(event);
    return queue(async () => {
      const review = await loadReview(await documentPath(request.filePath));
      return publish(await decide(review, request), false, true);
    });
  });
  ipcMain.handle("document:submit", (event, request: BridgeSubmitHumanRequest & { updatedAt: string }) => {
    assertRenderer(event);
    return queue(async () => (await submitHuman(request, request.updatedAt)).session);
  });
}

const userData = process.env.AIDOC_DESKTOP_USER_DATA;
if (userData) app.setPath("userData", resolve(userData));

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => foreground());
  app.on("activate", () => createWindow());
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
  app.on("before-quit", (event) => {
    if (!bridge || quitting) return;
    event.preventDefault();
    quitting = true;
    void operations.then(() => bridge?.close()).catch(console.error).finally(() => app.quit());
  });
  void app.whenReady().then(async () => {
    registerIpc();
    bridge = await startBridge({
      open: (request) => queue(() => openSession(request)),
      push: (request: BridgePushAiRequest) => queue(async () => {
        const { filePath, groups, items, summary } = request;
        const path = await documentPath(filePath);
        const review = await pushAi(await loadReview(path), { groups, items }, optionalString(summary, "summary"));
        publish(review);
        return { ok: true, review };
      }),
      state: (filePath) => queue(async () => ({ ok: true, review: await loadReview(await documentPath(filePath)) })),
      submit: (request) => queue(async () => (await submitHuman(request)).response),
    });
    createWindow();
  }).catch((error: unknown) => {
    dialog.showErrorBox("AI协作文档启动失败", error instanceof Error ? error.message : String(error));
    app.quit();
  });
}
