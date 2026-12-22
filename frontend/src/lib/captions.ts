// Caption chunking logic mirrored from the backend .ass generator so the live
// preview shows the same word groups and highlight timing as the export.

import type { CaptionSegment, CaptionStyle, Word } from "./types";

export interface CaptionChunk {
  words: Word[];
  /** Relative to clip start, in seconds. */
  start: number;
  /** Relative to clip start, in seconds. */
  end: number;
}

/** Evenly distribute timings across words by character length (same as backend). */
export function estimateWords(text: string, start: number, end: number): Word[] {
  const tokens = (text || "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const weights = tokens.map((token) => token.length + 1);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const span = Math.max(0.05, end - start);
  let cursor = start;
  return tokens.map((word, index) => {
    const duration = (span * weights[index]) / total;
    const result: Word = { word, start: cursor, end: cursor + duration };
    cursor += duration;
    return result;
  });
}

/**
 * Build the caption chunks visible inside `[clipStart, clipEnd]` (absolute
 * timestamps), with timings shifted to be relative to the clip start.
 */
export function buildCaptionChunks(
  segments: CaptionSegment[] | null | undefined,
  clipStart: number,
  clipEnd: number,
  wordsPerCaption: number,
): CaptionChunk[] {
  const duration = Math.max(0.01, clipEnd - clipStart);
  const groups: Word[][] = [];

  for (const segment of segments ?? []) {
    const segStart = Number.isFinite(segment.start) ? segment.start : clipStart;
    const segEnd = Number.isFinite(segment.end) && segment.end > segStart ? segment.end : segStart + 0.5;
    const source =
      segment.words && segment.words.length ? segment.words : estimateWords(segment.text || "", segStart, segEnd);
    const clipped: Word[] = [];
    for (const word of source) {
      const token = String(word.word ?? "").replace(/\s+/g, " ").trim();
      if (!token) continue;
      const wStart = Number(word.start);
      const rawEnd = Number(word.end);
      if (!Number.isFinite(wStart)) continue;
      const wEnd = Number.isFinite(rawEnd) ? rawEnd : wStart + 0.1;
      if (wEnd <= clipStart + 0.001 || wStart >= clipEnd - 0.001) continue;
      const start = Math.max(0, wStart - clipStart);
      let end = Math.min(duration, wEnd - clipStart);
      if (end <= start) end = Math.min(duration, start + 0.08);
      if (end <= start) continue;
      clipped.push({ word: token, start, end });
    }
    if (clipped.length) {
      clipped.sort((a, b) => a.start - b.start);
      groups.push(clipped);
    }
  }

  const maxWords = Math.max(1, Math.min(8, Math.round(wordsPerCaption || 4)));
  const maxChars = Math.max(14, maxWords * 9);
  const chunks: CaptionChunk[] = [];

  for (const words of groups) {
    let current: Word[] = [];
    let chars = 0;
    const flush = () => {
      if (!current.length) return;
      const first = current[0];
      const last = current[current.length - 1];
      const start = Math.max(0, first.start - 0.04);
      const end = Math.min(duration, Math.max(last.end, first.start + 0.12) + 0.05);
      chunks.push({ words: current, start, end: Math.max(end, start + 0.05) });
      current = [];
      chars = 0;
    };
    for (const word of words) {
      const len = word.word.length;
      if (current.length && (current.length >= maxWords || chars + 1 + len > maxChars)) {
        flush();
      }
      current.push(word);
      chars += len + (chars ? 1 : 0);
    }
    flush();
  }

  chunks.sort((a, b) => a.start - b.start);
  return chunks;
}

/** Index of the chunk active at `relativeTime` (relative to clip start), or -1. */
export function activeChunkIndex(chunks: CaptionChunk[], relativeTime: number): number {
  for (let index = chunks.length - 1; index >= 0; index -= 1) {
    const chunk = chunks[index];
    if (relativeTime + 0.001 >= chunk.start && relativeTime < chunk.end) {
      return index;
    }
  }
  return -1;
}

/** Index of the word being spoken at `relativeTime` inside a chunk. */
export function activeWordIndex(chunk: CaptionChunk, relativeTime: number): number {
  let active = 0;
  for (let index = 0; index < chunk.words.length; index += 1) {
    if (relativeTime + 0.001 >= chunk.words[index].start) active = index;
  }
  return active;
}

/** Sample words for the style preview card. */
export function sampleWords(text: string): string[] {
  return (text || "").trim().split(/\s+/).filter(Boolean);
}

export type CaptionPosition = CaptionStyle["position"];
