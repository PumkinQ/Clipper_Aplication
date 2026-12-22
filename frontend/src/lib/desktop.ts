// Bridge exposed by the Electron preload script (desktop/preload.js).
// In a regular browser these APIs are simply unavailable.

export interface ClipperDesktopBridge {
  isDesktop: true;
  platform: string;
  /** Opens the native file picker and resolves to the selected path (or null). */
  pickVideoFile(): Promise<string | null>;
  /** Opens the backend log file in the default viewer and resolves to its path. */
  openLogs(): Promise<string>;
  /** Reveals the log file in the OS file manager. */
  showLogsFolder(): Promise<string>;
  getLogPath(): Promise<string>;
  openExternal(url: string): Promise<void>;
  quit(): Promise<void>;
}

export function getDesktopBridge(): ClipperDesktopBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { clipperDesktop?: ClipperDesktopBridge }).clipperDesktop;
  return bridge && bridge.isDesktop ? bridge : null;
}
