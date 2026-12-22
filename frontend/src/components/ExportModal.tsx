"use client";

import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Captions,
  CheckCircle2,
  Download,
  Film,
  FolderOpen,
  Layers,
  RefreshCw,
  Rocket,
  Sparkles,
  Smartphone,
  Monitor,
  Trash2,
} from "lucide-react";
import { TRANSITIONS } from "@/lib/defaults";
import { cn, formatBytes, formatClock, formatDuration } from "@/lib/format";
import type {
  AspectRatio,
  CaptionDoc,
  CaptionStyle,
  Clip,
  ExportEntry,
  ExportJobResult,
  ExportMode,
  ExportSettings,
  TransitionName,
  VerticalFill,
} from "@/lib/types";
import {
  ConfirmDialog,
  Modal,
  ProgressBar,
  SegmentedControl,
  Slider,
  Spinner,
  Toggle,
} from "./ui";

function shortDate(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export interface ExportModalProps {
  open: boolean;
  onClose: () => void;
  projectId: string;
  width: number;
  height: number;
  fps: number;
  clips: Clip[];
  captions: Record<string, CaptionDoc>;
  style: CaptionStyle;
  settings: ExportSettings;
  onSettingsChange: (patch: Partial<ExportSettings>) => void;
  exporting: boolean;
  exportPhase?: "idle" | "download" | "render";
  exportProgress: number;
  exportMessage: string;
  exportError: string | null;
  exportResult: ExportJobResult | null;
  exports: ExportEntry[];
  outputDir: string | null;
  exportsLoading: boolean;
  onStart: () => void;
  onDownloadSubtitles: (format: "srt" | "ass", clipId?: string | null) => Promise<boolean>;
  onDeleteExport: (filename: string) => Promise<boolean>;
  onOpenFolder: () => void;
  onRefreshExports: () => void;
}

export function ExportModal({
  open,
  onClose,
  projectId,
  width,
  height,
  fps,
  clips,
  captions,
  style,
  settings,
  onSettingsChange,
  exporting,
  exportPhase = "idle",
  exportProgress,
  exportMessage,
  exportError,
  exportResult,
  exports,
  outputDir,
  exportsLoading,
  onStart,
  onDownloadSubtitles,
  onDeleteExport,
  onOpenFolder,
  onRefreshExports,
}: ExportModalProps) {
  const [confirmEntry, setConfirmEntry] = useState<ExportEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [subtitleBusy, setSubtitleBusy] = useState<string | null>(null);

  const included = useMemo(
    () =>
      clips
        .filter((clip) => clip.selected)
        .slice()
        .sort((a, b) => a.start - b.start),
    [clips],
  );
  const includedWithCaptions = included.filter(
    (clip) => (captions[clip.id]?.segments.length ?? 0) > 0,
  );
  const totalDuration = included.reduce((sum, clip) => sum + Math.max(0, clip.end - clip.start), 0);

  const outW = settings.aspect === "vertical" ? 1080 : width >= 2 ? width - (width % 2) : 1920;
  const outH = settings.aspect === "vertical" ? 1920 : height >= 2 ? height - (height % 2) : 1080;
  const outFps = !fps || fps > 60 ? 30 : Math.round(fps * 1000) / 1000;
  const vertical = settings.aspect === "vertical";
  const merged = settings.mode === "merged";
  const canExport = included.length > 0 && !exporting;

  const handleDownloadSubtitles = async (format: "srt" | "ass", clipId?: string | null) => {
    const key = `${clipId ?? "merged"}-${format}`;
    if (subtitleBusy) return;
    setSubtitleBusy(key);
    try {
      await onDownloadSubtitles(format, clipId);
    } finally {
      setSubtitleBusy(null);
    }
  };

  const handleDelete = async () => {
    if (!confirmEntry || deleting) return;
    const filename = confirmEntry.filename;
    setDeleting(true);
    try {
      await onDeleteExport(filename);
    } finally {
      setDeleting(false);
      setConfirmEntry(null);
    }
  };

  return (
    <>
      <Modal
        open={open}
        onClose={() => {
          if (!exporting) onClose();
        }}
        title="Export clips"
        subtitle={`${included.length === 1 ? "1 clip" : `${included.length} clips`} · ${formatDuration(
          totalDuration,
        )} total source time · ${outW}×${outH} @ ${outFps} fps`}
        maxWidth="max-w-4xl"
        footer={
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 text-[11px] text-slate-500">
              {exporting ? (
                <span className="inline-flex items-center gap-2 text-slate-300">
                  <Spinner className="h-3.5 w-3.5 text-accent-soft" />
                  {exportPhase === "download"
                    ? "Downloading only the selected clip ranges — keep this tab open."
                    : "Rendering with FFmpeg — keep this tab open."}
                </span>
              ) : included.length === 0 ? (
                <span className="text-amber-300">Mark at least one clip as included to export.</span>
              ) : (
                <span>
                  Saved to <span className="font-mono text-slate-400">backend/exports/{projectId}/</span>
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button type="button" className="btn-secondary" onClick={onClose} disabled={exporting}>
                Close
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={onStart}
                disabled={!canExport}
              >
                {exporting ? (
                  <Spinner className="h-4 w-4" />
                ) : (
                  <Rocket className="h-4 w-4" />
                )}
                {exporting
                  ? exportPhase === "download"
                    ? "Downloading clips…"
                    : "Rendering…"
                  : merged
                    ? `Export merged clip${included.length === 1 ? "" : "s"}`
                    : `Export ${included.length || ""} clip${included.length === 1 ? "" : "s"}`}
              </button>
            </div>
          </div>
        }
      >
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
          {/* left column: what gets exported */}
          <div className="space-y-4">
            <section>
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="label">Included clips</span>
                <span className="font-mono text-[10px] text-slate-500">
                  {included.length} of {clips.length}
                </span>
              </div>
              {included.length === 0 ? (
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.07] px-3 py-4 text-center text-xs leading-relaxed text-amber-200">
                  No clips are marked as included. Close this dialog and tick{" "}
                  <span className="font-semibold">Include</span> on at least one clip.
                </div>
              ) : (
                <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                  {included.map((clip, index) => {
                    const hasCaptions = (captions[clip.id]?.segments.length ?? 0) > 0;
                    return (
                      <div
                        key={clip.id}
                        className="flex items-center gap-2 rounded-lg border border-white/[0.06] bg-white/[0.025] px-2.5 py-2"
                      >
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-white/[0.06] font-mono text-[10px] font-bold text-slate-400">
                          {index + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-slate-100">{clip.label}</div>
                          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                            {formatClock(clip.start, true)} → {formatClock(clip.end, true)} ·{" "}
                            {formatDuration(clip.end - clip.start)}
                          </div>
                        </div>
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                            hasCaptions
                              ? "bg-emerald-500/10 text-emerald-300"
                              : "bg-white/[0.04] text-slate-500",
                          )}
                          title={hasCaptions ? "Captions available" : "No captions for this clip"}
                        >
                          <Captions className="h-2.5 w-2.5" />
                          {hasCaptions ? "Captions" : "None"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="space-y-2.5">
              <span className="label block">Output mode</span>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    {
                      value: "individual" as ExportMode,
                      title: "Individual clips",
                      description: "One MP4 per included clip.",
                      icon: <Film className="h-4 w-4" />,
                    },
                    {
                      value: "merged" as ExportMode,
                      title: "Merged compilation",
                      description: "One MP4 stitching every clip with transitions.",
                      icon: <Layers className="h-4 w-4" />,
                    },
                  ]
                ).map((option) => {
                  const active = settings.mode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      disabled={exporting}
                      onClick={() => onSettingsChange({ mode: option.value })}
                      className={cn(
                        "rounded-xl border p-2.5 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:opacity-60",
                        active
                          ? "border-accent/70 bg-accent/[0.12] shadow-[0_0_0_1px_rgba(139,92,246,0.25)]"
                          : "border-white/[0.07] bg-white/[0.025] hover:border-white/15 hover:bg-white/[0.05]",
                      )}
                    >
                      <div className={cn("flex items-center gap-1.5 text-xs font-semibold", active ? "text-white" : "text-slate-200")}>
                        <span className={active ? "text-accent-soft" : "text-slate-500"}>{option.icon}</span>
                        {option.title}
                      </div>
                      <p className="mt-1 text-[10px] leading-snug text-slate-500">{option.description}</p>
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="space-y-2.5">
              <span className="label block">Frame</span>
              <SegmentedControl<AspectRatio>
                className="w-full [&>button]:flex-1"
                value={settings.aspect}
                disabled={exporting}
                onChange={(value) => onSettingsChange({ aspect: value })}
                options={[
                  {
                    value: "original",
                    label: (
                      <>
                        <Monitor className="h-3.5 w-3.5" />
                        Original ({width}×{height})
                      </>
                    ),
                  },
                  {
                    value: "vertical",
                    label: (
                      <>
                        <Smartphone className="h-3.5 w-3.5" />
                        Vertical 9:16
                      </>
                    ),
                  },
                ]}
              />
              {vertical && (
                <SegmentedControl<VerticalFill>
                  className="w-full [&>button]:flex-1"
                  size="sm"
                  value={settings.vertical_fill}
                  disabled={exporting}
                  onChange={(value) => onSettingsChange({ vertical_fill: value })}
                  options={[
                    { value: "crop", label: "Center crop", title: "Fill 9:16 by cropping the sides" },
                    { value: "blur", label: "Blurred background", title: "Keep full frame over a blurred fill" },
                  ]}
                />
              )}
              <p className="text-[10px] leading-relaxed text-slate-500">
                Output: <span className="font-mono text-slate-400">{outW}×{outH}</span> at{" "}
                <span className="font-mono text-slate-400">{outFps} fps</span>, H.264 + AAC, faststart.
              </p>
            </section>

            {/* fades */}
            <section className="space-y-2.5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
              <span className="label block">Fades</span>
              <div className="grid grid-cols-2 gap-2">
                <Toggle
                  checked={settings.fade_in}
                  disabled={exporting}
                  onChange={(value) => onSettingsChange({ fade_in: value })}
                  label="Fade in"
                />
                <Toggle
                  checked={settings.fade_out}
                  disabled={exporting}
                  onChange={(value) => onSettingsChange({ fade_out: value })}
                  label="Fade out"
                />
              </div>
              <Slider
                label="Fade duration"
                min={0.1}
                max={2}
                step={0.1}
                value={settings.fade_duration}
                display={`${settings.fade_duration.toFixed(1)}s`}
                disabled={exporting || (!settings.fade_in && !settings.fade_out)}
                onChange={(value) => onSettingsChange({ fade_duration: Math.round(value * 10) / 10 })}
              />
              <p className="text-[10px] leading-snug text-slate-500">
                {merged
                  ? "Applied to the start and end of the merged compilation."
                  : "Applied to the start and end of every exported clip."}
              </p>
            </section>

            {/* captions */}
            <section className="space-y-2.5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
              <Toggle
                checked={settings.captions_enabled}
                disabled={exporting}
                onChange={(value) => onSettingsChange({ captions_enabled: value })}
                label={
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <Captions className="h-3.5 w-3.5 text-accent-soft" />
                    Burn in captions
                  </span>
                }
                hint={`${style.font_family} · ${style.font_size}px · ${style.words_per_caption} words/line · ${
                  style.uppercase ? "UPPERCASE" : "as written"
                }`}
              />
              <Toggle
                checked={settings.subtitles_sidecar}
                disabled={exporting}
                onChange={(value) => onSettingsChange({ subtitles_sidecar: value })}
                label={
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <Sparkles className="h-3.5 w-3.5 text-accent-soft" />
                    Save separate .srt + .ass
                  </span>
                }
                hint="Writes subtitle files next to each video (clip-timed, or merged-timeline for compilations)."
              />
              {!settings.captions_enabled && settings.subtitles_sidecar && (
                <p className="text-[10px] leading-snug text-slate-500">
                  Clean video mode: rendered clips have no burned-in text, and captions are exported as
                  separate subtitle files instead.
                </p>
              )}
              <div className="flex items-center gap-2 pl-0.5">
                <span className="text-[10px] text-slate-500">Palette</span>
                {[style.primary_color, style.highlight_color, style.outline_color].map((color, index) => (
                  <span
                    key={`${color}-${index}`}
                    className="h-4 w-4 rounded border border-white/20"
                    style={{ backgroundColor: color }}
                    title={
                      [ "Text", "Active word", "Outline" ][index] + ` ${color}`
                    }
                  />
                ))}
                <span className="ml-auto text-[10px] text-slate-500">
                  {includedWithCaptions.length}/{included.length} clips captioned
                </span>
              </div>
              {settings.captions_enabled && included.length > 0 && includedWithCaptions.length === 0 && (
                <p className="flex items-start gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/[0.08] px-2.5 py-2 text-[11px] leading-relaxed text-amber-200">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  None of the included clips have captions yet. Run transcription first, or turn captions off.
                </p>
              )}
              {settings.captions_enabled &&
                includedWithCaptions.length > 0 &&
                includedWithCaptions.length < included.length && (
                  <p className="text-[10px] leading-snug text-amber-300/90">
                    {included.length - includedWithCaptions.length} included clip(s) have no captions and will be
                    rendered without them.
                  </p>
                )}
              <button
                type="button"
                onClick={onClose}
                disabled={exporting}
                className="btn-ghost px-1.5 py-1 text-[11px] text-accent-soft"
                title="Close the dialog and adjust caption style in the Style tab"
              >
                <Sparkles className="h-3 w-3" />
                Caption style is set on the Style tab
              </button>
            </section>
          </div>

          {/* right column: transitions + job + history */}
          <div className="space-y-4">
            {merged && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="label">Transition between clips</span>
                  <span className="font-mono text-[10px] text-slate-500">
                    {settings.transition}
                  </span>
                </div>
                {included.length < 2 && (
                  <p className="text-[10px] leading-snug text-slate-500">
                    Transitions apply when the compilation contains 2 or more clips.
                  </p>
                )}
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                  {TRANSITIONS.map((transition) => {
                    const active = settings.transition === transition.value;
                    return (
                      <button
                        key={transition.value}
                        type="button"
                        disabled={exporting}
                        onClick={() =>
                          onSettingsChange({ transition: transition.value as TransitionName })
                        }
                        title={transition.description}
                        className={cn(
                          "rounded-lg border px-2 py-2 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:opacity-60",
                          active
                            ? "border-accent/70 bg-accent/[0.14]"
                            : "border-white/[0.07] bg-white/[0.025] hover:border-white/15 hover:bg-white/[0.05]",
                        )}
                      >
                        <div
                          className={cn(
                            "truncate text-[11px] font-semibold",
                            active ? "text-white" : "text-slate-200",
                          )}
                        >
                          {transition.label}
                        </div>
                        <div className="mt-0.5 line-clamp-2 text-[9px] leading-snug text-slate-500">
                          {transition.description}
                        </div>
                      </button>
                    );
                  })}
                </div>
                <Slider
                  label="Transition duration"
                  min={0.1}
                  max={3}
                  step={0.1}
                  value={settings.transition_duration}
                  display={`${settings.transition_duration.toFixed(1)}s`}
                  disabled={exporting || settings.transition === "none" || included.length < 2}
                  hint="Automatically shortened when a clip is too short for the requested overlap."
                  onChange={(value) =>
                    onSettingsChange({ transition_duration: Math.round(value * 10) / 10 })
                  }
                />
              </section>
            )}

            {!merged && (
              <section className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                  <Layers className="h-3.5 w-3.5 text-accent-soft" />
                  Transitions
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
                  Individual clips are rendered separately with hard cuts. Switch to{" "}
                  <span className="font-medium text-slate-300">Merged compilation</span> to combine
                  clips with crossfades, wipes, slides, zoom and pixelize transitions.
                </p>
              </section>
            )}

            {/* standalone subtitle downloads */}
            <section className="space-y-2 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Captions className="h-3.5 w-3.5 text-accent-soft" />
                <span className="text-xs font-semibold text-slate-200">Subtitle files</span>
                <span className="text-[10px] text-slate-500">· no video render needed</span>
                <div className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleDownloadSubtitles("srt", null)}
                    disabled={includedWithCaptions.length === 0 || !!subtitleBusy}
                    className="btn-secondary px-2 py-1 text-[10px]"
                    title="Download .srt for the included clips (merged timeline when multiple clips are included)"
                  >
                    {subtitleBusy === "merged-srt" ? (
                      <Spinner className="h-3 w-3" />
                    ) : (
                      <Download className="h-3 w-3" />
                    )}
                    .SRT
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadSubtitles("ass", null)}
                    disabled={includedWithCaptions.length === 0 || !!subtitleBusy}
                    className="btn-secondary px-2 py-1 text-[10px]"
                    title="Download styled .ass (custom font + word-highlight animations) for the included clips"
                  >
                    {subtitleBusy === "merged-ass" ? (
                      <Spinner className="h-3 w-3" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    .ASS
                  </button>
                </div>
              </div>
              {included.length === 0 ? (
                <p className="text-[10px] leading-snug text-slate-500">
                  Include at least one clip with captions to download subtitles.
                </p>
              ) : (
                <div className="max-h-40 space-y-1 overflow-y-auto pr-1">
                  {included.map((clip) => {
                    const hasCaptions = (captions[clip.id]?.segments.length ?? 0) > 0;
                    return (
                      <div
                        key={clip.id}
                        className="flex items-center gap-2 rounded-lg border border-white/[0.05] bg-black/20 px-2 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[11px] font-medium text-slate-200">
                            {clip.label}
                          </div>
                          <div className="font-mono text-[9px] text-slate-500">
                            {hasCaptions
                              ? `${captions[clip.id]?.segments.length ?? 0} caption lines`
                              : "no captions yet"}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDownloadSubtitles("srt", clip.id)}
                          disabled={!hasCaptions || !!subtitleBusy}
                          className="btn-secondary px-1.5 py-1 text-[10px] disabled:opacity-40"
                          title={`Download .srt subtitles for ${clip.label}`}
                        >
                          {subtitleBusy === `${clip.id}-srt` ? (
                            <Spinner className="h-3 w-3" />
                          ) : (
                            "SRT"
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDownloadSubtitles("ass", clip.id)}
                          disabled={!hasCaptions || !!subtitleBusy}
                          className="btn-secondary px-1.5 py-1 text-[10px] disabled:opacity-40"
                          title={`Download styled .ass subtitles for ${clip.label}`}
                        >
                          {subtitleBusy === `${clip.id}-ass` ? (
                            <Spinner className="h-3 w-3" />
                          ) : (
                            "ASS"
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* job status */}
            {(exporting || exportError || exportResult) && (
              <section className="space-y-2">
                {exporting && (
                  <div className="rounded-xl border border-accent/30 bg-accent/[0.08] p-3">
                    <div className="flex items-center gap-2">
                      <Spinner className="h-4 w-4 shrink-0 text-accent-soft" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-white">
                          {exportPhase === "download" ? "Downloading selected clips…" : "Rendering export…"}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-slate-400">
                          {exportMessage ||
                            (exportPhase === "download"
                              ? "Fetching only the selected clip ranges with yt-dlp"
                              : "Starting FFmpeg")}
                        </div>
                      </div>
                      <span className="font-mono text-xs text-slate-300">
                        {Math.round(exportProgress)}%
                      </span>
                    </div>
                    <ProgressBar className="mt-2.5" value={exportProgress} />
                  </div>
                )}

                {!exporting && exportError && (
                  <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-950/40 p-3">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-rose-200">Export failed</div>
                      <div className="mt-0.5 break-words text-[11px] leading-relaxed text-rose-200/80">
                        {exportError}
                      </div>
                    </div>
                  </div>
                )}

                {!exporting && !exportError && exportResult && (
                  <div className="space-y-2 rounded-xl border border-emerald-500/25 bg-emerald-950/30 p-3">
                    <div className="flex items-start gap-2.5">
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-emerald-100">
                          Exported {exportResult.exports.length}{" "}
                          {exportResult.exports.length === 1 ? "file" : "files"}
                        </div>
                        <div
                          className="mt-0.5 truncate font-mono text-[10px] text-emerald-200/70"
                          title={exportResult.output_dir}
                        >
                          {exportResult.output_dir}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          <span className="chip border-emerald-500/20 bg-emerald-500/10 py-0.5 text-[10px] text-emerald-200">
                            Encoder: {exportResult.encoder}
                          </span>
                          {exportResult.gpu_fallback && (
                            <span className="chip border-amber-500/30 bg-amber-500/10 py-0.5 text-[10px] text-amber-200">
                              GPU failed — fell back to CPU
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    {exportResult.warnings.length > 0 && (
                      <ul className="space-y-1 rounded-lg border border-amber-500/20 bg-amber-500/[0.07] px-2.5 py-2">
                        {exportResult.warnings.map((warning, index) => (
                          <li
                            key={index}
                            className="flex items-start gap-1.5 text-[11px] leading-snug text-amber-200"
                          >
                            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                            <span className="min-w-0 break-words">{warning}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* history */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="label">Export history</span>
                  <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                    {exports.length}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={onRefreshExports}
                    disabled={exportsLoading}
                    className="btn-ghost px-2 py-1 text-[11px]"
                    title="Refresh export list"
                  >
                    <RefreshCw className={cn("h-3 w-3", exportsLoading && "animate-spin")} />
                    Refresh
                  </button>
                  <button
                    type="button"
                    onClick={onOpenFolder}
                    className="btn-ghost px-2 py-1 text-[11px]"
                    title="Open the export folder in Explorer / Finder"
                  >
                    <FolderOpen className="h-3 w-3" />
                    Open folder
                  </button>
                </div>
              </div>
              {outputDir && (
                <div className="truncate font-mono text-[10px] text-slate-600" title={outputDir}>
                  {outputDir}
                </div>
              )}

              {exports.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/10 bg-black/20 px-3 py-6 text-center">
                  <Film className="mx-auto mb-2 h-5 w-5 text-slate-600" />
                  <div className="text-xs font-medium text-slate-300">No exports yet</div>
                  <p className="mx-auto mt-1 max-w-[220px] text-[11px] leading-relaxed text-slate-500">
                    Rendered clips will appear here with download links and metadata.
                  </p>
                </div>
              ) : (
                <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                  {exports.map((entry) => {
                    const href =
                      entry.url ||
                      `/api/exports/${encodeURIComponent(projectId)}/${encodeURIComponent(entry.filename)}`;
                    return (
                      <div
                        key={entry.id || entry.filename}
                        className="flex items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.025] p-2"
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent-soft">
                          <Film className="h-4 w-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div
                            className="truncate text-[11px] font-medium text-slate-100"
                            title={entry.filename}
                          >
                            {entry.filename}
                          </div>
                          <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-slate-500">
                            <span>{formatDuration(entry.duration || 0)}</span>
                            <span>
                              {entry.width}×{entry.height}
                            </span>
                            <span>{formatBytes(entry.size || 0)}</span>
                            <span>{entry.mode === "merged" ? "merged" : "clip"}</span>
                            {entry.aspect === "vertical" && <span>9:16</span>}
                            {entry.transition && entry.transition !== "none" && (
                              <span>{entry.transition}</span>
                            )}
                            {entry.created_at && <span>{shortDate(entry.created_at)}</span>}
                            {entry.exists === false && (
                              <span className="text-rose-300">file missing</span>
                            )}
                          </div>
                        </div>
                        <a
                          href={href}
                          download={entry.filename}
                          className={cn(
                            "btn-secondary shrink-0 px-2 py-1.5 text-[11px]",
                            entry.exists === false && "pointer-events-none opacity-40",
                          )}
                          title="Download MP4"
                        >
                          <Download className="h-3.5 w-3.5" />
                          MP4
                        </a>
                        {(entry.subtitles || []).map((sub) => {
                          const subHref =
                            sub.url ||
                            `/api/exports/${encodeURIComponent(projectId)}/${encodeURIComponent(
                              sub.filename,
                            )}`;
                          const subLabel = sub.format === "ass" ? "ASS" : "SRT";
                          return (
                            <a
                              key={`${entry.id}-${sub.filename}`}
                              href={subHref}
                              download={sub.filename}
                              className={cn(
                                "btn-secondary shrink-0 px-1.5 py-1.5 text-[10px]",
                                sub.exists === false && "pointer-events-none opacity-40",
                              )}
                              title={`Download ${subLabel} subtitles (${sub.filename})`}
                            >
                              {subLabel}
                            </a>
                          );
                        })}
                        <button
                          type="button"
                          onClick={() => setConfirmEntry(entry)}
                          className="shrink-0 rounded-lg p-1.5 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                          title="Delete export file"
                          aria-label={`Delete export ${entry.filename}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!confirmEntry}
        title="Delete export file?"
        message={
          <>
            Delete <span className="font-semibold text-white">{confirmEntry?.filename}</span> from the
            exports folder? This cannot be undone.
          </>
        }
        confirmLabel="Delete file"
        busy={deleting}
        onCancel={() => {
          if (!deleting) setConfirmEntry(null);
        }}
        onConfirm={() => void handleDelete()}
      />
    </>
  );
}
