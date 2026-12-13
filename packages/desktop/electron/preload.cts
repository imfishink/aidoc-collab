import electron = require("electron");
const { contextBridge, ipcRenderer } = electron;
import type { DesktopApi, DesktopEvent } from "./api.js";

const api: DesktopApi = {
  current: () => ipcRenderer.invoke("document:current"),
  openFile: () => ipcRenderer.invoke("document:open-file"),
  saveDraft: (request) => ipcRenderer.invoke("document:save-draft", request),
  decide: (request) => ipcRenderer.invoke("document:decide", request),
  submit: (request) => ipcRenderer.invoke("document:submit", request),
  getBinding: (filePath) => ipcRenderer.invoke("t3:binding", filePath),
  saveBinding: (filePath, input) => ipcRenderer.invoke("t3:save-binding", filePath, input),
  onChange(listener) {
    const callback = (_event: Electron.IpcRendererEvent, payload: DesktopEvent) => listener(payload);
    ipcRenderer.on("document:changed", callback);
    return () => ipcRenderer.removeListener("document:changed", callback);
  },
};

contextBridge.exposeInMainWorld("aidoc", api);
