"use client";

import { useEffect, useState } from "react";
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
import type { CaptionDoc, Clip, DetectionParams } from "@/lib/types";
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
  { key: "max_clips", label: "Max clips", min: 1, max: 30, step: 1, format: (v) => `${v}` },
  { key: "min_duration", label: "Min clip length", min: 3, max: 120, step: 1, format: (v) => `${v}s` },
  { key: "pre_pad", label: "Lead-in", min: 0, max: 60, step: 1, format: (v) => `${v}s` },
  { key: "post_pad", label: "Lead-out", min: 0, max: 60, step: 1, format: (v) => `${v}s` },
  { key: "min_gap", label: "Min gap between clips", min: 0, max: 60, step: 1, format: (v) => `${v}s` },
];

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
  busy,
  duration,
}: ClipListProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const moveClip = (from: number, to: number) => {
    if (from === to || to < 0 || to >= clips.length) return;
    if (busy || detecting) return;
    const next = [...clips];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onReorder(next.map((clip) => clip.id));
  };

  const reorderDisabled = !!busy || detecting;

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
              {detection.max_clips} max · {detection.min_duration}s min
            </span>
          </button>

          {settingsOpen && (
            <div className="space-y-3 px-3.5 pb-3.5 animate-fade-in">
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
              disabled={detecting || !duration || busy}
              className="btn-primary w-full py-2 text-xs"
              title="Analyze audio energy (and heatmap) and replace the current clips"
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
            clips.map((clip, index) => (
              <ClipCard
                key={clip.id}
                clip={clip}
                index={index}
                selected={clip.id === selectedClipId}
                caption={captions[clip.id]}
                onSelect={onSelect}
                onToggleSelected={onToggleSelected}
                onRename={onRename}
                onTrim={onTrim}
                onDelete={onDelete}
                onMoveUp={() => moveClip(index, index - 1)}
                onMoveDown={() => moveClip(index, index + 1)}
                canMoveUp={index > 0}
                canMoveDown={index < clips.length - 1}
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
