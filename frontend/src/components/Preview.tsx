"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type SyntheticEvent } from "react";
import {
  Camera,
  Captions,
  Monitor,
  Pause,
  Play,
  Scissors,
  SkipBack,
  SkipForward,
  Smartphone,
  Youtube,
} from "lucide-react";
import { useElementSize } from "@/hooks/useElementSize";
import { clamp, cn, formatClock, formatDuration } from "@/lib/format";
import type {
  AspectRatio,
  CaptionSegment,
  CaptionStyle,
  Clip,
  VerticalFill,
} from "@/lib/types";
import { CaptionOverlay } from "./CaptionOverlay";
import { Timeline } from "./Timeline";
import { SegmentedControl, Slider, Spinner, Toggle } from "./ui";

const MIN_CLIP_LENGTH = 0.5;
/** Mirrors backend PREVIEW_BUFFER_SECONDS for /clips/{id}/preview.mp4. */
const CLIP_PREVIEW_BUFFER_SECONDS = 10;

interface ClipPreview {
  clipId: string;
  clipKey: string;
  /** Source-timeline time where the cached section file starts (0 at media time 0). */
  offset: number;
  src: string;
}

function clipKeyOf(clip: Clip | null): string {
  return clip ? `${clip.id}:${clip.start}:${clip.end}` : "";
}

function makeClipPreview(projectId: string, clip: Clip): ClipPreview {
  return {
    clipId: clip.id,
    clipKey: clipKeyOf(clip),
    offset: Math.max(0, clip.start - CLIP_PREVIEW_BUFFER_SECONDS),
    src: `/api/projects/${projectId}/clips/${encodeURIComponent(clip.id)}/preview.mp4?v=${Math.round(clip.start * 1000)}-${Math.round(clip.end * 1000)}`,
  };
}

/** Ask the backend why a preview request failed by reading the Range response JSON. */
async function probePreviewError(src: string, signal: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch(src, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      cache: "no-store",
      signal,
    });
    if (response.ok) return null;
    const text = await response.text();
    try {
      const data = JSON.parse(text) as { detail?: unknown };
      const detail = data?.detail;
      if (typeof detail === "string" && detail.trim()) return detail;
    } catch {
      // Non-JSON body: fall through to the HTTP status.
    }
    return `Preview request failed (${response.status}).`;
  } catch {
    return null;
  }
}

function greatestCommonDivisor(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function ratioLabel(width: number, height: number): string {
  if (!width || !height) return "";
  const divisor = greatestCommonDivisor(width, height);
  const w = Math.round(width / divisor);
  const h = Math.round(height / divisor);
  if (w > 32 || h > 32) {
    return `${(width / height).toFixed(2)}:1`;
  }
  return `${w}:${h}`;
}

export interface PreviewProps {
  projectId: string;
  duration: number;
  width: number;
  height: number;
  thumbnail?: string | null;
  selectedClip: Clip | null;
  captionSegments: CaptionSegment[] | null;
  captionStyle: CaptionStyle;
  showCaptions: boolean;
  aspect: AspectRatio;
  verticalFill: VerticalFill;
  verticalScale: number;
  verticalOffsetY: number;
  blurSigma: number;
  darken: boolean;
  onAspectChange: (aspect: AspectRatio) => void;
  onVerticalFillChange: (fill: VerticalFill) => void;
  onVerticalScaleChange: (value: number) => void;
  onVerticalOffsetYChange: (value: number) => void;
  onBlurSigmaChange: (value: number) => void;
  onDarkenChange: (value: boolean) => void;
  currentTime: number;
  playing: boolean;
  onTimeChange: (time: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onSetClipStart: () => void;
  onSetClipEnd: () => void;
  /** Capture the exact paused frame for the Thumbnail generator. */
  onCaptureFrame?: (time?: number) => void;
  capturingFrame?: boolean;
  /** Fires once the current preview source has metadata (used to prefetch Clip N+1). */
  onMediaReady?: () => void;
  // timeline
  peaks: number[] | null;
  clips: Clip[];
  onSeek: (time: number) => void;
  onSelectClip: (clipId: string) => void;
  onTrimClip: (clipId: string, start: number, end: number) => Promise<boolean>;
  /** Analyze-first YouTube project: play a local cached 360p section per clip. */
  previewStream?: boolean;
  /** Used only for the "Open on YouTube" link in the error overlay. */
  youtubeId?: string | null;
}

export function Preview({
  projectId,
  duration,
  width,
  height,
  thumbnail,
  selectedClip,
  captionSegments,
  captionStyle,
  showCaptions,
  aspect,
  verticalFill,
  verticalScale,
  verticalOffsetY,
  blurSigma,
  darken,
  onAspectChange,
  onVerticalFillChange,
  onVerticalScaleChange,
  onVerticalOffsetYChange,
  onBlurSigmaChange,
  onDarkenChange,
  currentTime,
  playing,
  onTimeChange,
  onPlayingChange,
  onSetClipStart,
  onSetClipEnd,
  onCaptureFrame,
  capturingFrame = false,
  onMediaReady,
  peaks,
  clips,
  onSeek,
  onSelectClip,
  onTrimClip,
  previewStream = false,
  youtubeId = null,
}: PreviewProps) {
  const [stageAreaRef, stageArea] = useElementSize<HTMLDivElement>();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const usePreviewStream = previewStream;
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [mediaReady, setMediaReady] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const errorProbeRef = useRef<AbortController | null>(null);

  const selectedClipKey = clipKeyOf(selectedClip);
  const clipPreview = useMemo(
    () =>
      usePreviewStream && selectedClip ? makeClipPreview(projectId, selectedClip) : null,
    [projectId, selectedClip, usePreviewStream],
  );
  const offset = clipPreview ? clipPreview.offset : 0;
  const mediaSrc = clipPreview
    ? clipPreview.src
    : usePreviewStream
      ? ""
      : `/api/projects/${projectId}/video`;

  // Latest values for the rAF clock loop and event handlers.
  const selectedClipRef = useRef(selectedClip);
  selectedClipRef.current = selectedClip;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const timeRef = useRef(currentTime);
  timeRef.current = currentTime;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const offsetRef = useRef(offset);
  offsetRef.current = offset;
  const onTimeChangeRef = useRef(onTimeChange);
  onTimeChangeRef.current = onTimeChange;
  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;
  const onMediaReadyRef = useRef(onMediaReady);
  onMediaReadyRef.current = onMediaReady;

  const srcW = width > 0 ? width : 1920;
  const srcH = height > 0 ? height : 1080;
  const outW = aspect === "vertical" ? 1080 : srcW;
  const outH = aspect === "vertical" ? 1920 : srcH;
  const scale =
    stageArea.width > 0 && stageArea.height > 0
      ? Math.min(stageArea.width / outW, stageArea.height / outH)
      : 0;
  const stageW = scale > 0 ? Math.max(1, Math.floor(outW * scale)) : 0;
  const stageH = scale > 0 ? Math.max(1, Math.floor(outH * scale)) : 0;
  const measured = stageW > 0 && stageH > 0;

  // Switching project or clip range clears any previous error and lets the new
  // clip preview request start fresh.
  useEffect(() => {
    errorProbeRef.current?.abort();
    errorProbeRef.current = null;
    setMediaError(null);
  }, [selectedClipKey, projectId]);

  // Reset the loading indicator whenever the <video> source changes.
  useEffect(() => {
    setMediaReady(false);
  }, [mediaSrc, retryNonce]);

  useEffect(() => () => errorProbeRef.current?.abort(), []);

  const handleLoadedMetadata = useCallback((event: SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget;
    setMediaReady(true);
    onMediaReadyRef.current?.();
    const maxMedia =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
    const offsetNow = offsetRef.current;
    const target = clamp(
      timeRef.current - offsetNow,
      0,
      maxMedia ?? Math.max(0, timeRef.current - offsetNow),
    );
    if (Math.abs(video.currentTime - target) > 0.05) {
      try {
        video.currentTime = target;
      } catch {
        // Ignore seeks before the stream is seekable.
      }
    }
    if (playingRef.current) {
      const promise = video.play();
      if (promise && typeof promise.catch === "function") {
        void promise.catch((err: unknown) => {
          if (err instanceof DOMException && err.name === "AbortError") return;
          onPlayingChangeRef.current(false);
        });
      }
    }
  }, []);

  const handleEnded = useCallback(() => {
    onPlayingChangeRef.current(false);
    const clip = selectedClipRef.current;
    onTimeChangeRef.current(clip ? clip.end : durationRef.current);
  }, []);

  const handleMediaError = useCallback(() => {
    onPlayingChangeRef.current(false);
    const clip = selectedClipRef.current;
    const code = videoRef.current?.error?.code;
    if (usePreviewStream) {
      errorProbeRef.current?.abort();
      if (!clip || !mediaSrc) {
        setMediaError("Select a clip to load its 360p preview.");
        return;
      }
      setMediaError(`Could not load the 360p clip preview${code ? ` (media error ${code})` : ""}.`);
      // Fetch a single byte to read the backend's JSON `detail` (yt-dlp/FFmpeg
      // errors, missing source URL, etc.) and show the real reason.
      const controller = new AbortController();
      errorProbeRef.current = controller;
      const timer = window.setTimeout(() => controller.abort(), 20_000);
      void probePreviewError(mediaSrc, controller.signal).then((detail) => {
        window.clearTimeout(timer);
        if (controller.signal.aborted || errorProbeRef.current !== controller) return;
        if (detail) setMediaError(detail);
      });
    } else {
      setMediaError(`Could not load the video file${code ? ` (media error ${code})` : ""}.`);
    }
  }, [mediaSrc, usePreviewStream]);

  const retryMedia = useCallback(() => {
    errorProbeRef.current?.abort();
    setMediaError(null);
    setMediaReady(false);
    setRetryNonce((value) => value + 1);
  }, []);

  // Start / stop native <video> playback when `playing` flips.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!playing) {
      video.pause();
      return;
    }
    const clip = selectedClipRef.current;
    const now = timeRef.current;
    const offsetNow = offsetRef.current;
    let target = now;
    if (clip && (now < clip.start - 0.02 || now >= clip.end - 0.05)) {
      target = clamp(clip.start, 0, Math.max(0, durationRef.current));
    } else if (!clip && now >= durationRef.current - 0.05) {
      target = 0;
    }
    if (target !== now) onTimeChangeRef.current(target);
    if (video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0) {
      const mediaTarget = clamp(target - offsetNow, 0, video.duration);
      try {
        if (Math.abs(video.currentTime - mediaTarget) > 0.05) video.currentTime = mediaTarget;
      } catch {
        // Ignore seeks before the stream is seekable.
      }
    }
    const promise = video.play();
    if (promise && typeof promise.catch === "function") {
      void promise.catch(() => {
        onPlayingChangeRef.current(false);
      });
    }
  }, [playing, mediaSrc]);

  // While playing, mirror the <video> clock and stop at the selected clip end.
  useEffect(() => {
    if (!playing) return;
    let cancelled = false;
    let raf = 0;
    const tick = () => {
      if (cancelled) return;
      const video = videoRef.current;
      if (!video) return;
      const clip = selectedClipRef.current;
      const offsetNow = offsetRef.current;
      const mediaTime = video.currentTime;
      if (!Number.isFinite(mediaTime)) {
        raf = requestAnimationFrame(tick);
        return;
      }
      const t = mediaTime + offsetNow;
      const limit = clip ? clip.end : durationRef.current;
      if (clip && t >= limit - 0.02) {
        video.pause();
        try {
          const maxMedia =
            Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
          const limitMedia = clamp(limit - offsetNow, 0, maxMedia ?? Math.max(0, limit - offsetNow));
          if (Math.abs(video.currentTime - limitMedia) > 0.02) video.currentTime = limitMedia;
        } catch {
          // Ignore.
        }
        onTimeChangeRef.current(limit);
        onPlayingChangeRef.current(false);
        return;
      }
      if (!clip && video.ended) {
        onTimeChangeRef.current(Math.min(t, durationRef.current || t));
        onPlayingChangeRef.current(false);
        return;
      }
      onTimeChangeRef.current(t);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [playing, mediaSrc]);

  // Follow external clock changes (timeline clicks, trim buttons, skip).
  useEffect(() => {
    const video = videoRef.current;
    if (!video || video.readyState < 1) return;
    const offsetNow = offsetRef.current;
    const maxMedia =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
    const mediaTarget = clamp(
      currentTime - offsetNow,
      0,
      maxMedia ?? Math.max(0, currentTime - offsetNow),
    );
    if (Math.abs(video.currentTime - mediaTarget) > 0.12) {
      try {
        video.currentTime = mediaTarget;
      } catch {
        // Ignore seek failures.
      }
    }
  }, [currentTime, duration, mediaSrc]);

  const seekTo = useCallback((time: number) => {
    const target = clamp(time, 0, Math.max(0, durationRef.current));
    const video = videoRef.current;
    const offsetNow = offsetRef.current;
    if (video && video.readyState >= 1) {
      const maxMedia =
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
      const mediaTarget = clamp(
        target - offsetNow,
        0,
        maxMedia ?? Math.max(0, target - offsetNow),
      );
      try {
        video.currentTime = mediaTarget;
      } catch {
        // Ignore seek failures.
      }
      onTimeChangeRef.current(mediaTarget + offsetNow);
    } else {
      onTimeChangeRef.current(target);
    }
  }, []);

  const togglePlayback = useCallback(() => {
    onPlayingChangeRef.current(!playing);
  }, [playing]);

  const handleSkipToStart = useCallback(() => {
    const clip = selectedClipRef.current;
    seekTo(clip ? clip.start : 0);
  }, [seekTo]);

  const handleSkipToEnd = useCallback(() => {
    const clip = selectedClipRef.current;
    seekTo(clip ? clip.end : durationRef.current);
  }, [seekTo]);

  const handleCaptureFrame = useCallback(() => {
    if (!onCaptureFrame) return;
    let exact = timeRef.current;
    const video = videoRef.current;
    if (video) {
      if (playingRef.current) video.pause();
      if (Number.isFinite(video.currentTime)) exact = video.currentTime + offsetRef.current;
    }
    if (playingRef.current) onPlayingChangeRef.current(false);
    exact = clamp(exact, 0, Math.max(0, durationRef.current));
    onTimeChangeRef.current(exact);
    onCaptureFrame(exact);
  }, [onCaptureFrame]);

  const clipStart = selectedClip ? selectedClip.start : 0;
  const clipEnd = selectedClip ? selectedClip.end : duration;
  const clipLength = Math.max(0, clipEnd - clipStart);
  const inClip = !!selectedClip && currentTime >= clipStart - 0.01 && currentTime <= clipEnd + 0.01;
  const canSetStart =
    !!selectedClip && inClip && currentTime >= clipStart + MIN_CLIP_LENGTH && currentTime <= clipEnd - 0.0001 + 0.01 &&
    Math.abs(currentTime - clipStart) > 0.01;
  const canSetEnd =
    !!selectedClip && inClip && currentTime <= clipEnd - MIN_CLIP_LENGTH && currentTime >= clipStart - 0.01 &&
    Math.abs(currentTime - clipEnd) > 0.01;

  const vertical = aspect === "vertical";
  const blurred = vertical && verticalFill === "blur";
  const foregroundTransform = blurred
    ? `translateY(${verticalOffsetY}%) scale(${Math.max(0.5, verticalScale / 100)})`
    : undefined;
  const backgroundFilter = blurred
    ? `blur(${Math.max(0, blurSigma * 0.55).toFixed(1)}px) brightness(${darken ? 0.55 : 0.9}) saturate(1.25)`
    : undefined;

  return (
    <>
      <div className="panel flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* header */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/5 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2 text-xs font-semibold text-slate-200">
            <Monitor className="h-3.5 w-3.5 text-accent-soft" />
            <span>Preview</span>
            <span className="hidden items-center gap-1 rounded-md bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-400 sm:inline-flex">
              {aspect === "vertical" ? "1080×1920" : `${srcW}×${srcH}`}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl<AspectRatio>
              size="sm"
              value={aspect}
              onChange={onAspectChange}
              options={[
                {
                  value: "original",
                  label: (
                    <>
                      <Monitor className="h-3 w-3" />
                      Original ({ratioLabel(srcW, srcH)})
                    </>
                  ),
                  title: "Keep the source aspect ratio (Original 16:9)",
                },
                {
                  value: "vertical",
                  label: (
                    <>
                      <Smartphone className="h-3 w-3" />
                      Vertical 9:16
                    </>
                  ),
                  title: "Render a 1080×1920 vertical clip",
                },
              ]}
            />
            {vertical && (
              <SegmentedControl<VerticalFill>
                size="sm"
                value={verticalFill}
                onChange={onVerticalFillChange}
                options={[
                  {
                    value: "blur",
                    label: "Blurred Background (Recommended)",
                    title: "Keep the full frame over an adjustable blurred 9:16 background",
                  },
                  { value: "crop", label: "Center Crop", title: "Center-crop the video to fill 9:16" },
                ]}
              />
            )}
          </div>
        </div>

        {/* stage */}
        <div
          ref={stageAreaRef}
          className="relative flex min-h-[220px] w-full flex-1 items-center justify-center overflow-hidden bg-[radial-gradient(ellipse_at_center,rgba(139,92,246,0.08),transparent_65%)] p-3"
        >
          <div
            className="group relative shrink-0 overflow-hidden rounded-xl bg-black shadow-[0_20px_60px_rgba(0,0,0,0.55)] ring-1 ring-white/10"
            style={
              measured
                ? { width: stageW, height: stageH }
                : { width: "100%", maxWidth: 680, aspectRatio: `${outW} / ${outH}` }
            }
          >
            {blurred && (
              <>
                {thumbnail ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={thumbnail}
                    alt=""
                    aria-hidden
                    className="pointer-events-none absolute inset-0 h-full w-full scale-125 object-cover"
                    style={{ filter: backgroundFilter }}
                  />
                ) : (
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-ink-700 via-ink-900 to-black" />
                )}
                {darken && <div className="pointer-events-none absolute inset-0 bg-black/25" />}
              </>
            )}

            <div
              className="absolute inset-0 cursor-pointer overflow-hidden"
              onClick={togglePlayback}
              role="presentation"
            >
              {mediaSrc ? (
                <video
                  key={`${mediaSrc}#${retryNonce}`}
                  ref={videoRef}
                  src={mediaSrc}
                  poster={!usePreviewStream ? thumbnail || undefined : undefined}
                  preload="auto"
                  playsInline
                  crossOrigin="anonymous"
                  aria-label="Clip preview video"
                  className={cn(
                    "absolute inset-0 h-full w-full",
                    vertical && verticalFill === "crop" ? "object-cover" : "object-contain",
                    blurred && "drop-shadow-[0_12px_50px_rgba(0,0,0,0.65)]",
                  )}
                  style={
                    blurred
                      ? { transform: foregroundTransform, transformOrigin: "center center" }
                      : undefined
                  }
                  onLoadedMetadata={handleLoadedMetadata}
                  onCanPlay={() => setMediaReady(true)}
                  onEnded={handleEnded}
                  onError={handleMediaError}
                />
              ) : (
                <div className="absolute inset-0 flex items-center justify-center overflow-hidden">
                  {thumbnail ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={thumbnail}
                      alt=""
                      aria-hidden
                      className="h-full w-full object-cover opacity-40"
                    />
                  ) : (
                    <div className="absolute inset-0 bg-gradient-to-br from-ink-700 via-ink-900 to-black" />
                  )}
                  <span className="relative rounded-lg bg-black/65 px-3 py-2 text-xs text-slate-300 backdrop-blur">
                    Select a clip to load its 360p preview
                  </span>
                </div>
              )}

              {mediaSrc && !mediaReady && !mediaError && (
                <div className="pointer-events-none absolute inset-0 z-[5] flex flex-col items-center justify-center gap-2 bg-ink-900/80 p-4 text-center text-xs text-slate-300">
                  <Spinner className="h-5 w-5" />
                  {usePreviewStream ? "Loading 360p clip preview..." : "Loading video..."}
                </div>
              )}

              {mediaError && (
                <div
                  className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-ink-900/90 p-4 text-center text-xs text-amber-200"
                  onClick={(event) => event.stopPropagation()}
                  role="presentation"
                >
                  <Youtube className="h-6 w-6 text-rose-400" />
                  <span>{mediaError}</span>
                  <div className="flex flex-wrap items-center justify-center gap-3">
                    <button
                      type="button"
                      onClick={retryMedia}
                      className="text-accent-soft underline"
                    >
                      Retry
                    </button>
                    {youtubeId && (
                      <a
                        href={`https://www.youtube.com/watch?v=${encodeURIComponent(youtubeId)}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-accent-soft underline"
                      >
                        Open on YouTube
                      </a>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* top-left clip badge */}
            {selectedClip && (
              <div className="pointer-events-none absolute left-2 top-2 z-10 flex max-w-[75%] flex-wrap items-center gap-1.5">
                <span className="truncate rounded-md bg-black/65 px-2 py-1 text-[11px] font-semibold text-white backdrop-blur">
                  {selectedClip.label}
                </span>
                <span className="rounded-md bg-black/65 px-1.5 py-1 font-mono text-[10px] text-slate-200 backdrop-blur">
                  {formatClock(selectedClip.start, true)} → {formatClock(selectedClip.end, true)}
                </span>
                {clipPreview && (
                  <span className="rounded-md bg-sky-500/25 px-1.5 py-1 text-[10px] font-medium text-sky-100 backdrop-blur">
                    360p clip cache
                  </span>
                )}
                {showCaptions && !captionSegments?.length && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-amber-500/20 px-1.5 py-1 text-[10px] font-medium text-amber-200 backdrop-blur">
                    <Captions className="h-3 w-3" />
                    No captions yet
                  </span>
                )}
              </div>
            )}

            {!selectedClip && (
              <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center">
                <span className="rounded-md bg-black/65 px-2.5 py-1 text-[11px] text-slate-300 backdrop-blur">
                  Select a clip to preview and trim
                </span>
              </div>
            )}

            {/* live caption overlay */}
            {showCaptions && selectedClip && (
              <CaptionOverlay
                segments={captionSegments}
                time={currentTime}
                clipStart={clipStart}
                clipEnd={clipEnd}
                style={captionStyle}
                outWidth={outW}
                outHeight={outH}
                stageHeight={measured ? stageH : 360}
              />
            )}

            {/* center play affordance when paused */}
            {!playing && (
              <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white shadow-lg ring-1 ring-white/20 backdrop-blur">
                  <Play className="ml-0.5 h-5 w-5" fill="currentColor" />
                </span>
              </div>
            )}
          </div>
        </div>

        {/* live 9:16 blurred-background framing controls */}
        {blurred && (
          <div className="flex shrink-0 flex-wrap items-end gap-x-4 gap-y-2 border-t border-white/5 bg-black/20 px-3.5 py-2.5">
            <div className="min-w-[140px] flex-1">
              <Slider
                label="Foreground scale / zoom"
                min={50}
                max={150}
                step={1}
                value={verticalScale}
                display={`${verticalScale}%`}
                onChange={(value) => onVerticalScaleChange(Math.round(value))}
              />
            </div>
            <div className="min-w-[140px] flex-1">
              <Slider
                label="Y offset"
                min={-50}
                max={50}
                step={1}
                value={verticalOffsetY}
                display={`${verticalOffsetY > 0 ? "+" : ""}${verticalOffsetY}%`}
                onChange={(value) => onVerticalOffsetYChange(Math.round(value))}
              />
            </div>
            <div className="min-w-[140px] flex-1">
              <Slider
                label="Background blur"
                min={0}
                max={100}
                step={1}
                value={blurSigma}
                display={`σ ${Math.round(blurSigma)}`}
                onChange={(value) => onBlurSigmaChange(Math.round(value))}
              />
            </div>
            <div className="pb-0.5">
              <Toggle
                checked={darken}
                onChange={onDarkenChange}
                label="Darken BG"
              />
            </div>
          </div>
        )}

        {/* transport + trim */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-white/5 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleSkipToStart}
              className="rounded-lg p-2 text-slate-300 transition hover:bg-white/[0.06] hover:text-white"
              title={selectedClip ? "Back to clip start" : "Back to start"}
              aria-label="Skip back"
            >
              <SkipBack className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={togglePlayback}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-accent text-white shadow-[0_6px_20px_rgba(139,92,246,0.4)] transition hover:bg-accent-soft focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
              title={playing ? "Pause (Space)" : "Play selected clip (Space)"}
              aria-label={playing ? "Pause" : "Play"}
            >
              {playing ? (
                <Pause className="h-4 w-4" fill="currentColor" />
              ) : (
                <Play className="ml-0.5 h-4 w-4" fill="currentColor" />
              )}
            </button>
            <button
              type="button"
              onClick={handleSkipToEnd}
              className="rounded-lg p-2 text-slate-300 transition hover:bg-white/[0.06] hover:text-white"
              title={selectedClip ? "Jump to clip end" : "Jump to end"}
              aria-label="Skip forward"
            >
              <SkipForward className="h-4 w-4" />
            </button>
            <span className="ml-1.5 font-mono text-xs text-slate-300">
              {formatClock(currentTime, true)}
              <span className="text-slate-600"> / </span>
              <span className="text-slate-500">
                {selectedClip ? formatDuration(clipLength) : formatClock(duration, true)}
              </span>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleCaptureFrame}
              disabled={!onCaptureFrame || capturingFrame}
              className="btn-secondary px-2.5 py-1.5 text-xs"
              title="Capture the exact current paused frame and open it in the Thumbnail canvas editor"
            >
              {capturingFrame ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <Camera className="h-3.5 w-3.5" />
              )}
              {capturingFrame ? "Capturing…" : "Capture Current Frame"}
            </button>
            <button
              type="button"
              onClick={onSetClipStart}
              disabled={!canSetStart}
              className="btn-secondary px-2.5 py-1.5 text-xs"
              title={
                selectedClip
                  ? "Move the selected clip's start to the playhead"
                  : "Select a clip first"
              }
            >
              <Scissors className="h-3.5 w-3.5" />
              Start here
            </button>
            <button
              type="button"
              onClick={onSetClipEnd}
              disabled={!canSetEnd}
              className="btn-secondary px-2.5 py-1.5 text-xs"
              title={
                selectedClip
                  ? "Move the selected clip's end to the playhead"
                  : "Select a clip first"
              }
            >
              <Scissors className="h-3.5 w-3.5" />
              End here
            </button>
          </div>
        </div>
      </div>

      <Timeline
        peaks={peaks}
        duration={duration}
        clips={clips}
        selectedClipId={selectedClip?.id ?? null}
        currentTime={currentTime}
        onSeek={onSeek}
        onSelectClip={onSelectClip}
        onTrimClip={onTrimClip}
      />
    </>
  );
}
