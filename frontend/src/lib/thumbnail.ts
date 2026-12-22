// Hybrid Thumbnail Generator: shared types helpers, defaults and the canvas
// rendering engine used by both the live editor and the clean PNG export.

import type {
  ThumbnailAspect,
  ThumbnailGraphicLayer,
  ThumbnailGraphicType,
  ThumbnailLocalSettings,
  ThumbnailMode,
  ThumbnailSpec,
  ThumbnailSubjectSettings,
  ThumbnailTextLayer,
} from "./types";

export const THUMBNAIL_DIMENSIONS: Record<
  ThumbnailAspect,
  { width: number; height: number; label: string; shortLabel: string; orientation: string }
> = {
  youtube: {
    width: 1280,
    height: 720,
    label: "YouTube Thumbnail (1280×720 — 16:9)",
    shortLabel: "YouTube 16:9",
    orientation: "16:9 landscape (1280x720)",
  },
  shorts: {
    width: 1080,
    height: 1920,
    label: "Shorts / Reels Cover (1080×1920 — 9:16)",
    shortLabel: "Shorts 9:16",
    orientation: "9:16 vertical (1080x1920)",
  },
};

export const THUMBNAIL_ASPECT_OPTIONS: Array<{ value: ThumbnailAspect; label: string; title: string }> = [
  { value: "youtube", label: THUMBNAIL_DIMENSIONS.youtube.label, title: "1280×720 — classic YouTube thumbnail" },
  { value: "shorts", label: THUMBNAIL_DIMENSIONS.shorts.label, title: "1080×1920 — Shorts / Reels / TikTok cover" },
];

export const DEFAULT_LOCAL_SETTINGS: ThumbnailLocalSettings = {
  brightness: 1.08,
  contrast: 1.12,
  saturation: 1.1,
  vignette: 22,
  blur: 0,
};

export const DEFAULT_SUBJECT_SETTINGS: ThumbnailSubjectSettings = {
  enabled: false,
  asset: null,
  url: null,
  x: 0.74,
  y: 0.62,
  scale: 0.62,
  rotation: 0,
  flipX: false,
  outlineColor: "#FFFFFF",
  outlineWidth: 9,
  glowColor: "#8B5CF6",
  glowSize: 16,
  shadowBlur: 16,
  shadowOffsetX: 8,
  shadowOffsetY: 12,
};

let idCounter = 0;
export function nextThumbnailId(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter}`;
}

export function createTextLayer(overrides: Partial<ThumbnailTextLayer> = {}): ThumbnailTextLayer {
  return {
    id: nextThumbnailId("text"),
    kind: "text",
    name: "Text",
    text: "NEW TEXT",
    x: 0.5,
    y: 0.5,
    rotation: 0,
    fontFamily: "Impact",
    fontSize: 84,
    bold: true,
    italic: false,
    uppercase: true,
    fillType: "solid",
    fillColor: "#FFFFFF",
    gradientFrom: "#FFE45C",
    gradientTo: "#FF7A18",
    strokeColor: "#000000",
    strokeWidth: 8,
    shadowColor: "#000000",
    shadowBlur: 14,
    shadowOffsetX: 0,
    shadowOffsetY: 8,
    highlightEnabled: false,
    highlightColor: "#FFD400",
    highlightPadding: 16,
    lineHeight: 1.02,
    opacity: 1,
    ...overrides,
  };
}

export function createGraphicLayer(
  type: ThumbnailGraphicType,
  overrides: Partial<ThumbnailGraphicLayer> = {},
): ThumbnailGraphicLayer {
  const base: ThumbnailGraphicLayer = {
    id: nextThumbnailId("graphic"),
    kind: "graphic",
    name: type === "arrow" ? "Arrow" : type === "circle" ? "Circle highlight" : "Badge",
    type,
    label: type === "badge" ? "LIVE" : "",
    x: 0.5,
    y: 0.5,
    rotation: type === "arrow" ? -12 : type === "badge" ? -4 : 0,
    width: type === "arrow" ? 300 : type === "circle" ? 340 : 240,
    height: type === "arrow" ? 130 : type === "circle" ? 230 : 88,
    fillColor: type === "badge" ? "#EF4444" : type === "arrow" ? "#FACC15" : "#FACC15",
    strokeColor: "#111111",
    strokeWidth: type === "badge" ? 5 : type === "arrow" ? 4 : 9,
    opacity: 1,
  };
  return { ...base, ...overrides };
}

export function createDefaultThumbnailSpec(aspect: ThumbnailAspect = "youtube"): ThumbnailSpec {
  const title = createTextLayer({
    id: "title_main",
    name: "Hook title",
    text: "BIG HOOK TITLE",
    x: 0.5,
    y: aspect === "shorts" ? 0.2 : 0.25,
    fontFamily: "Impact",
    fontSize: 112,
    strokeWidth: 10,
    shadowBlur: 18,
    shadowOffsetY: 10,
  });
  const subtitle = createTextLayer({
    id: "subtitle_badge",
    name: "Subtitle badge",
    text: "WATCH THIS",
    x: 0.5,
    y: aspect === "shorts" ? 0.82 : 0.83,
    fontFamily: "Arial Black",
    fontSize: 44,
    fillColor: "#111111",
    strokeColor: "#FFFFFF",
    strokeWidth: 3,
    shadowBlur: 12,
    shadowOffsetY: 6,
    highlightEnabled: true,
    highlightColor: "#FFD400",
    highlightPadding: 20,
  });
  return {
    aspect,
    mode: "local",
    base: { asset: null, url: null, zoom: 1, offsetX: 0, offsetY: 0 },
    local: { ...DEFAULT_LOCAL_SETTINGS },
    subject: { ...DEFAULT_SUBJECT_SETTINGS },
    layers: [title, subtitle],
    prompt: "",
  };
}

export function createPresetSpec(spec: ThumbnailSpec): ThumbnailSpec {
  return {
    ...spec,
    base: { ...spec.base, asset: null, url: null },
    subject: { ...spec.subject, asset: null, url: null },
  };
}

export function mergePresetSpec(spec: ThumbnailSpec, current: ThumbnailSpec): ThumbnailSpec {
  const fallback = createDefaultThumbnailSpec(spec?.aspect === "shorts" ? "shorts" : "youtube");
  const layers = Array.isArray(spec?.layers) && spec.layers.length ? spec.layers : fallback.layers;
  return {
    ...fallback,
    ...spec,
    base: {
      ...fallback.base,
      ...(spec?.base || {}),
      asset: current.base.asset,
      url: current.base.url,
    },
    local: { ...fallback.local, ...(spec?.local || {}) },
    subject: {
      ...fallback.subject,
      ...(spec?.subject || {}),
      asset: current.subject.asset,
      url: current.subject.url,
    },
    layers,
  };
}

// -------------------------------------------------------------------- colour
export function normalizeHex(value: string, fallback = "#FFFFFF"): string {
  const raw = (value || "").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw
      .split("")
      .map((ch) => ch + ch)
      .join("")
      .toUpperCase()}`;
  }
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toUpperCase()}`;
  return fallback;
}

export function hexToRgba(hex: string, alpha: number): string {
  const normalized = normalizeHex(hex, "#FFFFFF").slice(1);
  const r = parseInt(normalized.slice(0, 2), 16);
  const g = parseInt(normalized.slice(2, 4), 16);
  const b = parseInt(normalized.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

export function readableTextColor(hex: string): string {
  const normalized = normalizeHex(hex, "#EF4444").slice(1);
  const r = parseInt(normalized.slice(0, 2), 16) / 255;
  const g = parseInt(normalized.slice(2, 4), 16) / 255;
  const b = parseInt(normalized.slice(4, 6), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.62 ? "#111111" : "#FFFFFF";
}

export function escapeFontFamily(family: string): string {
  return (family || "Impact").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function fontString(family: string, px: number, bold: boolean, italic: boolean): string {
  const style = italic ? "italic " : "";
  const weight = bold ? "700 " : "400 ";
  const safe = escapeFontFamily(family);
  return `${style}${weight}${px}px "${safe}", "Arial Black", Impact, "Helvetica Neue", Arial, sans-serif`;
}

// ------------------------------------------------------------------ geometry
export interface LayerBounds {
  cx: number;
  cy: number;
  w: number;
  h: number;
  rotation: number;
}

export interface TextMetricsInfo {
  lines: string[];
  fontPx: number;
  lineH: number;
  maxW: number;
  textH: number;
  boxW: number;
  boxH: number;
}

export function measureTextLayer(
  ctx: CanvasRenderingContext2D,
  layer: ThumbnailTextLayer,
  canvasWidth: number,
): TextMetricsInfo {
  const scale = canvasWidth / 1280;
  const fontPx = Math.max(4, layer.fontSize * scale);
  ctx.save();
  ctx.font = fontString(layer.fontFamily, fontPx, layer.bold, layer.italic);
  const text = layer.uppercase ? (layer.text || "").toUpperCase() : layer.text || "";
  const rawLines = text.split("\n");
  const lines = rawLines.length ? rawLines : [""];
  const widths = lines.map((line) => ctx.measureText(line || " ").width);
  ctx.restore();
  const maxW = Math.max(1, ...widths);
  const lineH = fontPx * Math.max(0.7, layer.lineHeight || 1);
  const textH = Math.max(lineH, lines.length * lineH);
  const padX = (layer.highlightEnabled ? layer.highlightPadding * scale : 0) + layer.strokeWidth * scale;
  const padY = (layer.highlightEnabled ? layer.highlightPadding * scale : 0) + layer.strokeWidth * scale;
  return {
    lines,
    fontPx,
    lineH,
    maxW,
    textH,
    boxW: maxW + padX * 2,
    boxH: textH + padY * 2,
  };
}

export function getLayerBounds(
  ctx: CanvasRenderingContext2D,
  layer: ThumbnailTextLayer | ThumbnailGraphicLayer,
  canvasWidth: number,
  canvasHeight: number,
): LayerBounds {
  const scale = canvasWidth / 1280;
  if (layer.kind === "text") {
    const metrics = measureTextLayer(ctx, layer, canvasWidth);
    return {
      cx: layer.x * canvasWidth,
      cy: layer.y * canvasHeight,
      w: metrics.boxW,
      h: metrics.boxH,
      rotation: layer.rotation || 0,
    };
  }
  return {
    cx: layer.x * canvasWidth,
    cy: layer.y * canvasHeight,
    w: layer.width * scale,
    h: layer.height * scale,
    rotation: layer.rotation || 0,
  };
}

export function getSubjectBounds(
  subject: ThumbnailSubjectSettings,
  canvasWidth: number,
  canvasHeight: number,
  image: HTMLImageElement | null,
): LayerBounds | null {
  if (!subject.enabled || !subject.url) return null;
  const ratio =
    image && image.naturalWidth > 0 && image.naturalHeight > 0
      ? image.naturalWidth / image.naturalHeight
      : 0.8;
  const h = Math.max(12, subject.scale * canvasHeight);
  const w = h * ratio;
  return {
    cx: subject.x * canvasWidth,
    cy: subject.y * canvasHeight,
    w,
    h,
    rotation: subject.rotation || 0,
  };
}

export function handlePoint(bounds: LayerBounds): { x: number; y: number } {
  const rad = ((bounds.rotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const lx = bounds.w / 2;
  const ly = bounds.h / 2;
  return {
    x: bounds.cx + lx * cos - ly * sin,
    y: bounds.cy + lx * sin + ly * cos,
  };
}

export function toLocalPoint(bounds: LayerBounds, x: number, y: number): { x: number; y: number } {
  const rad = (-(bounds.rotation || 0) * Math.PI) / 180;
  const dx = x - bounds.cx;
  const dy = y - bounds.cy;
  return {
    x: dx * Math.cos(rad) - dy * Math.sin(rad),
    y: dx * Math.sin(rad) + dy * Math.cos(rad),
  };
}

export function pointInBounds(bounds: LayerBounds, x: number, y: number, pad = 0): boolean {
  const local = toLocalPoint(bounds, x, y);
  return Math.abs(local.x) <= bounds.w / 2 + pad && Math.abs(local.y) <= bounds.h / 2 + pad;
}

// ----------------------------------------------------------------- rendering
function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, Math.abs(w) / 2, Math.abs(h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

const silhouetteCache = new Map<string, HTMLCanvasElement>();

function getSilhouette(
  image: HTMLImageElement,
  width: number,
  height: number,
  color: string,
): HTMLCanvasElement {
  const key = `${image.src}|${color}|${Math.round(width)}x${Math.round(height)}`;
  const cached = silhouetteCache.get(key);
  if (cached) return cached;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(width));
  canvas.height = Math.max(1, Math.ceil(height));
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = normalizeHex(color, "#FFFFFF");
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  if (silhouetteCache.size > 72) {
    const firstKey = silhouetteCache.keys().next().value;
    if (firstKey) silhouetteCache.delete(firstKey);
  }
  silhouetteCache.set(key, canvas);
  return canvas;
}

export function drawSubject(
  ctx: CanvasRenderingContext2D,
  subject: ThumbnailSubjectSettings,
  image: HTMLImageElement | null,
  width: number,
  height: number,
): void {
  if (!subject.enabled || !image || !image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) {
    return;
  }
  const scale = width / 1280;
  const imgH = Math.max(12, subject.scale * height);
  const ratio = image.naturalWidth / image.naturalHeight || 0.8;
  const imgW = imgH * ratio;
  const outlinePx = Math.max(0, subject.outlineWidth * scale);
  const glowPx = Math.max(0, subject.glowSize * scale);
  const shadowBlur = Math.max(0, subject.shadowBlur * scale);
  const offX = (subject.shadowOffsetX || 0) * scale;
  const offY = (subject.shadowOffsetY || 0) * scale;

  ctx.save();
  ctx.translate(subject.x * width, subject.y * height);
  ctx.rotate(((subject.rotation || 0) * Math.PI) / 180);
  ctx.scale(subject.flipX ? -1 : 1, 1);

  if (shadowBlur > 0 || offX !== 0 || offY !== 0) {
    const shadowSil = getSilhouette(image, imgW, imgH, "#000000");
    ctx.save();
    ctx.globalAlpha = 0.58;
    ctx.filter = `blur(${Math.max(1, shadowBlur)}px)`;
    ctx.drawImage(shadowSil, -imgW / 2 + offX, -imgH / 2 + offY, imgW, imgH);
    ctx.restore();
  }

  if (glowPx > 0) {
    const glowSil = getSilhouette(image, imgW, imgH, subject.glowColor || "#8B5CF6");
    ctx.save();
    ctx.filter = `blur(${Math.max(1, glowPx)}px)`;
    ctx.globalAlpha = 0.9;
    ctx.drawImage(glowSil, -imgW / 2, -imgH / 2, imgW, imgH);
    ctx.globalAlpha = 0.65;
    ctx.drawImage(glowSil, -imgW / 2, -imgH / 2, imgW, imgH);
    ctx.restore();
  }

  if (outlinePx > 0) {
    const outlineSil = getSilhouette(image, imgW, imgH, subject.outlineColor || "#FFFFFF");
    const steps = Math.max(14, Math.min(48, Math.ceil(outlinePx * 1.5)));
    for (let i = 0; i < steps; i += 1) {
      const angle = (i / steps) * Math.PI * 2;
      ctx.drawImage(
        outlineSil,
        -imgW / 2 + Math.cos(angle) * outlinePx,
        -imgH / 2 + Math.sin(angle) * outlinePx,
        imgW,
        imgH,
      );
    }
    ctx.drawImage(outlineSil, -imgW / 2, -imgH / 2, imgW, imgH);
  }

  ctx.drawImage(image, -imgW / 2, -imgH / 2, imgW, imgH);
  ctx.restore();
}

export function drawTextLayer(
  ctx: CanvasRenderingContext2D,
  layer: ThumbnailTextLayer,
  width: number,
  height: number,
): void {
  const scale = width / 1280;
  const metrics = measureTextLayer(ctx, layer, width);
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity ?? 1));
  ctx.translate(layer.x * width, layer.y * height);
  ctx.rotate(((layer.rotation || 0) * Math.PI) / 180);

  if (layer.highlightEnabled) {
    const pad = layer.highlightPadding * scale;
    const bw = metrics.maxW + pad * 2;
    const bh = metrics.textH + pad * 2;
    ctx.save();
    ctx.shadowColor = layer.shadowColor || "#000000";
    ctx.shadowBlur = Math.max(0, layer.shadowBlur) * scale;
    ctx.shadowOffsetX = (layer.shadowOffsetX || 0) * scale;
    ctx.shadowOffsetY = (layer.shadowOffsetY || 0) * scale;
    ctx.fillStyle = layer.highlightColor || "#FFD400";
    roundedRectPath(ctx, -bw / 2, -bh / 2, bw, bh, Math.min(22 * scale, bh * 0.24));
    ctx.fill();
    ctx.restore();
  }

  ctx.font = fontString(layer.fontFamily, metrics.fontPx, layer.bold, layer.italic);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.miterLimit = 2;
  const strokeLine = Math.max(0, layer.strokeWidth) * scale * 2;

  let fillStyle: string | CanvasGradient = layer.fillColor || "#FFFFFF";
  if (layer.fillType === "gradient") {
    const gradient = ctx.createLinearGradient(0, -metrics.textH / 2, 0, metrics.textH / 2);
    gradient.addColorStop(0, layer.gradientFrom || "#FFE45C");
    gradient.addColorStop(1, layer.gradientTo || "#FF7A18");
    fillStyle = gradient;
  }

  const hasShadow =
    layer.shadowBlur > 0 || (layer.shadowOffsetX || 0) !== 0 || (layer.shadowOffsetY || 0) !== 0;
  ctx.shadowColor = layer.shadowColor || "#000000";
  ctx.shadowBlur = hasShadow ? Math.max(0, layer.shadowBlur) * scale : 0;
  ctx.shadowOffsetX = hasShadow ? (layer.shadowOffsetX || 0) * scale : 0;
  ctx.shadowOffsetY = hasShadow ? (layer.shadowOffsetY || 0) * scale : 0;

  metrics.lines.forEach((line, index) => {
    const y = (index - (metrics.lines.length - 1) / 2) * metrics.lineH;
    if (strokeLine > 0) {
      ctx.strokeStyle = layer.strokeColor || "#000000";
      ctx.lineWidth = strokeLine;
      ctx.strokeText(line, 0, y);
    }
    ctx.fillStyle = fillStyle;
    ctx.fillText(line, 0, y);
  });
  ctx.restore();
}

export function drawGraphicLayer(
  ctx: CanvasRenderingContext2D,
  layer: ThumbnailGraphicLayer,
  width: number,
  height: number,
): void {
  const scale = width / 1280;
  const w = Math.max(8, layer.width * scale);
  const h = Math.max(8, layer.height * scale);
  const stroke = Math.max(0, layer.strokeWidth * scale);
  const opacity = Math.max(0, Math.min(1, layer.opacity ?? 1));
  ctx.save();
  ctx.translate(layer.x * width, layer.y * height);
  ctx.rotate(((layer.rotation || 0) * Math.PI) / 180);

  if (layer.type === "arrow") {
    ctx.globalAlpha = opacity;
    const shaft = h * 0.34;
    const headW = Math.min(w * 0.45, h * 0.92);
    const x0 = -w / 2;
    const x1 = w / 2;
    const xShaft = x1 - headW;
    ctx.beginPath();
    ctx.moveTo(x0, -shaft / 2);
    ctx.lineTo(xShaft, -shaft / 2);
    ctx.lineTo(xShaft, -h / 2);
    ctx.lineTo(x1, 0);
    ctx.lineTo(xShaft, h / 2);
    ctx.lineTo(xShaft, shaft / 2);
    ctx.lineTo(x0, shaft / 2);
    ctx.closePath();
    ctx.fillStyle = layer.fillColor || "#FACC15";
    ctx.fill();
    if (stroke > 0) {
      ctx.strokeStyle = layer.strokeColor || "#111111";
      ctx.lineWidth = stroke;
      ctx.lineJoin = "round";
      ctx.stroke();
    }
  } else if (layer.type === "circle") {
    ctx.beginPath();
    ctx.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2);
    ctx.globalAlpha = opacity * 0.22;
    ctx.fillStyle = layer.fillColor || "#FACC15";
    ctx.fill();
    ctx.globalAlpha = opacity;
    if (stroke > 0) {
      ctx.strokeStyle = layer.strokeColor || "#FACC15";
      ctx.lineWidth = stroke;
      ctx.stroke();
    }
  } else {
    ctx.globalAlpha = opacity;
    const label = (layer.label || "LIVE").trim() || "LIVE";
    const isLive = label.toUpperCase() === "LIVE";
    let fontPx = h * 0.5;
    const badgeFont = (px: number) =>
      `900 ${px}px "Arial Black", "Segoe UI Emoji", "Apple Color Emoji", Impact, sans-serif`;
    ctx.font = badgeFont(fontPx);
    let textW = ctx.measureText(label.toUpperCase()).width;
    const dotSize = fontPx * 0.34;
    const gap = fontPx * 0.22;
    const available = Math.max(12, w - h * 0.42 - (isLive ? dotSize + gap : 0));
    if (textW > available && textW > 0) {
      fontPx *= available / textW;
      ctx.font = badgeFont(fontPx);
      textW = ctx.measureText(label.toUpperCase()).width;
    }
    const radius = Math.min(h * 0.34, 26 * scale * (h / Math.max(1, 88 * scale)));
    roundedRectPath(ctx, -w / 2, -h / 2, w, h, Math.max(4, h * 0.3));
    ctx.fillStyle = layer.fillColor || "#EF4444";
    ctx.fill();
    if (stroke > 0) {
      ctx.strokeStyle = layer.strokeColor || "#111111";
      ctx.lineWidth = stroke;
      ctx.stroke();
    }
    const totalW = textW + (isLive ? dotSize + gap : 0);
    const startX = -totalW / 2;
    if (isLive) {
      ctx.beginPath();
      ctx.arc(startX + dotSize / 2, 0, dotSize / 2, 0, Math.PI * 2);
      ctx.fillStyle = "#FFFFFF";
      ctx.fill();
    }
    ctx.font = badgeFont(fontPx);
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = readableTextColor(layer.fillColor || "#EF4444");
    ctx.fillText(label.toUpperCase(), startX + (isLive ? dotSize + gap : 0), fontPx * 0.04);
    void radius;
  }
  ctx.restore();
}

function drawSelection(
  ctx: CanvasRenderingContext2D,
  bounds: LayerBounds,
  width: number,
): void {
  const scale = width / 1280;
  ctx.save();
  ctx.translate(bounds.cx, bounds.cy);
  ctx.rotate(((bounds.rotation || 0) * Math.PI) / 180);
  ctx.strokeStyle = "#A78BFA";
  ctx.lineWidth = Math.max(2, 3 * scale);
  ctx.setLineDash([10 * scale, 7 * scale]);
  ctx.strokeRect(-bounds.w / 2, -bounds.h / 2, bounds.w, bounds.h);
  ctx.setLineDash([]);
  const radius = Math.max(14, 24 * scale);
  ctx.beginPath();
  ctx.arc(bounds.w / 2, bounds.h / 2, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#8B5CF6";
  ctx.fill();
  ctx.lineWidth = Math.max(2, 3 * scale);
  ctx.strokeStyle = "#FFFFFF";
  ctx.stroke();
  ctx.restore();
}

export interface RenderSceneOptions {
  spec: ThumbnailSpec;
  width: number;
  height: number;
  baseImage: HTMLImageElement | null;
  subjectImage: HTMLImageElement | null;
  selectedId?: string | null;
  showSelection?: boolean;
}

export function renderThumbnailScene(
  ctx: CanvasRenderingContext2D,
  options: RenderSceneOptions,
): void {
  const { spec, width, height, baseImage, subjectImage } = options;
  const scale = width / 1280;
  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#08090F";
  ctx.fillRect(0, 0, width, height);

  if (baseImage && baseImage.complete && baseImage.naturalWidth > 0 && baseImage.naturalHeight > 0) {
    const zoom = Math.max(0.2, spec.base.zoom || 1);
    const cover = Math.max(width / baseImage.naturalWidth, height / baseImage.naturalHeight);
    const drawScale = cover * zoom;
    const dw = baseImage.naturalWidth * drawScale;
    const dh = baseImage.naturalHeight * drawScale;
    const dx = width / 2 - dw / 2 + (spec.base.offsetX || 0) * width;
    const dy = height / 2 - dh / 2 + (spec.base.offsetY || 0) * height;
    ctx.drawImage(baseImage, dx, dy, dw, dh);
  } else {
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, "#1E1B4B");
    gradient.addColorStop(0.55, "#0F172A");
    gradient.addColorStop(1, "#020617");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "rgba(226, 232, 240, 0.55)";
    ctx.font = `600 ${Math.round(30 * scale)}px Inter, "Segoe UI", Arial, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("Pick a keyframe / capture a frame to start", width / 2, height / 2);
  }

  drawSubject(ctx, spec.subject, subjectImage, width, height);

  for (const layer of spec.layers) {
    if (layer.kind === "text") {
      drawTextLayer(ctx, layer, width, height);
    } else {
      drawGraphicLayer(ctx, layer, width, height);
    }
  }

  if (options.showSelection && options.selectedId) {
    if (options.selectedId === "subject") {
      const bounds = getSubjectBounds(spec.subject, width, height, subjectImage);
      if (bounds) drawSelection(ctx, bounds, width);
    } else {
      const layer = spec.layers.find((item) => item.id === options.selectedId);
      if (layer) {
        drawSelection(ctx, getLayerBounds(ctx, layer, width, height), width);
      }
    }
  }
  ctx.restore();
}

export function modeLabel(mode: ThumbnailMode): string {
  return mode === "ai" ? "AI Style Clone" : "Local Compositor";
}
