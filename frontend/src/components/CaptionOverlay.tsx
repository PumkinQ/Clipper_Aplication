"use client";

import { useMemo } from "react";
import type { CSSProperties } from "react";
import {
  activeChunkIndex,
  activeWordIndex,
  buildCaptionChunks,
} from "@/lib/captions";
import type { CaptionSegment, CaptionStyle } from "@/lib/types";

/** Build a multi-directional text-shadow that emulates ASS outline + drop shadow. */
export function outlineTextShadow(outlinePx: number, outlineColor: string, shadowPx: number): string {
  const shadows: string[] = [];
  if (outlinePx > 0.2) {
    const directions: Array<[number, number]> = [
      [-1, -1],
      [0, -1],
      [1, -1],
      [-1, 0],
      [1, 0],
      [-1, 1],
      [0, 1],
      [1, 1],
    ];
    for (const [dx, dy] of directions) {
      shadows.push(`${(dx * outlinePx).toFixed(2)}px ${(dy * outlinePx).toFixed(2)}px 0 ${outlineColor}`);
    }
    if (outlinePx > 2.5) {
      for (const [dx, dy] of [
        [-0.5, 0],
        [0.5, 0],
        [0, -0.5],
        [0, 0.5],
      ]) {
        shadows.push(`${(dx * outlinePx).toFixed(2)}px ${(dy * outlinePx).toFixed(2)}px 0 ${outlineColor}`);
      }
    }
  }
  if (shadowPx > 0.2) {
    shadows.push(`0 ${(shadowPx * 1.2).toFixed(2)}px ${(shadowPx * 2.2).toFixed(2)}px rgba(0,0,0,0.8)`);
  }
  return shadows.join(", ") || "none";
}

/** Compute the CSS placement for a caption block using explicit ASS margins. */
export function captionPositionStyle(
  style: CaptionStyle,
  scale: number,
  stageWidth: number,
  stageHeight: number,
): CSSProperties {
  const fallbackHorizontal = stageWidth * 0.05;
  const left = style.margin_l != null ? Math.max(0, style.margin_l) * scale : fallbackHorizontal;
  const right = style.margin_r != null ? Math.max(0, style.margin_r) * scale : fallbackHorizontal;
  const vertical =
    style.margin_v != null
      ? Math.max(0, style.margin_v) * scale
      : stageHeight * ((style.margin_pct ?? 10) / 100);
  const shared: CSSProperties = { left, right };
  if (style.position === "middle") {
    return { ...shared, top: "50%", transform: "translateY(-50%)" };
  }
  if (style.position === "top") {
    return { ...shared, top: vertical };
  }
  return { ...shared, bottom: vertical };
}

/** One caption line with the active word highlighted. Used by preview + style sample. */
export function CaptionLine({
  words,
  activeIndex,
  style,
  scale,
}: {
  words: string[];
  activeIndex: number;
  style: CaptionStyle;
  scale: number;
}) {
  const fontSize = Math.max(7, style.font_size * scale);
  const outlinePx = Math.max(0, style.outline * scale);
  const shadowPx = Math.max(0, style.shadow * scale);
  const isBox = style.background_box;
  const textShadow = isBox
    ? shadowPx > 0.2
      ? `0 ${(shadowPx * 1.2).toFixed(2)}px ${(shadowPx * 2.2).toFixed(2)}px rgba(0,0,0,0.75)`
      : "none"
    : outlineTextShadow(outlinePx, style.outline_color, shadowPx);
  return (
    <div
      style={{
        fontFamily: `"${style.font_family}", "Arial Black", Impact, "Helvetica Neue", Arial, sans-serif`,
        fontSize: `${fontSize}px`,
        fontWeight: style.bold ? 800 : 500,
        fontStyle: style.italic ? "italic" : "normal",
        lineHeight: 1.12,
        color: style.primary_color,
        textShadow,
        backgroundColor: isBox ? style.background_color : undefined,
        padding: isBox ? `${Math.max(2, fontSize * 0.12).toFixed(2)}px ${Math.max(4, fontSize * 0.26).toFixed(2)}px` : undefined,
        borderRadius: isBox ? `${Math.max(1, fontSize * 0.06).toFixed(2)}px` : undefined,
        letterSpacing: "0.01em",
        textAlign: "center",
        whiteSpace: "normal",
        overflowWrap: "break-word",
        maxWidth: "100%",
      }}
    >
      {words.map((word, index) => (
        <span
          key={`${word}-${index}`}
          style={{ color: index === activeIndex ? style.highlight_color : style.primary_color }}
        >
          {style.uppercase ? word.toUpperCase() : word}
          {index < words.length - 1 ? " " : ""}
        </span>
      ))}
    </div>
  );
}

/**
 * Live caption overlay rendered on top of the video preview. `time` is the
 * absolute project time; segments also use absolute project timestamps.
 */
export function CaptionOverlay({
  segments,
  time,
  clipStart,
  clipEnd,
  style,
  outWidth,
  outHeight,
  stageHeight,
}: {
  segments: CaptionSegment[] | null | undefined;
  time: number;
  clipStart: number;
  clipEnd: number;
  style: CaptionStyle;
  outWidth: number;
  outHeight: number;
  stageHeight: number;
}) {
  const chunks = useMemo(
    () => buildCaptionChunks(segments, clipStart, clipEnd, style.words_per_caption),
    [segments, clipStart, clipEnd, style.words_per_caption],
  );

  if (!chunks.length || outHeight <= 0 || stageHeight <= 0) return null;
  const relativeTime = time - clipStart;
  const chunkIndex = activeChunkIndex(chunks, relativeTime);
  if (chunkIndex < 0) return null;
  const chunk = chunks[chunkIndex];
  const wordIndex = activeWordIndex(chunk, relativeTime);
  const scale = stageHeight / outHeight;
  const stageWidth = (outWidth > 0 ? outWidth : outHeight * (16 / 9)) * scale;
  const positionStyle = captionPositionStyle(style, scale, stageWidth, stageHeight);

  return (
    <div
      className="pointer-events-none absolute z-20 flex justify-center"
      style={positionStyle}
    >
      <CaptionLine
        words={chunk.words.map((word) => word.word)}
        activeIndex={wordIndex}
        style={style}
        scale={scale}
      />
    </div>
  );
}
