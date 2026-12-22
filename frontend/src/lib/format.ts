// Formatting + small math helpers.

export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`;
}

/** "1:02:03" style clock (used for long durations, timeline, players). */
export function formatClock(seconds: number, precise = false): string {
  const total = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const secStr = precise ? pad2(Math.floor(secs)) + `.${Math.floor((secs % 1) * 10)}` : pad2(Math.floor(secs));
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${secStr}`;
  }
  return `${minutes}:${secStr}`;
}

/** Compact duration label like "45.2s" or "12:05". */
export function formatDuration(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  if (total < 60) {
    return `${total.toFixed(1)}s`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = Math.floor(total % 60);
  if (hours > 0) {
    return `${hours}h ${pad2(minutes)}m`;
  }
  return `${minutes}:${pad2(secs)}`;
}

/** Input-friendly seconds value, e.g. "01:23.4" or "83.4". */
export function formatTimeInput(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(Math.floor(secs))}.${Math.floor((secs % 1) * 10)}`;
  }
  return `${pad2(minutes)}:${pad2(Math.floor(secs))}.${Math.floor((secs % 1) * 10)}`;
}

/** Parse "83.4", "1:23.4" or "1:02:03" into seconds. Returns null when invalid. */
export function parseTimeInput(value: string): number | null {
  const text = value.trim().replace(",", ".");
  if (!text) return null;
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(text)) return null;
  const parts = text.split(":");
  const nums = parts.map((part) => Number(part));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  let seconds = 0;
  for (const num of nums) {
    seconds = seconds * 60 + num;
  }
  return seconds;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** index;
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Something went wrong";
}

export function pluralize(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : plural || `${singular}s`}`;
}
