"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Waves } from "lucide-react";
import type WaveSurfer from "wavesurfer.js";
import type RegionsPlugin from "wavesurfer.js/plugins/regions";
import type { Region } from "wavesurfer.js/plugins/regions";
import { clamp, formatClock, formatDuration, round } from "@/lib/format";
import type { Clip } from "@/lib/types";
import { SegmentedControl } from "./ui";

export interface TimelineProps {
  peaks: number[] | null;
  duration: number;
  clips: Clip[];
  selectedClipId: string | null;
  currentTime: number;
  onSeek: (time: number) => void;
  onSelectClip: (clipId: string) => void;
  onTrimClip: (clipId: string, start: number, end: number) => Promise<boolean>;
}

/**
 * wavesurfer.js v7 timeline rendered from precomputed peaks (no audio fetch).
 * The visible window is zoomed around the selected clip and shows clip regions
 * from the Regions plugin; the selected region's edges can be dragged to trim.
 */
export function Timeline({
  peaks,
  duration,
  clips,
  selectedClipId,
  currentTime,
  onSeek,
  onSelectClip,
  onTrimClip,
}: TimelineProps) {
  const [focusMode, setFocusMode] = useState<"clip" | "full">("clip");
  const [readyTick, setReadyTick] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const regionsRef = useRef<RegionsPlugin | null>(null);

  const selectedClip = useMemo(
    () => clips.find((clip) => clip.id === selectedClipId) ?? null,
    [clips, selectedClipId],
  );

  // Visible time window.
  const range = useMemo(() => {
    if (duration <= 0) return { start: 0, end: 0 };
    if (focusMode === "full" || !selectedClip) return { start: 0, end: duration };
    const clipLength = Math.max(0.1, selectedClip.end - selectedClip.start);
    const pad = Math.max(1.5, clipLength * 0.4);
    const start = Math.max(0, selectedClip.start - pad);
    const end = Math.min(duration, selectedClip.end + pad);
    return { start, end: Math.max(end, start + 0.1) };
  }, [duration, focusMode, selectedClip]);

  // Latest values captured for wavesurfer callbacks.
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  const selectedIdRef = useRef(selectedClipId);
  selectedIdRef.current = selectedClipId;
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;
  const onSelectRef = useRef(onSelectClip);
  onSelectRef.current = onSelectClip;
  const onTrimRef = useRef(onTrimClip);
  onTrimRef.current = onTrimClip;
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const durationRef = useRef(duration);
  durationRef.current = duration;

  // Slice the precomputed peaks to the visible window.
  const windowPeaks = useMemo(() => {
    if (!peaks || !peaks.length || duration <= 0) return null;
    const total = peaks.length;
    const from = Math.max(0, Math.min(total - 1, Math.floor((range.start / duration) * total)));
    const to = Math.max(from + 2, Math.min(total, Math.ceil((range.end / duration) * total)));
    const slice = peaks.slice(from, to);
    if (slice.length < 2) return null;
    // Ensure at least a tiny bit of data so wavesurfer draws a flat line.
    return slice;
  }, [peaks, duration, range.start, range.end]);

  // Create / recreate the wavesurfer instance whenever the time window changes.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !windowPeaks) return;
    let disposed = false;
    let ws: WaveSurfer | null = null;
    const span = Math.max(0.05, range.end - range.start);

    void (async () => {
      try {
        const [{ default: WaveSurferCtor }, { default: RegionsPluginCtor }] = await Promise.all([
          import("wavesurfer.js"),
          import("wavesurfer.js/plugins/regions"),
        ]);
        if (disposed || !containerRef.current) return;
        ws = WaveSurferCtor.create({
          container: containerRef.current,
          height: 72,
          waveColor: "#414b66",
          progressColor: "#a78bfa",
          cursorColor: "#f8fafc",
          cursorWidth: 2,
          peaks: [windowPeaks],
          duration: span,
          normalize: true,
          interact: true,
          dragToSeek: false,
          fillParent: true,
          autoScroll: false,
          autoCenter: false,
          hideScrollbar: true,
        });
        const regions = ws.registerPlugin(RegionsPluginCtor.create());
        wsRef.current = ws;
        regionsRef.current = regions;

        ws.on("interaction", (newTime: number) => {
          const window = rangeRef.current;
          const spanNow = Math.max(0.01, window.end - window.start);
          const target = window.start + clamp(newTime, 0, spanNow);
          onSeekRef.current(target);
        });

        ws.on("ready", () => {
          if (!disposed) setReadyTick((tick) => tick + 1);
        });

        // Do not stop propagation here: the click must also reach wavesurfer's
        // wrapper listener so clicking anywhere on the waveform seeks the video.
        regions.on("region-clicked", (region: Region) => {
          onSelectRef.current(region.id);
        });

        regions.on("region-updated", (region: Region) => {
          const clip = clipsRef.current.find((item) => item.id === region.id);
          if (!clip) return;
          const window = rangeRef.current;
          const newStart = round(clamp(window.start + region.start, 0, durationRef.current), 3);
          const newEnd = round(clamp(window.start + region.end, 0, durationRef.current), 3);
          if (Math.abs(newStart - clip.start) < 0.012 && Math.abs(newEnd - clip.end) < 0.012) {
            return;
          }
          void onTrimRef.current(region.id, newStart, newEnd).then((ok) => {
            if (!ok) drawRegionsRef.current?.();
          });
        });
      } catch (error) {
        console.error("Failed to initialise waveform", error);
      }
    })();

    return () => {
      disposed = true;
      if (wsRef.current === ws) wsRef.current = null;
      regionsRef.current = null;
      try {
        ws?.destroy();
      } catch {
        // Ignore teardown errors on unmount.
      }
    };
  }, [range.start, range.end, windowPeaks]);

  // Draw clip regions (selected clip is resizable for trimming).
  const drawRegions = useCallback(() => {
    const regions = regionsRef.current;
    const ws = wsRef.current;
    if (!regions || !ws) return;
    try {
      regions.clearRegions();
    } catch {
      return;
    }
    const window = rangeRef.current;
    const span = Math.max(0.05, window.end - window.start);
    for (const clip of clipsRef.current) {
      if (clip.end <= window.start || clip.start >= window.end) continue;
      const start = clamp(clip.start, window.start, window.end) - window.start;
      const end = clamp(clip.end, window.start, window.end) - window.start;
      if (end - start <= 0.01 || start >= span) continue;
      const active = clip.id === selectedIdRef.current;
      try {
        regions.addRegion({
          id: clip.id,
          start,
          end: Math.min(end, span),
          color: active
            ? "rgba(139, 92, 246, 0.30)"
            : clip.selected
              ? "rgba(56, 189, 248, 0.13)"
              : "rgba(148, 163, 184, 0.07)",
          drag: false,
          resize: active,
          resizeStart: active,
          resizeEnd: active,
          minLength: 0.5,
        });
      } catch (error) {
        console.warn("Could not add region", error);
      }
    }
  }, []);
  const drawRegionsRef = useRef(drawRegions);
  drawRegionsRef.current = drawRegions;

  useEffect(() => {
    if (!wsRef.current || !regionsRef.current) return;
    drawRegions();
  }, [clips, selectedClipId, readyTick, range.start, range.end, windowPeaks, drawRegions]);

  // Keep the waveform cursor in sync with the preview clock.
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws) return;
    const span = Math.max(0.01, range.end - range.start);
    const total = ws.getDuration();
    if (!total || !Number.isFinite(total) || total <= 0) return;
    const relative = clamp(currentTime - range.start, 0, span);
    try {
      ws.setTime(relative);
    } catch {
      // Ignore seeking before the waveform is ready.
    }
  }, [currentTime, range.start, range.end, readyTick]);

  return (
    <div className="shrink-0 rounded-2xl border border-white/5 bg-ink-900/60 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Waves className="h-3.5 w-3.5 text-accent-soft" />
          <span className="font-medium text-slate-300">Timeline</span>
          <span className="hidden font-mono text-[11px] text-slate-500 sm:inline">
            {formatClock(range.start, true)} – {formatClock(range.end, true)}
          </span>
        </div>
        <SegmentedControl<"clip" | "full">
          size="sm"
          value={focusMode}
          onChange={setFocusMode}
          options={[
            { value: "clip", label: "Focus clip", title: "Zoom the waveform around the selected clip" },
            { value: "full", label: "Full video", title: "Show the whole video timeline" },
          ]}
        />
      </div>

      <div className="relative min-h-[84px]">
        {!windowPeaks ? (
          <div className="flex h-[84px] items-center justify-center rounded-lg border border-dashed border-white/5 bg-black/20 text-xs text-slate-500">
            {peaks ? "No audio waveform available for this video" : "Loading waveform…"}
          </div>
        ) : (
          <div ref={containerRef} className="w-full select-none" style={{ minHeight: 84 }} />
        )}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-slate-500">
        <span>Click to seek · drag the highlighted clip edges to trim</span>
        {selectedClip && (
          <span className="font-mono text-slate-400">
            {formatClock(selectedClip.start, true)} → {formatClock(selectedClip.end, true)} ·{" "}
            {formatDuration(selectedClip.end - selectedClip.start)}
          </span>
        )}
      </div>
    </div>
  );
}
