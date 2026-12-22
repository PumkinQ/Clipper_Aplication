"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("clipperDesktop", {
  isDesktop: true,
  platform: process.platform,
  pickVideoFile: () => ipcRenderer.invoke("clipper:pick-video"),
  openLogs: () => ipcRenderer.invoke("clipper:open-logs"),
  showLogsFolder: () => ipcRenderer.invoke("clipper:show-logs-folder"),
  getLogPath: () => ipcRenderer.invoke("clipper:get-log-path"),
  readLogs: () => ipcRenderer.invoke("clipper:read-logs"),
  getStartupState: () => ipcRenderer.invoke("clipper:get-startup-state"),
  openExternal: (url) => ipcRenderer.invoke("clipper:open-external", url),
  quit: () => ipcRenderer.invoke("clipper:quit"),
  onStartup: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("clipper:startup", listener);
    return () => ipcRenderer.removeListener("clipper:startup", listener);
  },
});
