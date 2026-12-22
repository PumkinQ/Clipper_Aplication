"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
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

interface YouTubePlayer {
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  getCurrentTime: () => number;
  destroy: () => void;
}

interface YouTubeEvent {
  target: YouTubePlayer;
  data?: number;
}

interface YouTubeNamespace {
  Player: new (
    element: HTMLElement,
    options: {
      videoId: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (event: YouTubeEvent) => void;
        onStateChange?: (event: YouTubeEvent) => void;
        onError?: (event: YouTubeEvent) => void;
      };
    },
  ) => YouTubePlayer;
}

declare global {
  interface Window {
    YT?: YouTubeNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let youtubeApiPromise: Promise<YouTubeNamespace> | null = null;

function loadYouTubeIframeApi(): Promise<YouTubeNamespace> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("YouTube player requires a browser."));
  }
  if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
  if (youtubeApiPromise) return youtubeApiPromise;
  youtubeApiPromise = new Promise<YouTubeNamespace>((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      youtubeApiPromise = null;
      reject(new Error("Timed out loading the YouTube player."));
    }, 15000);
    window.onYouTubeIframeAPIReady = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (window.YT && window.YT.Player) {
        resolve(window.YT);
      } else {
        youtubeApiPromise = null;
        reject(new Error("YouTube player did not initialize."));
      }
    };
    const existing = document.getElementById("youtube-iframe-api") as HTMLScriptElement | null;
    if (!existing) {
      const script = document.createElement("script");
      script.id = "youtube-iframe-api";
      script.src = "https://www.youtube.com/iframe_api";
      script.async = true;
      script.onerror = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        youtubeApiPromise = null;
        script.remove();
        reject(new Error("Could not load the YouTube player script."));
      };
      document.head.appendChild(script);
    }
  });
  return youtubeApiPromise;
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
  // timeline
  peaks: number[] | null;
  clips: Clip[];
  onSeek: (time: number) => void;
  onSelectClip: (clipId: string) => void;
  onTrimClip: (clipId: string, start: number, end: number) => Promise<boolean>;
  /** When set, preview streams the embedded YouTube player instead of /video. */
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
  peaks,
  clips,
  onSeek,
  onSelectClip,
  onTrimClip,
  youtubeId = null,
}: PreviewProps) {
  const [stageAreaRef, stageArea] = useElementSize<HTMLDivElement>();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const useYouTube = Boolean(youtubeId);
  const ytContainerRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YouTubePlayer | null>(null);
  const [ytReady, setYtReady] = useState(false);
  const [ytError, setYtError] = useState<string | null>(null);

  // Latest values for the rAF clock loop and event handlers.
  const selectedClipRef = useRef(selectedClip);
  selectedClipRef.current = selectedClip;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const timeRef = useRef(currentTime);
  timeRef.current = currentTime;
  const onTimeChangeRef = useRef(onTimeChange);
  onTimeChangeRef.current = onTimeChange;
  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;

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

  // Create / destroy the embedded YouTube player when the video id changes.
  useEffect(() => {
    if (!youtubeId) {
      setYtReady(false);
      setYtError(null);
      return;
    }
    const container = ytContainerRef.current;
    if (!container) return;
    let cancelled = false;
    let playerInstance: YouTubePlayer | null = null;
    setYtReady(false);
    setYtError(null);
    ytPlayerRef.current = null;
    container.innerHTML = "";
    const mount = document.createElement("div");
    container.appendChild(mount);

    void loadYouTubeIframeApi()
      .then((YT) => {
        if (cancelled) return;
        const player = new YT.Player(mount, {
          videoId: youtubeId,
          playerVars: {
            autoplay: 0,
            controls: 0,
            disablekb: 1,
            fs: 0,
            iv_load_policy: 3,
            modestbranding: 1,
            playsinline: 1,
            rel: 0,
            origin: typeof window !== "undefined" ? window.location.origin : "http://localhost",
          },
          events: {
            onReady: (event) => {
              if (cancelled) return;
              playerInstance = event.target;
              ytPlayerRef.current = event.target;
              const clip = selectedClipRef.current;
              const now = timeRef.current;
              const startAt = clip && (now < clip.start - 0.02 || now > clip.end + 0.02) ? clip.start : now;
              try {
                event.target.seekTo(Math.max(0, startAt), true);
              } catch {
                // Ignore seek failures while the embed is still buffering.
              }
              setYtReady(true);
            },
            onStateChange: (event) => {
              if (cancelled) return;
              if (event.data === 0) {
                const clip = selectedClipRef.current;
                onTimeChangeRef.current(clip ? clip.end : durationRef.current);
                onPlayingChangeRef.current(false);
              }
            },
            onError: () => {
              if (!cancelled) setYtError("This video cannot be embedded by YouTube.");
            },
          },
        });
        playerInstance = player;
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setYtError(err instanceof Error ? err.message : "Could not load the YouTube player.");
      });

    return () => {
      cancelled = true;
      setYtReady(false);
      try {
        playerInstance?.destroy();
      } catch {
        // Ignore teardown errors.
      }
      ytPlayerRef.current = null;
      container.innerHTML = "";
    };
  }, [youtubeId]);

  // Start / stop the clock + playback when `playing` flips.
  useEffect(() => {
    const clip = selectedClipRef.current;
    const now = timeRef.current;
    if (useYouTube) {
      const player = ytPlayerRef.current;
      if (!player || !ytReady) return;
      if (!playing) {
        try {
          player.pauseVideo();
        } catch {
          // Ignore.
        }
        return;
      }
      if (clip && (now < clip.start - 0.02 || now >= clip.end - 0.05)) {
        const startAt = clamp(clip.start, 0, Math.max(0, durationRef.current));
        try {
          player.seekTo(startAt, true);
        } catch {
          // Ignore.
        }
        onTimeChangeRef.current(startAt);
      } else if (!clip && now >= durationRef.current - 0.05) {
        try {
          player.seekTo(0, true);
        } catch {
          // Ignore.
        }
        onTimeChangeRef.current(0);
      }
      try {
        player.playVideo();
      } catch {
        onPlayingChangeRef.current(false);
      }
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (!playing) {
      video.pause();
      return;
    }
    if (clip && (now < clip.start - 0.02 || now >= clip.end - 0.05)) {
      const startAt = clamp(clip.start, 0, Math.max(0, durationRef.current));
      try {
        video.currentTime = startAt;
      } catch {
        // Ignore seeks before metadata is available.
      }
      onTimeChangeRef.current(startAt);
    } else if (!clip && now >= durationRef.current - 0.05) {
      try {
        video.currentTime = 0;
      } catch {
        // Ignore.
      }
      onTimeChangeRef.current(0);
    }
    const promise = video.play();
    if (promise && typeof promise.catch === "function") {
      void promise.catch(() => {
        onPlayingChangeRef.current(false);
      });
    }
  }, [playing, useYouTube, ytReady]);

  // While playing, mirror the player clock and stop at the selected clip end.
  useEffect(() => {
    if (!playing) return;
    if (useYouTube && !ytReady) return;
    let cancelled = false;
    let raf = 0;
    const tick = () => {
      if (cancelled) return;
      const clip = selectedClipRef.current;
      const limit = clip ? clip.end : durationRef.current;
      let t = 0;
      if (useYouTube) {
        const player = ytPlayerRef.current;
        if (!player) return;
        try {
          t = player.getCurrentTime();
        } catch {
          raf = requestAnimationFrame(tick);
          return;
        }
        if (!Number.isFinite(t)) {
          raf = requestAnimationFrame(tick);
          return;
        }
        if (limit > 0 && t >= limit - 0.03) {
          try {
            player.pauseVideo();
            player.seekTo(limit, true);
          } catch {
            // Ignore.
          }
          onTimeChangeRef.current(limit);
          onPlayingChangeRef.current(false);
          return;
        }
      } else {
        const video = videoRef.current;
        if (!video) return;
        t = video.currentTime;
        if (clip && t >= limit - 0.02) {
          video.pause();
          try {
            if (Number.isFinite(video.duration) && video.duration > 0) {
              video.currentTime = Math.min(limit, video.duration);
            }
          } catch {
            // Ignore.
          }
          onTimeChangeRef.current(limit);
          onPlayingChangeRef.current(false);
          return;
        }
        if (!clip && video.ended) {
          onTimeChangeRef.current(Math.min(t, durationRef.current));
          onPlayingChangeRef.current(false);
          return;
        }
      }
      onTimeChangeRef.current(t);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [playing, useYouTube, ytReady]);

  // Follow external clock changes (timeline clicks, trim buttons, skip).
  useEffect(() => {
    if (useYouTube) {
      const player = ytPlayerRef.current;
      if (!player || !ytReady) return;
      try {
        const playerTime = player.getCurrentTime();
        if (Number.isFinite(playerTime) && Math.abs(playerTime - currentTime) > 0.35) {
          player.seekTo(clamp(currentTime, 0, Math.max(0, duration)), true);
        }
      } catch {
        // Ignore seek failures.
      }
      return;
    }
    const video = videoRef.current;
    if (!video || video.readyState < 1) return;
    if (Math.abs(video.currentTime - currentTime) > 0.12) {
      try {
        video.currentTime = clamp(currentTime, 0, Math.max(0, duration));
      } catch {
        // Ignore seek failures.
      }
    }
  }, [currentTime, duration, useYouTube, ytReady]);

  const seekTo = useCallback(
    (time: number) => {
      const target = clamp(time, 0, Math.max(0, durationRef.current));
      if (useYouTube) {
        const player = ytPlayerRef.current;
        if (player && ytReady) {
          try {
            player.seekTo(target, true);
          } catch {
            // Ignore.
          }
        }
      } else {
        const video = videoRef.current;
        if (video && video.readyState >= 1) {
          try {
            const max = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : target;
            video.currentTime = clamp(target, 0, max);
          } catch {
            // Ignore.
          }
        }
      }
      onTimeChangeRef.current(target);
    },
    [useYouTube, ytReady],
  );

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
    if (useYouTube) {
      const player = ytPlayerRef.current;
      if (playing) onPlayingChangeRef.current(false);
      try {
        player?.pauseVideo();
      } catch {
        // Ignore pause failures.
      }
      try {
        const t = player?.getCurrentTime();
        if (typeof t === "number" && Number.isFinite(t)) exact = t;
      } catch {
        // Fall back to the mirrored clock.
      }
    } else {
      const video = videoRef.current;
      if (video) {
        if (playing) video.pause();
        if (Number.isFinite(video.currentTime)) exact = video.currentTime;
      }
      if (playing) onPlayingChangeRef.current(false);
    }
    onTimeChangeRef.current(exact);
    onCaptureFrame(exact);
  }, [onCaptureFrame, playing, useYouTube]);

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
              {useYouTube ? (
                <>
                  <div
                    ref={ytContainerRef}
                    className={cn(
                      "absolute [&_iframe]:pointer-events-none [&_iframe]:absolute [&_iframe]:inset-0 [&_iframe]:h-full [&_iframe]:w-full",
                      vertical && verticalFill === "crop"
                        ? "left-1/2 top-0 h-full -translate-x-1/2"
                        : "inset-0",
                    )}
                    style={
                      vertical && verticalFill === "crop"
                        ? {
                            width: `${Math.max(
                              100,
                              (srcW / Math.max(1, srcH)) / (outW / Math.max(1, outH)) * 100,
                            )}%`,
                          }
                        : blurred
                          ? { transform: foregroundTransform, transformOrigin: "center center" }
                          : undefined
                    }
                    aria-label="YouTube clip preview"
                  />
                  {!ytReady && !ytError && (
                    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-ink-900/80 text-xs text-slate-300">
                      <Spinner className="h-5 w-5" />
                      Loading YouTube preview…
                    </div>
                  )}
                  {ytError && (
                    <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-ink-900/90 p-4 text-center text-xs text-amber-200">
                      <Youtube className="h-6 w-6 text-rose-400" />
                      <span>{ytError}</span>
                      <a
                        href={`https://www.youtube.com/watch?v=${encodeURIComponent(youtubeId ?? "")}`}
                        target="_blank"
                        rel="noreferrer"
                        className="pointer-events-auto text-accent-soft underline"
                        onClick={(event) => event.stopPropagation()}
                      >
                        Open on YouTube
                      </a>
                    </div>
                  )}
                </>
              ) : (
                <video
                  ref={videoRef}
                  src={`/api/projects/${projectId}/video`}
                  poster={thumbnail || undefined}
                  preload="auto"
                  playsInline
                  className={cn(
                    "absolute inset-0 h-full w-full",
                    vertical && verticalFill === "crop"
                      ? "object-cover"
                      : "object-contain",
                    blurred && "drop-shadow-[0_12px_50px_rgba(0,0,0,0.65)]",
                  )}
                  style={
                    blurred
                      ? { transform: foregroundTransform, transformOrigin: "center center" }
                      : undefined
                  }
                  onLoadedMetadata={(event) => {
                    const video = event.currentTarget;
                    const target = clamp(
                      timeRef.current,
                      0,
                      Number.isFinite(video.duration) && video.duration > 0
                        ? video.duration
                        : Math.max(0, durationRef.current),
                    );
                    if (Math.abs(video.currentTime - target) > 0.05) {
                      try {
                        video.currentTime = target;
                      } catch {
                        // Ignore.
                      }
                    }
                  }}
                  onEnded={() => {
                    onPlayingChangeRef.current(false);
                    onTimeChangeRef.current(durationRef.current);
                  }}
                  onError={() => {
                    onPlayingChangeRef.current(false);
                  }}
                />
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
