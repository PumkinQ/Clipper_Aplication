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
  const textShadow = outlineTextShadow(outlinePx, style.outline_color, shadowPx);
  return (
    <div
      style={{
        fontFamily: `"${style.font_family}", "Arial Black", Impact, "Helvetica Neue", Arial, sans-serif`,
        fontSize: `${fontSize}px`,
        fontWeight: style.bold ? 800 : 500,
        lineHeight: 1.12,
        color: style.primary_color,
        textShadow,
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
  outHeight,
  stageHeight,
}: {
  segments: CaptionSegment[] | null | undefined;
  time: number;
  clipStart: number;
  clipEnd: number;
  style: CaptionStyle;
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

  let positionStyle: CSSProperties;
  if (style.position === "middle") {
    positionStyle = { top: "50%", transform: "translateY(-50%)" };
  } else if (style.position === "top") {
    positionStyle = { top: `${style.margin_pct}%` };
  } else {
    positionStyle = { bottom: `${style.margin_pct}%` };
  }

  return (
    <div
      className="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-[5%]"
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
