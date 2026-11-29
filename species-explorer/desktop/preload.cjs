"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const CHANNEL = "taxonomy-correction-request";
const listeners = new Set();
const pending = [];

ipcRenderer.on(CHANNEL, (_event, payload) => {
  if (!listeners.size) {
    pending.push(payload);
    return;
  }
  for (const listener of listeners) listener(payload);
});

contextBridge.exposeInMainWorld("speciesExplorerDesktop", Object.freeze({
  onProgramUpdateProgress(callback) {
    if (typeof callback === "function") ipcRenderer.on("program-update-progress", (_event, progress) => callback(progress));
  },
  lightroomWorkflow(request) {
    return ipcRenderer.invoke("lightroom-catalog-workflow", request);
  },
  onTaxonomyCorrectionRequest(callback) {
    if (typeof callback !== "function") return () => {};
    listeners.add(callback);
    while (pending.length) callback(pending.shift());
    return () => listeners.delete(callback);
  },
}));
