import { app, BrowserWindow, dialog, ipcMain, nativeTheme } from "electron";
import { watchFile, unwatchFile } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BridgeOpenSessionRequest, BridgeOpenSessionResponse, BridgePushAiRequest, BridgeSubmitHumanRequest,
  BridgeWsEvent, ReviewDocumentFile, TrustedThreadBinding,
} from "@aidoc-collab/shared";
import type { BindingEvent, BindingInput, DesktopEvent, DesktopSession, DraftRequest, ReviewDecision } from "./api.js";
import { startBridge } from "./bridge-service.js";
import { watchInbox } from "./inbox-watcher.js";
import {
  decide, documentPath, humanDraft, loadReviewForEdit, pushAi, readReviewReadOnly, RequestError,
  requireRevision, saveReview, submitHuman as persistSubmission,
} from "./store.js";
import { detectT3Cli, getBinding, notifyT3, saveBinding } from "./t3-adapter.js";
import { getPreferencesPath, getThemeOverride, isTheme, readThemePreference, themeBackground, writeThemePreference } from "./theme.js";
import type { Theme } from "./theme.js";

let window: BrowserWindow | null = null;
let current: DesktopSession | null = null;
let bridge: Awaited<ReturnType<typeof startBridge>> | undefined;
let operations: Promise<unknown> = Promise.resolve();
let quitting = false;
let inbox: ReturnType<typeof watchInbox> | undefined;
let inboxConflicts = 0;
let inboxQueued = 0;
const deliveries = new Set<Promise<unknown>>();
const sessions = new Map<string, { title?: string; waitId?: string }>();

const headless = process.env.AIDOC_HEADLESS === "1";
const demo = process.argv.find((arg) => arg.startsWith("--demo="))?.split("=")[1]
  ?? (process.argv.includes("--demo") ? "ai" : undefined);
const themeOverride = getThemeOverride(process.argv);
const preferencesPath = getPreferencesPath();
let theme: Theme = "dark";

function queue<T>(task: () => Promise<T>): Promise<T> {
  if (quitting) return Promise.reject(new RequestError("应用正在退出", 503));
  const next = operations.then(task);
  operations = next.catch(() => undefined);
  return next;
}

function createWindow() {
  if (window && !window.isDestroyed()) return window;
  const browser = new BrowserWindow({
    title: "AI协作文档",
    width: 1440, height: 900, minWidth: 850, minHeight: 570,
    backgroundColor: themeBackground[theme],
    autoHideMenuBar: true,
    show: !headless,
    paintWhenInitiallyHidden: true,
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: !headless,
    },
  });
  browser.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  browser.webContents.on("will-navigate", (event) => event.preventDefault());
  browser.on("closed", () => { if (window === browser) window = null; });
  void browser.loadFile(fileURLToPath(new URL("../../dist/index.html", import.meta.url)), {
    query: {
      ...(demo === "ai" || demo === "human" ? { demo } : {}),
      ...(themeOverride ? { themePreview: "1" } : {}),
      ...(process.platform === "darwin" ? { platform: "darwin" } : {}),
    },
  });
  window = browser;
  return browser;
}

function foreground() {
  if (quitting) return;
  const browser = createWindow();
  if (headless) return;
  if (browser.isMinimized()) browser.restore();
  browser.show();
  app.focus({ steal: true });
  browser.focus();
}

function session(review: ReviewDocumentFile): DesktopSession {
  const sameDocument = current?.review.documentPath === review.documentPath;
  return {
    review, ...sessions.get(review.documentPath),
    ...(sameDocument && inboxConflicts ? { inboxConflicts } : {}),
    ...(sameDocument && inboxQueued ? { inboxQueued } : {}),
  };
}

function publish(review: ReviewDocumentFile, event: Partial<Omit<DesktopEvent, "session">> = {}) {
  const { opened = false, ...details } = event;
  if (opened && current?.review.documentPath !== review.documentPath) {
    inbox?.stop();
    inboxConflicts = 0;
    inboxQueued = 0;
    inbox = watchInbox(review.documentPath, {
      queue,
      onScan(filePath, { conflicts, queued, review: updated }) {
        if (current?.review.documentPath !== filePath) return;
        const changed = conflicts !== inboxConflicts || queued !== inboxQueued;
        inboxConflicts = conflicts;
        inboxQueued = queued;
        if (updated) publish(updated);
        else if (changed) {
          current = session(current.review);
          window?.webContents.send("document:changed", { session: current, opened: false });
        }
      },
      onError: (error) => console.error("读取审阅收件箱失败", error),
    });
  }
  const next = session(review);
  if (opened || current?.review.documentPath === review.documentPath) {
    current = next;
    window?.webContents.send("document:changed", { session: current, opened, ...details });
  }
  bridge?.broadcast({ type: "state_updated", filePath: review.documentPath, review });
  return next;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new RequestError(field + " 须为字符串");
  return value;
}

function publishBinding(filePath: string, binding: TrustedThreadBinding | null) {
  window?.webContents.send("t3:binding-changed", { filePath, binding } satisfies BindingEvent);
}

// 此入口只由通过 Bearer 鉴权的桥接调用。收件箱走独立的建议消费流程。
async function openSession(request: BridgeOpenSessionRequest): Promise<BridgeOpenSessionResponse> {
  const filePath = await documentPath(request.filePath);
  const title = optionalString(request.title, "title");
  const waitId = optionalString(request.waitId, "waitId");
  const threadId = optionalString(request.t3ThreadId, "t3ThreadId")?.trim();
  const threadTitle = optionalString(request.t3ThreadTitle, "t3ThreadTitle");
  const review = await loadReviewForEdit(filePath);
  const binding = threadId
    ? await saveBinding(filePath, { threadId, enabled: true, ...(threadTitle === undefined ? {} : { threadTitle }) })
    : await getBinding(filePath).catch((error: unknown) => {
      console.error("读取 T3 绑定失败", error);
      return undefined;
    });
  sessions.set(filePath, {
    ...(title ? { title } : {}),
    ...(waitId ? { waitId } : {}),
  });
  foreground();
  const event = { filePath, ...(waitId ? { waitId } : {}) };
  bridge?.broadcast({ type: "session_opened", ...event });
  publish(review, { opened: true });
  if (threadId && binding) publishBinding(filePath, binding);
  return { ok: true, ...event, review, t3Bound: binding === undefined ? null : binding?.enabled === true };
}

async function submitHuman(request: BridgeSubmitHumanRequest, updatedAt?: string) {
  const filePath = await documentPath(request.filePath);
  const providedWaitId = optionalString(request.waitId, "waitId");
  const note = optionalString(request.note, "note");
  const previous = await loadReviewForEdit(filePath);
  if (updatedAt !== undefined) requireRevision(previous, updatedAt);
  const currentSession = sessions.get(filePath);
  const activeWaitId = currentSession?.waitId;
  if (providedWaitId && providedWaitId !== activeWaitId) {
    throw new RequestError("原 AI 会话已切换，请检查当前连接", 409);
  }
  const { review, record, outboxPath } = await persistSubmission(previous, request, note);
  if (currentSession) {
    delete currentSession.waitId;
    sessions.set(filePath, currentSession);
  }

  const data = { filePath, submission: record.submission, ...(activeWaitId ? { waitId: activeWaitId } : {}), ...(note !== undefined ? { note } : {}) };
  const event: BridgeWsEvent = { type: "human_submitted", ...data };
  bridge?.broadcast(event);
  publish(review, { submitted: updatedAt !== undefined });
  if (current?.review.documentPath === filePath) inbox?.schedule();
  return { response: { ok: true as const, ...data }, record, outboxPath };
}

function assertRenderer(event: Electron.IpcMainInvokeEvent) {
  if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new RequestError("IPC 请求来自未知窗口", 403);
  }
}

function requireCurrentDocument(path: unknown) {
  if (!current || path !== current.review.documentPath) throw new RequestError("请先打开要绑定的文档", 409);
  return current.review.documentPath;
}

function registerIpc() {
  ipcMain.handle("theme:set", (event, value: unknown) => {
    assertRenderer(event);
    if (!isTheme(value)) throw new RequestError("主题须为 light 或 dark");
    return queue(async () => {
      theme = value;
      nativeTheme.themeSource = theme;
      window?.setBackgroundColor(themeBackground[theme]);
      if (themeOverride) return;
      try {
        await writeThemePreference(preferencesPath, theme);
      } catch (error) {
        console.error("写入主题偏好失败", error);
        throw new RequestError("主题已切换，本机偏好保存失败", 500);
      }
    });
  });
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
      return publish(await loadReviewForEdit(filePath), { opened: true });
    });
  });
  ipcMain.handle("document:save-draft", (event, request: DraftRequest) => {
    assertRenderer(event);
    return queue(async () => {
      const review = await loadReviewForEdit(await documentPath(request.filePath));
      requireRevision(review, request.updatedAt);
      const draft = humanDraft(review, request);
      await saveReview(draft);
      if (current?.review.documentPath === draft.documentPath && review.pendingRejections?.length && !draft.pendingRejections?.length) {
        inbox?.schedule();
      }
      return publish(draft, { local: true });
    });
  });
  ipcMain.handle("document:decide", (event, request: ReviewDecision) => {
    assertRenderer(event);
    return queue(async () => {
      const review = await loadReviewForEdit(await documentPath(request.filePath));
      const next = publish(await decide(review, request), { local: true });
      if (current?.review.documentPath === review.documentPath) inbox?.schedule();
      return next;
    });
  });
  ipcMain.handle("document:submit", async (event, request: BridgeSubmitHumanRequest & { updatedAt: string }) => {
    assertRenderer(event);
    requireCurrentDocument(request.filePath);
    if (typeof request.updatedAt !== "string") throw new RequestError("提交缺少审阅版本");
    const delivery = queue(() => submitHuman(request, request.updatedAt)).then(async ({ record, outboxPath }) =>
      ({ submissionId: record.submissionId, outboxPath, delivery: await notifyT3(record, outboxPath) }));
    deliveries.add(delivery);
    try { return await delivery; }
    finally { deliveries.delete(delivery); }
  });
  ipcMain.handle("t3:binding", async (event, path: string) => {
    assertRenderer(event);
    const filePath = requireCurrentDocument(path);
    const [binding, cli] = await Promise.all([getBinding(filePath), detectT3Cli()]);
    return { binding, cliAvailable: cli !== null };
  });
  ipcMain.handle("t3:save-binding", (event, path: string, input: BindingInput | null) => {
    assertRenderer(event);
    return queue(async () => {
      const filePath = requireCurrentDocument(path);
      const binding = await saveBinding(filePath, input);
      publishBinding(filePath, binding);
      return binding;
    });
  });
}

const userData = process.env.AIDOC_DESKTOP_USER_DATA;
if (userData) app.setPath("userData", resolve(userData));

if (!app.requestSingleInstanceLock()) app.quit();
else {
  process.on("SIGTERM", () => app.quit());
  // Windows 的 Node 信号会强制终止进程，静默 E2E 用独立标记走正常退出流程。
  const stopFile = headless && process.env.AIDOC_HEADLESS_STOP_FILE;
  if (stopFile) {
    watchFile(stopFile, { interval: 100, persistent: false }, (info) => {
      if (info.isFile()) app.quit();
    });
    app.once("will-quit", () => unwatchFile(stopFile));
  }
  app.on("second-instance", () => { if (bridge) foreground(); });
  app.on("activate", () => { if (bridge && !quitting) createWindow(); });
  app.on("window-all-closed", () => app.quit());
  app.on("will-quit", (event) => {
    if (!bridge || quitting) return;
    event.preventDefault();
    quitting = true;
    inbox?.stop();
    void Promise.allSettled([operations, ...deliveries])
      .then(() => bridge?.close()).catch(console.error).finally(() => app.quit());
  });
  void app.whenReady().then(async () => {
    if (headless && process.platform === "darwin") app.dock?.hide();
    theme = themeOverride ?? await readThemePreference(preferencesPath);
    nativeTheme.themeSource = theme;
    registerIpc();
    bridge = await startBridge({
      open: (request) => queue(() => openSession(request)),
      closeWait: async (waitId) => {
        if (quitting) return;
        await queue(async () => {
          for (const [filePath, opened] of sessions) {
            if (opened.waitId !== waitId) continue;
            delete opened.waitId;
            if (current?.review.documentPath === filePath) {
              current = session(current.review);
              window?.webContents.send("document:changed", { session: current, opened: false });
            }
            break;
          }
        });
      },
      push: (request: BridgePushAiRequest) => queue(async () => {
        const { filePath, groups, items, summary, requestId } = request;
        const path = await documentPath(filePath);
        const { review, applied } = await pushAi(path, { groups, items }, optionalString(summary, "summary"), requestId);
        if (applied) publish(review);
        return { ok: true, review };
      }),
      state: (filePath) => queue(async () => ({ ok: true, review: await readReviewReadOnly(await documentPath(filePath)) })),
      submit: (request) => queue(async () => (await submitHuman(request)).response),
    });
    createWindow();
  }).catch((error: unknown) => {
    if (headless) {
      console.error("AI协作文档启动失败", error);
      app.exit(1);
      return;
    }
    dialog.showErrorBox("AI协作文档启动失败", error instanceof Error ? error.message : String(error));
    app.quit();
  });
}
