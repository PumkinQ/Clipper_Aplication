"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Captions,
  ChevronDown,
  ChevronRight,
  Clock,
  Flame,
  GripVertical,
  Plus,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { cn, formatClock, formatDuration, formatTimeInput, parseTimeInput } from "@/lib/format";
import type {
  CaptionDoc,
  Clip,
  DetectionParams,
  DetectionPriority,
  DetectionSection,
} from "@/lib/types";
import { CheckMark, ProgressBar, Slider, Spinner, Toggle } from "./ui";

const DETECTION_KEYS: Array<{
  key: keyof DetectionParams;
  label: string;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  hint?: string;
}> = [
  { key: "sensitivity", label: "Sensitivity", min: 5, max: 95, step: 1, format: (v) => `${v}%`, hint: "Lower finds more peaks" },
  { key: "min_duration", label: "Min clip length", min: 3, max: 120, step: 1, format: (v) => `${v}s` },
  { key: "pre_pad", label: "Lead-in", min: 0, max: 60, step: 1, format: (v) => `${v}s` },
  { key: "post_pad", label: "Lead-out", min: 0, max: 60, step: 1, format: (v) => `${v}s` },
  { key: "min_gap", label: "Min gap between clips", min: 0, max: 60, step: 1, format: (v) => `${v}s` },
];

const MAX_CLIP_PRESETS: Array<number | "all"> = [5, 10, 20, 30, 50, "all"];

const SECTION_OPTIONS: Array<{ value: DetectionSection; label: string; short: string }> = [
  { value: "full", label: "Full Video (0–100%)", short: "Full" },
  { value: "front", label: "Front / Beginning (first 33%)", short: "Front" },
  { value: "middle", label: "Middle (33–66%)", short: "Middle" },
  { value: "back", label: "Back / End (last 33%)", short: "Back" },
  { value: "custom", label: "Custom Range", short: "Custom" },
];

const PRIORITY_OPTIONS: Array<{ value: DetectionPriority; label: string; hint: string }> = [
  {
    value: "hype",
    label: "Most Hype (Highest Score)",
    hint: "Take the highest-scoring moments, then show them in timeline order.",
  },
  {
    value: "earliest",
    label: "Earliest (Front First)",
    hint: "Take the first clips in the chosen section.",
  },
  {
    value: "middle",
    label: "Middle Focused",
    hint: "Prefer clips closest to the center of the chosen section.",
  },
  {
    value: "latest",
    label: "Latest (Back First)",
    hint: "Take the last clips in the chosen section.",
  },
  {
    value: "evenly",
    label: "Evenly Spread",
    hint: "Split the section into N equal buckets (N = Max clips) and keep the most hype moment in each.",
  },
];

function maxClipsIsAll(value: DetectionParams["max_clips"]): boolean {
  return value === "all" || Number(value) === 0;
}

function normalizedMaxClips(value: DetectionParams["max_clips"]): number | "all" {
  if (maxClipsIsAll(value)) return "all";
  const numeric = Math.round(Number(value));
  if (!Number.isFinite(numeric) || numeric <= 0) return "all";
  return Math.min(100, Math.max(1, numeric));
}

/** Compact "MM:SS"/"H:MM:SS" label for custom range timestamp inputs. */
function formatRangeTimestamp(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  const secStr = Number.isInteger(secs) ? pad(secs) : secs.toFixed(1).padStart(4, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${secStr}` : `${minutes}:${secStr}`;
}

interface ClipCardProps {
  clip: Clip;
  index: number;
  selected: boolean;
  caption: CaptionDoc | undefined;
  onSelect: (clipId: string) => void;
  onToggleSelected: (clipId: string) => void;
  onRename: (clipId: string, label: string) => void;
  onTrim: (clipId: string, start: number, end: number) => Promise<boolean>;
  onDelete: (clipId: string) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  dragging: boolean;
  dragOver: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOver: () => void;
  onDragLeave: () => void;
  onDrop: () => void;
  disabled?: boolean;
}

function ClipCard({
  clip,
  index,
  selected,
  caption,
  onSelect,
  onToggleSelected,
  onRename,
  onTrim,
  onDelete,
  onMoveUp,
  onMoveDown,
  canMoveUp,
  canMoveDown,
  dragging,
  dragOver,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
  disabled,
}: ClipCardProps) {
  const [labelDraft, setLabelDraft] = useState(clip.label);
  const [startDraft, setStartDraft] = useState(formatTimeInput(clip.start));
  const [endDraft, setEndDraft] = useState(formatTimeInput(clip.end));
  const [savingTimes, setSavingTimes] = useState(false);

  useEffect(() => {
    setLabelDraft(clip.label);
  }, [clip.label]);

  useEffect(() => {
    setStartDraft(formatTimeInput(clip.start));
    setEndDraft(formatTimeInput(clip.end));
  }, [clip.start, clip.end]);

  const resetTimes = () => {
    setStartDraft(formatTimeInput(clip.start));
    setEndDraft(formatTimeInput(clip.end));
  };

  const commitLabel = () => {
    const next = labelDraft.trim();
    if (!next) {
      setLabelDraft(clip.label);
      return;
    }
    if (next !== clip.label) onRename(clip.id, next);
  };

  const commitTimes = async () => {
    if (savingTimes) return;
    const start = parseTimeInput(startDraft);
    const end = parseTimeInput(endDraft);
    if (start === null || end === null) {
      resetTimes();
      return;
    }
    if (Math.abs(start - clip.start) < 0.001 && Math.abs(end - clip.end) < 0.001) {
      resetTimes();
      return;
    }
    setSavingTimes(true);
    const ok = await onTrim(clip.id, start, end);
    setSavingTimes(false);
    if (!ok) resetTimes();
  };

  const scorePercent = Math.round(Math.min(1, Math.max(0, clip.score || 0)) * 100);

  return (
    <div
      role="button"
      tabIndex={0}
      draggable={!disabled}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        try {
          event.dataTransfer.setData("text/plain", clip.id);
        } catch {
          // Ignore browsers that restrict custom drag data.
        }
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onDragOver={(event) => {
        if (!disabled) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          onDragOver();
        }
      }}
      onDragLeave={onDragLeave}
      onDrop={(event) => {
        event.preventDefault();
        onDrop();
      }}
      onClick={() => onSelect(clip.id)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(clip.id);
        }
      }}
      className={cn(
        "cursor-pointer rounded-xl border p-2.5 transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
        selected
          ? "border-accent/60 bg-accent/[0.09] shadow-[0_0_0_1px_rgba(139,92,246,0.25),0_8px_26px_rgba(0,0,0,0.25)]"
          : "border-white/[0.06] bg-white/[0.025] hover:border-white/15 hover:bg-white/[0.05]",
        !clip.selected && "opacity-70",
        dragging && "opacity-40",
        dragOver && "ring-2 ring-accent/70 ring-offset-2 ring-offset-ink-950",
      )}
    >
      <div className="flex items-center gap-2">
        <span
          className="cursor-grab text-slate-600 transition hover:text-slate-300 active:cursor-grabbing"
          title="Drag to reorder the compilation"
          aria-hidden
        >
          <GripVertical className="h-3.5 w-3.5" />
        </span>
        <span
          className={cn(
            "flex h-5 min-w-[20px] items-center justify-center rounded-md px-1 font-mono text-[10px] font-bold",
            selected ? "bg-accent text-white" : "bg-white/[0.07] text-slate-400",
          )}
        >
          {index + 1}
        </span>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onToggleSelected(clip.id);
          }}
          className="flex items-center gap-1.5 rounded-md px-1 py-0.5 text-[10px] font-medium text-slate-400 transition hover:bg-white/[0.06] hover:text-slate-200"
          title="Include or exclude this clip from transcription and export"
        >
          <CheckMark checked={clip.selected} />
          Include
        </button>
        {clip.score > 0 && (
          <span
            className="ml-auto inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300"
            title={`Highlight score ${scorePercent}%`}
          >
            <Flame className="h-2.5 w-2.5" />
            {scorePercent}
          </span>
        )}
        <div className={cn("flex items-center gap-0.5", clip.score <= 0 && "ml-auto")}>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onMoveUp();
            }}
            disabled={disabled || !canMoveUp}
            className="rounded-md p-1 text-slate-500 transition hover:bg-white/[0.08] hover:text-slate-200 disabled:opacity-25 disabled:hover:bg-transparent"
            title="Move clip up (earlier in compilation)"
            aria-label={`Move ${clip.label} up`}
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onMoveDown();
            }}
            disabled={disabled || !canMoveDown}
            className="rounded-md p-1 text-slate-500 transition hover:bg-white/[0.08] hover:text-slate-200 disabled:opacity-25 disabled:hover:bg-transparent"
            title="Move clip down (later in compilation)"
            aria-label={`Move ${clip.label} down`}
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onDelete(clip.id);
            }}
            disabled={disabled}
            className="rounded-md p-1 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40"
            title="Delete clip"
            aria-label={`Delete clip ${clip.label}`}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {selected ? (
        <input
          value={labelDraft}
          onChange={(event) => setLabelDraft(event.target.value)}
          onClick={(event) => event.stopPropagation()}
          onBlur={commitLabel}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              (event.target as HTMLInputElement).blur();
            }
          }}
          maxLength={80}
          className="mt-2 w-full rounded-md border border-white/10 bg-black/30 px-2 py-1 text-sm font-semibold text-white outline-none transition focus:border-accent/60"
          aria-label="Clip label"
        />
      ) : (
        <div className="mt-2 truncate text-sm font-semibold text-slate-100">{clip.label}</div>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-slate-400">
        <span className="inline-flex items-center gap-1 font-mono">
          <Clock className="h-3 w-3 text-slate-500" />
          {formatClock(clip.start, true)} → {formatClock(clip.end, true)}
        </span>
        <span className="rounded bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
          {formatDuration(clip.end - clip.start)}
        </span>
        {caption ? (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300"
            title={`${caption.segments.length} caption segment(s)${caption.edited ? " · manually edited" : ""}`}
          >
            <Captions className="h-2.5 w-2.5" />
            {caption.segments.length} lines
            {caption.edited ? " · edited" : ""}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[10px] text-slate-500">
            <Captions className="h-2.5 w-2.5" />
            No captions
          </span>
        )}
      </div>

      {selected && (
        <div
          className="mt-2.5 grid grid-cols-2 gap-2 border-t border-white/5 pt-2.5"
          onClick={(event) => event.stopPropagation()}
        >
          <label className="block">
            <span className="label mb-1 block text-[10px]">Start</span>
            <input
              value={startDraft}
              onChange={(event) => setStartDraft(event.target.value)}
              onBlur={() => void commitTimes()}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  (event.target as HTMLInputElement).blur();
                }
                if (event.key === "Escape") resetTimes();
              }}
              disabled={savingTimes}
              spellCheck={false}
              className="input px-2 py-1 font-mono text-xs"
              aria-label="Clip start time"
            />
          </label>
          <label className="block">
            <span className="label mb-1 block text-[10px]">End</span>
            <input
              value={endDraft}
              onChange={(event) => setEndDraft(event.target.value)}
              onBlur={() => void commitTimes()}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  (event.target as HTMLInputElement).blur();
                }
                if (event.key === "Escape") resetTimes();
              }}
              disabled={savingTimes}
              spellCheck={false}
              className="input px-2 py-1 font-mono text-xs"
              aria-label="Clip end time"
            />
          </label>
        </div>
      )}
    </div>
  );
}

export interface ClipListProps {
  clips: Clip[];
  selectedClipId: string | null;
  captions: Record<string, CaptionDoc>;
  detection: DetectionParams;
  onDetectionChange: (patch: Partial<DetectionParams>) => void;
  onDetect: () => void;
  detecting: boolean;
  detectProgress: number;
  detectMessage: string;
  heatmapAvailable: boolean;
  onSelect: (clipId: string) => void;
  onToggleSelected: (clipId: string) => void;
  onRename: (clipId: string, label: string) => void;
  onTrim: (clipId: string, start: number, end: number) => Promise<boolean>;
  onDelete: (clipId: string) => void;
  onAddClip: () => void;
  canAddClip: boolean;
  adding: boolean;
  onReorder: (clipIds: string[]) => void;
  onBulkSelect: (mode: "all" | "none" | "top", topN?: number) => void;
  busy?: boolean;
  duration: number;
}

export function ClipList({
  clips,
  selectedClipId,
  captions,
  detection,
  onDetectionChange,
  onDetect,
  detecting,
  detectProgress,
  detectMessage,
  heatmapAvailable,
  onSelect,
  onToggleSelected,
  onRename,
  onTrim,
  onDelete,
  onAddClip,
  canAddClip,
  adding,
  onReorder,
  onBulkSelect,
  busy,
  duration,
}: ClipListProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [sortMode, setSortMode] = useState<"timeline" | "hype">("timeline");
  const [topN, setTopN] = useState(10);
  const [customStartDraft, setCustomStartDraft] = useState(() =>
    detection.custom_start != null ? formatRangeTimestamp(detection.custom_start) : "",
  );
  const [customEndDraft, setCustomEndDraft] = useState(() =>
    detection.custom_end != null ? formatRangeTimestamp(detection.custom_end) : "",
  );

  const maxAll = maxClipsIsAll(detection.max_clips);
  const maxClipsValue = normalizedMaxClips(detection.max_clips);

  useEffect(() => {
    const limit = detection.max_clips === "all" ? 10 : Math.min(100, Math.max(1, Number(detection.max_clips) || 10));
    setTopN(limit);
  }, [detection.max_clips]);

  useEffect(() => {
    setCustomStartDraft(
      detection.custom_start != null ? formatRangeTimestamp(detection.custom_start) : "",
    );
  }, [detection.custom_start]);

  useEffect(() => {
    setCustomEndDraft(
      detection.custom_end != null ? formatRangeTimestamp(detection.custom_end) : "",
    );
  }, [detection.custom_end]);

  const commitCustomTime = (which: "start" | "end") => {
    const draft = which === "start" ? customStartDraft : customEndDraft;
    const current = which === "start" ? detection.custom_start : detection.custom_end;
    const resetDraft = () =>
      which === "start"
        ? setCustomStartDraft(current != null ? formatRangeTimestamp(current) : "")
        : setCustomEndDraft(current != null ? formatRangeTimestamp(current) : "");
    const text = draft.trim();
    if (!text) {
      if (current != null) onDetectionChange(which === "start" ? { custom_start: null } : { custom_end: null });
      return;
    }
    const parsed = parseTimeInput(text);
    if (parsed === null) {
      resetDraft();
      return;
    }
    const rounded = Math.round(parsed * 1000) / 1000;
    if (current === null || Math.abs(current - rounded) > 0.0005) {
      onDetectionChange(which === "start" ? { custom_start: rounded } : { custom_end: rounded });
    }
    if (which === "start") setCustomStartDraft(formatRangeTimestamp(rounded));
    else setCustomEndDraft(formatRangeTimestamp(rounded));
  };

  const customRangeInvalid =
    detection.section === "custom" &&
    detection.custom_start != null &&
    detection.custom_end != null &&
    detection.custom_end <= detection.custom_start;

  const selectedCount = useMemo(() => clips.filter((clip) => clip.selected).length, [clips]);
  const visibleClips = useMemo(() => {
    const indexed = clips.map((clip, index) => ({ clip, index }));
    if (sortMode === "hype") {
      indexed.sort(
        (a, b) =>
          (b.clip.score || 0) - (a.clip.score || 0) ||
          a.clip.start - b.clip.start ||
          a.index - b.index,
      );
    }
    return indexed;
  }, [clips, sortMode]);

  const moveClip = (from: number, to: number) => {
    if (from === to || to < 0 || to >= clips.length) return;
    if (busy || detecting || sortMode !== "timeline") return;
    const next = [...clips];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onReorder(next.map((clip) => clip.id));
  };

  const reorderDisabled = !!busy || detecting || sortMode !== "timeline";
  const bulkDisabled = !!busy || detecting || clips.length === 0;
  const effectiveTopN = Math.max(1, Math.min(clips.length || 1, Math.round(topN) || 1));
  const sectionShort =
    SECTION_OPTIONS.find((option) => option.value === detection.section)?.short ?? "Full";
  const priorityHint =
    PRIORITY_OPTIONS.find((option) => option.value === detection.priority)?.hint ?? "";

  return (
    <div className="panel flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/5 px-3.5 py-3">
        <div className="flex items-center gap-2">
          <Flame className="h-4 w-4 text-amber-400" />
          <span className="text-sm font-semibold text-white">Clips</span>
          <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
            {clips.length}
          </span>
        </div>
        <button
          type="button"
          onClick={onAddClip}
          disabled={!canAddClip || adding || detecting || busy}
          className="btn-secondary px-2.5 py-1.5 text-xs"
          title={
            canAddClip
              ? "Add a custom clip in the next free gap at the playhead"
              : "No free gap long enough for another clip"
          }
        >
          {adding ? <Spinner className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
          Add clip
        </button>
      </div>

      {detecting && (
        <div className="shrink-0 space-y-1.5 border-b border-white/5 bg-accent/[0.06] px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="truncate text-slate-300">{detectMessage || "Detecting highlights…"}</span>
            <span className="font-mono text-slate-400">{Math.round(detectProgress)}%</span>
          </div>
          <ProgressBar value={detectProgress} />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* detection settings */}
        <div className="border-b border-white/5">
          <button
            type="button"
            onClick={() => setSettingsOpen((open) => !open)}
            className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-slate-300 transition hover:bg-white/[0.03]"
          >
            {settingsOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-slate-500" />
            )}
            <SlidersHorizontal className="h-3.5 w-3.5 text-accent-soft" />
            Detection settings
            <span className="ml-auto font-mono text-[10px] text-slate-500">
              {maxAll ? "All" : `${maxClipsValue} max`} · {sectionShort} · {detection.min_duration}s min
            </span>
          </button>

          {settingsOpen && (
            <div className="space-y-3 px-3.5 pb-3.5 animate-fade-in">
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-slate-300">Max clips</span>
                  <span className="font-mono text-[10px] text-slate-500">
                    {maxAll ? "All peaks" : `${maxClipsValue} clips`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={100}
                    step={1}
                    inputMode="numeric"
                    aria-label="Max clips"
                    placeholder="All"
                    value={maxAll ? "" : String(maxClipsValue)}
                    disabled={detecting}
                    onChange={(event) => {
                      const raw = event.target.value.trim();
                      if (raw === "" || Number(raw) === 0) {
                        onDetectionChange({ max_clips: "all" });
                        return;
                      }
                      const parsed = Math.round(Number(raw));
                      if (!Number.isFinite(parsed)) return;
                      onDetectionChange({ max_clips: Math.min(100, Math.max(1, parsed)) });
                    }}
                    className="input w-[74px] px-2 py-1.5 font-mono text-xs"
                  />
                  <span className="text-[10px] leading-snug text-slate-500">
                    1–100 clips · empty or 0 = every peak above sensitivity
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {MAX_CLIP_PRESETS.map((preset) => {
                    const active =
                      preset === "all" ? maxAll : !maxAll && maxClipsValue === preset;
                    return (
                      <button
                        key={String(preset)}
                        type="button"
                        onClick={() => onDetectionChange({ max_clips: preset })}
                        disabled={detecting}
                        className={cn(
                          "rounded-md border px-2 py-1 text-[10px] font-semibold transition disabled:opacity-40",
                          active
                            ? "border-accent/60 bg-accent/20 text-white"
                            : "border-white/10 bg-white/[0.03] text-slate-400 hover:border-white/20 hover:text-slate-200",
                        )}
                        title={
                          preset === "all"
                            ? "Keep every peak above the sensitivity threshold"
                            : `Detect up to ${preset} clips`
                        }
                      >
                        {preset === "all" ? "All" : preset}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid gap-2">
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-300">Section</span>
                  <select
                    aria-label="Detection section"
                    value={detection.section}
                    disabled={detecting}
                    onChange={(event) =>
                      onDetectionChange({ section: event.target.value as DetectionSection })
                    }
                    className="input w-full px-2 py-1.5 text-xs"
                  >
                    {SECTION_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>

                {detection.section === "custom" && (
                  <div className="rounded-lg border border-white/10 bg-black/20 p-2">
                    <div className="grid grid-cols-2 gap-2">
                      <label className="block">
                        <span className="label mb-1 block text-[10px]">Start (optional)</span>
                        <input
                          value={customStartDraft}
                          onChange={(event) => setCustomStartDraft(event.target.value)}
                          onBlur={() => commitCustomTime("start")}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              (event.target as HTMLInputElement).blur();
                            }
                            if (event.key === "Escape") {
                              setCustomStartDraft(
                                detection.custom_start != null
                                  ? formatRangeTimestamp(detection.custom_start)
                                  : "",
                              );
                            }
                          }}
                          disabled={detecting}
                          spellCheck={false}
                          placeholder="00:40:00"
                          aria-label="Custom range start"
                          className="input px-2 py-1.5 font-mono text-xs"
                        />
                      </label>
                      <label className="block">
                        <span className="label mb-1 block text-[10px]">End (optional)</span>
                        <input
                          value={customEndDraft}
                          onChange={(event) => setCustomEndDraft(event.target.value)}
                          onBlur={() => commitCustomTime("end")}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              (event.target as HTMLInputElement).blur();
                            }
                            if (event.key === "Escape") {
                              setCustomEndDraft(
                                detection.custom_end != null
                                  ? formatRangeTimestamp(detection.custom_end)
                                  : "",
                              );
                            }
                          }}
                          disabled={detecting}
                          spellCheck={false}
                          placeholder="01:20:00"
                          aria-label="Custom range end"
                          className="input px-2 py-1.5 font-mono text-xs"
                        />
                      </label>
                    </div>
                    <p className="mt-1.5 text-[10px] leading-snug text-slate-500">
                      Timestamps like 00:40:00 or 40:00. Leave a field empty to use the video start/end.
                    </p>
                    {customRangeInvalid && (
                      <p className="mt-1 text-[10px] font-medium text-amber-300">
                        Custom range end must be after its start.
                      </p>
                    )}
                  </div>
                )}

                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-300">Priority</span>
                  <select
                    aria-label="Detection priority"
                    value={detection.priority}
                    disabled={detecting}
                    onChange={(event) =>
                      onDetectionChange({ priority: event.target.value as DetectionPriority })
                    }
                    className="input w-full px-2 py-1.5 text-xs"
                  >
                    {PRIORITY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[10px] leading-snug text-slate-500">{priorityHint}</p>
                </label>
              </div>

              {DETECTION_KEYS.map((item) => (
                <Slider
                  key={item.key}
                  label={item.label}
                  hint={item.hint}
                  min={item.min}
                  max={item.max}
                  step={item.step}
                  value={Number(detection[item.key])}
                  display={item.format(Number(detection[item.key]))}
                  disabled={detecting}
                  onChange={(value) => onDetectionChange({ [item.key]: value } as Partial<DetectionParams>)}
                />
              ))}
              <Toggle
                checked={detection.use_heatmap && heatmapAvailable}
                disabled={detecting || !heatmapAvailable}
                onChange={(value) => onDetectionChange({ use_heatmap: value })}
                label="Fuse YouTube Most-replayed heatmap"
                hint={
                  heatmapAvailable
                    ? "Boost audio peaks inside hot replay regions and add heatmap-only candidates."
                    : "Not available for this video (only YouTube sources with a heatmap have it)."
                }
              />
              <Slider
                label="Heatmap weight"
                min={0}
                max={1}
                step={0.05}
                value={detection.heatmap_weight}
                display={`${Math.round(detection.heatmap_weight * 100)}%`}
                disabled={detecting || !heatmapAvailable || !detection.use_heatmap}
                onChange={(value) => onDetectionChange({ heatmap_weight: value })}
              />
            </div>
          )}

          <div className="px-3.5 pb-3">
            <button
              type="button"
              onClick={onDetect}
              disabled={detecting || !duration || busy || customRangeInvalid}
              className="btn-primary w-full py-2 text-xs"
              title={
                customRangeInvalid
                  ? "Custom range end must be after its start"
                  : clips.length
                    ? "Re-run detection with the current settings and replace the clip list"
                    : "Analyze audio energy (and heatmap) and create clips"
              }
            >
              {detecting ? <Spinner className="h-3.5 w-3.5" /> : <Flame className="h-3.5 w-3.5" />}
              {detecting ? "Detecting…" : clips.length ? "Re-detect highlights" : "Detect highlights"}
            </button>
            {clips.length > 0 && (
              <p className="mt-1.5 text-center text-[10px] leading-snug text-slate-500">
                Re-detecting replaces the clip list and removes captions for removed clips.
              </p>
            )}
          </div>
        </div>

        {/* sort + bulk selection */}
        {clips.length > 0 && (
          <div className="space-y-2 border-b border-white/5 bg-white/[0.015] px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Sort
              </span>
              <div className="flex rounded-lg border border-white/10 bg-black/25 p-0.5" role="group" aria-label="Clip list sort">
                <button
                  type="button"
                  onClick={() => setSortMode("timeline")}
                  aria-pressed={sortMode === "timeline"}
                  className={cn(
                    "rounded-md px-2 py-1 text-[10px] font-medium transition",
                    sortMode === "timeline"
                      ? "bg-accent/25 text-white"
                      : "text-slate-400 hover:text-slate-200",
                  )}
                  title="Show clips in timeline order"
                >
                  Timeline Order
                </button>
                <button
                  type="button"
                  onClick={() => setSortMode("hype")}
                  aria-pressed={sortMode === "hype"}
                  className={cn(
                    "rounded-md px-2 py-1 text-[10px] font-medium transition",
                    sortMode === "hype"
                      ? "bg-accent/25 text-white"
                      : "text-slate-400 hover:text-slate-200",
                  )}
                  title="Show the highest-scoring clips first"
                >
                  Most Hype First
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => onBulkSelect("all")}
                disabled={bulkDisabled}
                className="btn-secondary px-2 py-1 text-[10px]"
                title="Include every clip"
              >
                Select All
              </button>
              <button
                type="button"
                onClick={() => onBulkSelect("none")}
                disabled={bulkDisabled}
                className="btn-secondary px-2 py-1 text-[10px]"
                title="Exclude every clip"
              >
                Deselect All
              </button>
              <span
                className="ml-auto font-mono text-[10px] text-slate-500"
                title="Included clips / total clips"
              >
                {selectedCount}/{clips.length}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={1}
                max={Math.max(1, clips.length)}
                step={1}
                aria-label="Keep top N count"
                value={topN}
                disabled={bulkDisabled}
                onChange={(event) => {
                  const raw = event.target.value.trim();
                  if (raw === "") {
                    setTopN(1);
                    return;
                  }
                  const parsed = Math.round(Number(raw));
                  if (Number.isFinite(parsed)) setTopN(Math.max(1, Math.min(100, parsed)));
                }}
                onBlur={() => setTopN(effectiveTopN)}
                className="input w-14 px-2 py-1 text-center font-mono text-[10px]"
                title="Number of top-scoring clips to keep included"
              />
              <button
                type="button"
                onClick={() => onBulkSelect("top", effectiveTopN)}
                disabled={bulkDisabled}
                className="btn-secondary flex-1 px-2 py-1 text-[10px]"
                title="Include only the N highest-scoring clips and exclude the rest"
              >
                <Flame className="h-3 w-3" />
                Keep Top N Hype
              </button>
            </div>

            {sortMode === "hype" && (
              <p className="text-[10px] leading-snug text-slate-500">
                Sorted by highlight score. Switch to Timeline Order to reorder or drag clips.
              </p>
            )}
          </div>
        )}

        {/* clip cards */}
        <div className="space-y-2 p-2.5">
          {clips.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 bg-black/20 px-3 py-7 text-center">
              <div className="text-xs font-medium text-slate-300">No clips yet</div>
              <p className="mx-auto mt-1 max-w-[210px] text-[11px] leading-relaxed text-slate-500">
                Run highlight detection, or add a custom clip at the current playhead position.
              </p>
              <button
                type="button"
                onClick={onDetect}
                disabled={detecting || !duration || busy}
                className="btn-secondary mt-3 px-3 py-1.5 text-xs"
              >
                <Flame className="h-3.5 w-3.5" />
                Detect highlights
              </button>
            </div>
          ) : (
            visibleClips.map(({ clip, index }, displayIndex) => (
              <ClipCard
                key={clip.id}
                clip={clip}
                index={displayIndex}
                selected={clip.id === selectedClipId}
                caption={captions[clip.id]}
                onSelect={onSelect}
                onToggleSelected={onToggleSelected}
                onRename={onRename}
                onTrim={onTrim}
                onDelete={onDelete}
                onMoveUp={() => moveClip(index, index - 1)}
                onMoveDown={() => moveClip(index, index + 1)}
                canMoveUp={sortMode === "timeline" && index > 0}
                canMoveDown={sortMode === "timeline" && index < clips.length - 1}
                dragging={dragIndex === index}
                dragOver={dragOverIndex === index && dragIndex !== null && dragIndex !== index}
                onDragStart={() => setDragIndex(index)}
                onDragEnd={() => {
                  setDragIndex(null);
                  setDragOverIndex(null);
                }}
                onDragOver={() => {
                  if (dragOverIndex !== index) setDragOverIndex(index);
                }}
                onDragLeave={() => {
                  if (dragOverIndex === index) setDragOverIndex(null);
                }}
                onDrop={() => {
                  if (dragIndex !== null) moveClip(dragIndex, index);
                  setDragIndex(null);
                  setDragOverIndex(null);
                }}
                disabled={reorderDisabled}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}
