"use client";

import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  Activity,
  AlertTriangle,
  Captions,
  CheckCircle2,
  Download,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Link2,
  Music,
  RefreshCw,
  Rocket,
  Sparkles,
  Smartphone,
  Monitor,
  Trash2,
  Upload,
} from "lucide-react";
import { analyzeProjectMusic, getBeatPlan, loadProjectMusicFromUrl } from "@/lib/api";
import { TRANSITIONS } from "@/lib/defaults";
import { cn, errorMessage, formatBytes, formatClock, formatDuration } from "@/lib/format";
import type {
  AspectRatio,
  BeatPlanResponse,
  CaptionDoc,
  CaptionStyle,
  Clip,
  ExportEntry,
  ExportJobResult,
  ExportMode,
  ExportSettings,
  ProjectMusicEntry,
  ThumbnailEntry,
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
  music?: ProjectMusicEntry | null;
  onUploadMusic: (file: File) => Promise<ProjectMusicEntry | null>;
  onPickLocalMusic: (path: string) => Promise<ProjectMusicEntry | null>;
  onRemoveMusic: () => Promise<void>;
  onMusicChanged: (music: ProjectMusicEntry | null) => void;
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
  thumbnails?: ThumbnailEntry[];
  outputDir: string | null;
  exportsLoading: boolean;
  onStart: () => void;
  onDownloadSubtitles: (format: "srt" | "ass", clipId?: string | null) => Promise<boolean>;
  onDeleteExport: (filename: string) => Promise<boolean>;
  onDeleteThumbnail: (filename: string) => Promise<boolean>;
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
  music = null,
  onUploadMusic,
  onPickLocalMusic,
  onRemoveMusic,
  onMusicChanged,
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
  thumbnails = [],
  outputDir,
  exportsLoading,
  onStart,
  onDownloadSubtitles,
  onDeleteExport,
  onDeleteThumbnail,
  onOpenFolder,
  onRefreshExports,
}: ExportModalProps) {
  const [confirmEntry, setConfirmEntry] = useState<ExportEntry | null>(null);
  const [confirmThumb, setConfirmThumb] = useState<ThumbnailEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deletingThumb, setDeletingThumb] = useState(false);
  const [subtitleBusy, setSubtitleBusy] = useState<string | null>(null);
  const musicInputRef = useRef<HTMLInputElement | null>(null);
  const musicAudioRef = useRef<HTMLAudioElement | null>(null);
  const [musicTab, setMusicTab] = useState<"url" | "local">("url");
  const [musicUrl, setMusicUrl] = useState("");
  const [musicUrlError, setMusicUrlError] = useState<string | null>(null);
  const [musicDragOver, setMusicDragOver] = useState(false);
  const [startNotice, setStartNotice] = useState<string | null>(null);
  const [localMusicPath, setLocalMusicPath] = useState("");
  const [musicBusy, setMusicBusy] = useState<"upload" | "local" | "url" | "remove" | null>(null);
  const [beatBusy, setBeatBusy] = useState(false);
  const [beatError, setBeatError] = useState<string | null>(null);
  const [beatPlan, setBeatPlan] = useState<BeatPlanResponse | null>(null);
  const [analyzingMusic, setAnalyzingMusic] = useState(false);

  // Analyze newly added background music once so its BPM shows up immediately.
  const musicSignature = music
    ? `${music.source ?? ""}:${music.file ?? music.path ?? music.filename ?? ""}`
    : null;
  useEffect(() => {
    if (!open || !music || music.analysis?.bpm || music.exists === false) return;
    let cancelled = false;
    setAnalyzingMusic(true);
    analyzeProjectMusic(projectId)
      .then((res) => {
        if (!cancelled && res.music) onMusicChanged(res.music);
      })
      .catch(() => {
        // Non-fatal: "Detect beats & preview cuts" retries the analysis.
      })
      .finally(() => {
        if (!cancelled) setAnalyzingMusic(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId, musicSignature, music?.analysis?.bpm]);

  // Preserve project/compilation order (reordered in the Clips panel), do not
  // re-sort chronologically here.
  const included = useMemo(() => clips.filter((clip) => clip.selected), [clips]);
  const includedWithCaptions = included.filter(
    (clip) => (captions[clip.id]?.segments.length ?? 0) > 0,
  );
  const totalDuration = included.reduce((sum, clip) => sum + Math.max(0, clip.end - clip.start), 0);
  const beatTolerance = settings.beat_sync_tolerance ?? 2;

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

  const handleDeleteThumbnail = async () => {
    if (!confirmThumb || deletingThumb) return;
    const filename = confirmThumb.jpg_filename || confirmThumb.png_filename;
    setDeletingThumb(true);
    try {
      await onDeleteThumbnail(filename);
    } finally {
      setDeletingThumb(false);
      setConfirmThumb(null);
    }
  };

  const handleMusicUpload = async (file: File | undefined) => {
    if (!file || musicBusy) return;
    setMusicBusy("upload");
    try {
      const entry = await onUploadMusic(file);
      if (entry) {
        setBeatPlan(null);
        setBeatError(null);
        setMusicUrlError(null);
        setStartNotice(null);
      }
    } finally {
      setMusicBusy(null);
      if (musicInputRef.current) musicInputRef.current.value = "";
    }
  };

  const handleMusicDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (musicBusy || exporting) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setMusicDragOver(true);
  };

  const handleMusicDragLeave = (event: DragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    setMusicDragOver(false);
  };

  const handleMusicDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setMusicDragOver(false);
    if (musicBusy || exporting) return;
    const file = event.dataTransfer.files?.[0];
    if (file) void handleMusicUpload(file);
  };

  const handleLocalMusic = async () => {
    const path = localMusicPath.trim();
    if (!path || musicBusy) return;
    setMusicBusy("local");
    try {
      const entry = await onPickLocalMusic(path);
      if (entry) {
        setBeatPlan(null);
        setBeatError(null);
        setMusicUrlError(null);
        setStartNotice(null);
      }
    } finally {
      setMusicBusy(null);
    }
  };

  const handleLoadMusicFromUrl = async () => {
    const raw = musicUrl.trim();
    if (!raw || musicBusy) return;
    setMusicBusy("url");
    setMusicUrlError(null);
    try {
      const res = await loadProjectMusicFromUrl(projectId, raw);
      if (res.music) {
        onMusicChanged(res.music);
        setBeatPlan(null);
        setBeatError(null);
        setStartNotice(null);
      }
    } catch (err) {
      setMusicUrlError(errorMessage(err));
    } finally {
      setMusicBusy(null);
    }
  };

  const handleUsePreviewPosition = () => {
    const audio = musicAudioRef.current;
    const position =
      audio && Number.isFinite(audio.currentTime) ? Math.max(0, audio.currentTime) : 0;
    const rounded = Math.round(position * 10) / 10;
    onSettingsChange({ music_start: rounded });
    setStartNotice(`Music start offset set to ${formatClock(rounded, true)}.`);
  };

  const handlePreviewFromStartOffset = () => {
    const audio = musicAudioRef.current;
    if (!audio) return;
    const offset = Math.max(0, settings.music_start);
    try {
      audio.currentTime = offset;
    } catch {
      // Metadata may not be loaded yet.
    }
    void audio.play().catch(() => undefined);
    setStartNotice(`Previewing music from ${offset.toFixed(1)}s.`);
  };

  const handleRemoveMusic = async () => {
    if (musicBusy) return;
    setMusicBusy("remove");
    try {
      await onRemoveMusic();
      setBeatPlan(null);
      setBeatError(null);
      setStartNotice(null);
    } finally {
      setMusicBusy(null);
    }
  };

  const handlePreviewBeatPlan = async () => {
    if (beatBusy) return;
    if (!included.length) {
      setBeatError("Mark at least one clip as included first.");
      return;
    }
    setBeatBusy(true);
    setBeatError(null);
    try {
      const res = await getBeatPlan(projectId, {
        clip_ids: included.map((clip) => clip.id),
        transition: settings.transition,
        transition_duration: settings.transition_duration,
        tolerance: beatTolerance,
        music_start: settings.music_start,
      });
      setBeatPlan(res);
      if (res.music) onMusicChanged(res.music);
    } catch (err) {
      setBeatError(errorMessage(err));
    } finally {
      setBeatBusy(false);
    }
  };

  const detectedBpm = beatPlan?.analysis.bpm ?? music?.analysis?.bpm ?? null;
  const musicPreviewUrl = music?.preview_url || music?.url || "";
  const musicDuration = music?.duration ?? music?.analysis?.duration ?? 0;
  const musicTitle = music?.title || music?.filename || "";
  const musicArtist = music?.artist || music?.channel || "";
  const musicSourceLabel =
    music?.source === "upload"
      ? "Uploaded"
      : music?.source === "youtube"
        ? "YouTube / YT Music"
        : "Local file";
  const maxMusicStart = Math.max(300, Math.ceil(musicDuration || 0));
  const modalTitle = merged ? "Compile Selected Clips" : "Export clips";
  const modalSubtitle = `${included.length === 1 ? "1 clip" : `${included.length} clips`} · ${formatDuration(
    totalDuration,
  )} total source time · ${outW}×${outH} @ ${outFps} fps${
    merged ? ` · ${settings.transition} transitions` : ""
  }`;

  return (
    <>
      <Modal
        open={open}
        onClose={() => {
          if (!exporting) onClose();
        }}
        title={modalTitle}
        subtitle={modalSubtitle}
        maxWidth="max-w-5xl"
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
                    : merged
                      ? "Compiling…"
                      : "Rendering…"
                  : merged
                    ? `Compile Selected Clips (${included.length})`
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
                <span className="label">Included clips (compilation order)</span>
                <span className="font-mono text-[10px] text-slate-500">
                  {included.length} of {clips.length}
                </span>
              </div>
              <p className="mb-2 text-[10px] leading-snug text-slate-500">
                Reorder with the ↑/↓ buttons or drag-and-drop in the Clips panel; compiled clips follow this order.
              </p>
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
                      title: "Compile Selected Clips",
                      description: "One MP4 stitching checked clips in order with transitions, music and beat-synced cuts.",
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
                    { value: "crop", label: "Center Crop", title: "Fill 9:16 by cropping the sides" },
                    {
                      value: "blur",
                      label: "Blurred Background (Recommended)",
                      title: "Keep the full frame over an adjustable blurred 9:16 background",
                    },
                  ]}
                />
              )}
              {vertical && settings.vertical_fill === "blur" && (
                <div className="space-y-2.5 rounded-xl border border-white/[0.06] bg-black/20 p-2.5">
                  <Slider
                    label="Foreground scale / zoom"
                    min={50}
                    max={150}
                    step={1}
                    value={settings.vertical_scale}
                    display={`${settings.vertical_scale}%`}
                    disabled={exporting}
                    onChange={(value) => onSettingsChange({ vertical_scale: Math.round(value) })}
                  />
                  <Slider
                    label="Foreground Y offset"
                    min={-50}
                    max={50}
                    step={1}
                    value={settings.vertical_offset_y}
                    display={`${settings.vertical_offset_y > 0 ? "+" : ""}${settings.vertical_offset_y}%`}
                    disabled={exporting}
                    onChange={(value) => onSettingsChange({ vertical_offset_y: Math.round(value) })}
                  />
                  <Slider
                    label="Background blur strength"
                    min={0}
                    max={100}
                    step={1}
                    value={settings.blur_sigma}
                    display={`σ ${Math.round(settings.blur_sigma)}`}
                    disabled={exporting}
                    onChange={(value) => onSettingsChange({ blur_sigma: Math.round(value) })}
                  />
                  <Toggle
                    checked={settings.darken}
                    disabled={exporting}
                    onChange={(value) => onSettingsChange({ darken: value })}
                    label="Darken background"
                    hint="Applies eq=brightness=-0.15 to the blurred background layer."
                  />
                </div>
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

            {/* background music + beat sync */}
            <section className="space-y-2.5 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
              <div className="flex items-center gap-2">
                <Music className="h-3.5 w-3.5 text-accent-soft" />
                <span className="text-xs font-semibold text-slate-200">Background music & beat sync</span>
                {detectedBpm ? (
                  <span className="ml-auto rounded-full border border-accent/30 bg-accent/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-soft">
                    BPM {Math.round(detectedBpm * 10) / 10}
                  </span>
                ) : music && analyzingMusic ? (
                  <span className="ml-auto text-[10px] text-slate-400">Detecting BPM…</span>
                ) : null}
              </div>

              <input
                ref={musicInputRef}
                type="file"
                accept=".mp3,.wav,.m4a,audio/mpeg,audio/wav,audio/mp4,audio/*"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void handleMusicUpload(file);
                }}
              />

              <SegmentedControl<"url" | "local">
                className="w-full [&>button]:flex-1 [&>button]:justify-center"
                size="sm"
                value={musicTab}
                disabled={!!musicBusy || exporting}
                onChange={setMusicTab}
                options={[
                  {
                    value: "url",
                    label: (
                      <>
                        <Link2 className="h-3 w-3" />
                        YouTube / YT Music URL
                      </>
                    ),
                  },
                  {
                    value: "local",
                    label: (
                      <>
                        <FolderOpen className="h-3 w-3" />
                        Local File
                      </>
                    ),
                  },
                ]}
              />

              {musicTab === "url" ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5">
                    <input
                      value={musicUrl}
                      onChange={(event) => {
                        setMusicUrl(event.target.value);
                        if (musicUrlError) setMusicUrlError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void handleLoadMusicFromUrl();
                        }
                      }}
                      disabled={!!musicBusy || exporting}
                      spellCheck={false}
                      placeholder="https://music.youtube.com/watch?v=..."
                      className="input min-w-0 flex-1 px-2 py-1.5 font-mono text-[11px]"
                      aria-label="YouTube or YouTube Music URL"
                    />
                    <button
                      type="button"
                      onClick={() => void handleLoadMusicFromUrl()}
                      disabled={!musicUrl.trim() || !!musicBusy || exporting}
                      className="btn-primary shrink-0 px-2.5 py-1.5 text-[11px]"
                      title="Download only this song's audio (no playlist) and use it as background music"
                    >
                      {musicBusy === "url" ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <Link2 className="h-3.5 w-3.5" />
                      )}
                      {musicBusy === "url" ? "Loading…" : "Load Music"}
                    </button>
                  </div>
                  {musicBusy === "url" ? (
                    <p className="text-[10px] leading-snug text-accent-soft">
                      Downloading this single track as a 192 kbps MP3 and caching it in the project…
                    </p>
                  ) : (
                    <p className="text-[10px] leading-snug text-slate-500">
                      Accepts music.youtube.com, youtube.com and youtu.be links. Playlist parameters are
                      stripped (--no-playlist), so only the one song is downloaded and cached by video id.
                    </p>
                  )}
                  {musicUrlError && (
                    <p className="rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-1.5 text-[10px] leading-snug text-rose-200">
                      {musicUrlError}
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  <div
                    onDragOver={handleMusicDragOver}
                    onDragLeave={handleMusicDragLeave}
                    onDrop={handleMusicDrop}
                    className={cn(
                      "rounded-lg border border-dashed px-2.5 py-2 transition-colors",
                      musicDragOver
                        ? "border-accent/70 bg-accent/[0.08]"
                        : "border-white/10 bg-black/20",
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => musicInputRef.current?.click()}
                        disabled={!!musicBusy || exporting}
                        className="btn-secondary px-2.5 py-1.5 text-[11px]"
                      >
                        {musicBusy === "upload" ? (
                          <Spinner className="h-3.5 w-3.5" />
                        ) : (
                          <Upload className="h-3.5 w-3.5" />
                        )}
                        Upload music
                      </button>
                      <span className="text-[10px] text-slate-500">
                        .mp3 · .wav · .m4a — or drop a file here
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <input
                      value={localMusicPath}
                      onChange={(event) => setLocalMusicPath(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void handleLocalMusic();
                        }
                      }}
                      disabled={!!musicBusy || exporting}
                      spellCheck={false}
                      placeholder="Local path: C:\Music\track.mp3"
                      className="input min-w-0 flex-1 px-2 py-1.5 font-mono text-[11px]"
                      aria-label="Local background music path"
                    />
                    <button
                      type="button"
                      onClick={() => void handleLocalMusic()}
                      disabled={!localMusicPath.trim() || !!musicBusy || exporting}
                      className="btn-secondary shrink-0 px-2.5 py-1.5 text-[11px]"
                      title="Use this local audio file (mp3, wav, m4a)"
                    >
                      {musicBusy === "local" ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <Link2 className="h-3.5 w-3.5" />
                      )}
                      Use local
                    </button>
                  </div>
                </div>
              )}

              {music ? (
                <div className="space-y-2 rounded-lg border border-white/[0.07] bg-black/25 px-2.5 py-2">
                  <div className="flex items-center gap-2">
                    {music.thumbnail ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={music.thumbnail}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="h-11 w-11 shrink-0 rounded-lg object-cover"
                      />
                    ) : (
                      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent-soft">
                        <Music className="h-4 w-4" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11px] font-medium text-slate-100" title={musicTitle}>
                        {musicTitle}
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-slate-500">
                        <span>{musicSourceLabel}</span>
                        {musicArtist && (
                          <span className="max-w-[180px] truncate" title={musicArtist}>
                            {musicArtist}
                          </span>
                        )}
                        {musicDuration > 0 && <span>{formatDuration(musicDuration)}</span>}
                        {detectedBpm ? (
                          <span className="font-medium text-accent-soft">
                            {Math.round(detectedBpm * 10) / 10} BPM
                          </span>
                        ) : analyzingMusic ? (
                          <span>Detecting BPM…</span>
                        ) : null}
                        {music.exists === false && <span className="text-rose-300">file missing</span>}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRemoveMusic()}
                      disabled={!!musicBusy || exporting}
                      className="rounded-md p-1.5 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40"
                      title="Remove background music"
                      aria-label="Remove background music"
                    >
                      {musicBusy === "remove" ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                  {music.exists !== false && musicPreviewUrl && (
                    <div className="space-y-1.5">
                      <audio
                        key={musicPreviewUrl}
                        ref={musicAudioRef}
                        src={musicPreviewUrl}
                        controls
                        preload="metadata"
                        className="h-8 w-full"
                      />
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleUsePreviewPosition}
                          disabled={exporting}
                          className="btn-secondary px-2 py-1 text-[10px]"
                          title="Use the audio preview player's current playhead as the music start offset"
                        >
                          Use preview position as start offset
                        </button>
                        <button
                          type="button"
                          onClick={handlePreviewFromStartOffset}
                          disabled={exporting}
                          className="btn-secondary px-2 py-1 text-[10px]"
                          title="Seek the audio preview player to the configured music start offset"
                        >
                          Preview from {settings.music_start.toFixed(1)}s
                        </button>
                      </div>
                      {startNotice && (
                        <p className="text-[10px] leading-snug text-emerald-300">{startNotice}</p>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-white/10 bg-black/20 px-2.5 py-2 text-[10px] leading-relaxed text-slate-500">
                  No background music yet. Paste a YouTube / YouTube Music URL above and click Load Music,
                  or switch to Local File to upload or point to a local file.
                </div>
              )}

              <div className="h-px bg-white/5" />

              <Toggle
                checked={settings.music_enabled}
                disabled={exporting}
                onChange={(value) => onSettingsChange({ music_enabled: value })}
                label="Mix background music"
                hint="Mixes the music under the clip audio with FFmpeg amix (original volume is preserved separately)."
              />
              <div className="grid grid-cols-2 gap-3">
                <Slider
                  label="Original audio"
                  min={0}
                  max={100}
                  step={1}
                  value={settings.original_volume}
                  display={`${Math.round(settings.original_volume)}%`}
                  disabled={exporting}
                  onChange={(value) => onSettingsChange({ original_volume: Math.round(value) })}
                />
                <Slider
                  label="Music volume"
                  min={0}
                  max={100}
                  step={1}
                  value={settings.music_volume}
                  display={`${Math.round(settings.music_volume)}%`}
                  disabled={exporting}
                  onChange={(value) => onSettingsChange({ music_volume: Math.round(value) })}
                />
              </div>
              <Slider
                label="Music start offset"
                min={0}
                max={maxMusicStart}
                step={0.5}
                value={settings.music_start}
                display={`${settings.music_start.toFixed(1)}s`}
                disabled={exporting}
                onChange={(value) => onSettingsChange({ music_start: Math.round(value * 10) / 10 })}
              />
              <div className="grid grid-cols-2 gap-2">
                <Toggle
                  checked={settings.music_fade_out}
                  disabled={exporting}
                  onChange={(value) => onSettingsChange({ music_fade_out: value })}
                  label="Auto music fade-out"
                />
              </div>
              <Slider
                label="Music fade-out duration"
                min={0.2}
                max={6}
                step={0.1}
                value={settings.music_fade_duration}
                display={`${settings.music_fade_duration.toFixed(1)}s`}
                disabled={exporting || !settings.music_fade_out}
                onChange={(value) =>
                  onSettingsChange({ music_fade_duration: Math.round(value * 10) / 10 })
                }
              />

              <div className="space-y-2 rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
                <Toggle
                  checked={settings.beat_sync}
                  disabled={exporting || !merged || !music}
                  onChange={(value) =>
                    onSettingsChange(
                      value ? { beat_sync: true, music_enabled: true, mode: "merged" } : { beat_sync: false },
                    )
                  }
                  label="Auto Beat-Sync Cuts to Music"
                  hint={
                    !merged
                      ? "Available in Compile Selected Clips (merged compilation) mode."
                      : !music
                        ? "Add background music first."
                        : "Detects BPM/beats and trims or extends each clip so cuts and transitions land on strong beats."
                  }
                />
                {merged && music && (
                  <>
                    <Slider
                      label="Beat-snap tolerance"
                      min={0}
                      max={3}
                      step={0.1}
                      value={beatTolerance}
                      display={`±${beatTolerance.toFixed(1)}s`}
                      disabled={exporting || !settings.beat_sync}
                      hint="How far each clip may be trimmed or extended to hit the nearest beat (default ±2.0s)."
                      onChange={(value) =>
                        onSettingsChange({ beat_sync_tolerance: Math.round(value * 10) / 10 })
                      }
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handlePreviewBeatPlan()}
                        disabled={beatBusy || exporting}
                        className="btn-secondary px-2.5 py-1.5 text-[11px]"
                      >
                        {beatBusy ? <Spinner className="h-3.5 w-3.5" /> : <Activity className="h-3.5 w-3.5" />}
                        {beatBusy ? "Analyzing beats…" : "Detect beats & preview cuts"}
                      </button>
                      {detectedBpm ? (
                        <span className="text-[10px] text-slate-400">
                          Detected {Math.round(detectedBpm * 10) / 10} BPM
                        </span>
                      ) : null}
                    </div>
                  </>
                )}
                {beatError && (
                  <p className="rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-1.5 text-[10px] leading-snug text-rose-200">
                    {beatError}
                  </p>
                )}
                {beatPlan && (
                  <div className="space-y-1.5 rounded-lg border border-accent/25 bg-accent/[0.06] px-2.5 py-2">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-slate-300">
                      <span className="font-semibold text-white">
                        {Math.round(beatPlan.analysis.bpm * 10) / 10} BPM
                      </span>
                      <span className="text-slate-500">{beatPlan.analysis.method}</span>
                      {typeof beatPlan.plan.timeline_duration === "number" && (
                        <span>timeline {formatDuration(beatPlan.plan.timeline_duration)}</span>
                      )}
                      {typeof beatPlan.plan.total_shift === "number" && (
                        <span>
                          total shift{" "}
                          {beatPlan.plan.total_shift >= 0 ? "+" : ""}
                          {beatPlan.plan.total_shift.toFixed(2)}s
                        </span>
                      )}
                    </div>
                    <div>
                      <div className="text-[10px] font-medium text-slate-400">
                        Beat-snapped cut timestamps
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1">
                        {beatPlan.plan.cut_times.length > 0 ? (
                          beatPlan.plan.cut_times.map((cut, index) => (
                            <span
                              key={`${cut}-${index}`}
                              className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[10px] text-accent-soft"
                            >
                              {formatClock(cut, true)}
                            </span>
                          ))
                        ) : (
                          <span className="text-[10px] text-slate-500">
                            Single clip — the final duration is snapped to a beat.
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
                      {beatPlan.plan.clips.map((planned) => (
                        <div
                          key={planned.clip_id}
                          className="flex items-center gap-2 rounded bg-black/25 px-2 py-1 text-[10px]"
                          title={`cut ${formatClock(planned.cut_time, true)} · beat ${formatClock(
                            planned.beat_time,
                            true,
                          )} · snap error ${planned.snap_error.toFixed(2)}s`}
                        >
                          <span className="w-4 shrink-0 font-mono text-slate-500">
                            {planned.index + 1}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-slate-200">{planned.label}</span>
                          <span className="shrink-0 font-mono text-slate-400">
                            {formatDuration(planned.original_duration)} → {formatDuration(planned.duration)}
                          </span>
                          <span
                            className={cn(
                              "w-12 shrink-0 text-right font-mono",
                              Math.abs(planned.shift) > 0.001 ? "text-accent-soft" : "text-slate-500",
                            )}
                          >
                            {planned.shift >= 0 ? "+" : ""}
                            {planned.shift.toFixed(2)}s
                          </span>
                        </div>
                      ))}
                    </div>
                    <p className="text-[10px] leading-snug text-slate-500">
                      Beat-synced cuts apply automatically when you compile with music enabled. Clips can be
                      trimmed/extended within ±{beatPlan.plan.tolerance ?? beatTolerance}s.
                    </p>
                  </div>
                )}
              </div>
            </section>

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
                          {exportResult.music?.filename && (
                            <span className="chip border-emerald-500/20 bg-emerald-500/10 py-0.5 text-[10px] text-emerald-200">
                              Music: {exportResult.music.filename}
                            </span>
                          )}
                          {exportResult.beat_sync && (
                            <span className="chip border-accent/30 bg-accent/10 py-0.5 text-[10px] text-accent-soft">
                              Beat-sync: {Math.round(exportResult.beat_sync.bpm * 10) / 10} BPM ·{" "}
                              {(exportResult.beat_sync.cut_times || []).length} cuts
                            </span>
                          )}
                        </div>
                        {exportResult.beat_sync && (exportResult.beat_sync.cut_times || []).length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {(exportResult.beat_sync.cut_times || []).map((cut, index) => (
                              <span
                                key={`${cut}-${index}`}
                                className="rounded bg-black/25 px-1.5 py-0.5 font-mono text-[9px] text-emerald-200/80"
                              >
                                cut @ {formatClock(cut, true)}
                              </span>
                            ))}
                          </div>
                        )}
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

            {/* saved thumbnails */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ImageIcon className="h-3.5 w-3.5 text-accent-soft" />
                  <span className="label">Saved thumbnails</span>
                  <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                    {thumbnails.length}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={onRefreshExports}
                  disabled={exportsLoading}
                  className="btn-ghost px-2 py-1 text-[11px]"
                  title="Refresh saved thumbnails"
                >
                  <RefreshCw className={cn("h-3 w-3", exportsLoading && "animate-spin")} />
                  Refresh
                </button>
              </div>
              {thumbnails.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/10 bg-black/20 px-3 py-5 text-center">
                  <ImageIcon className="mx-auto mb-2 h-5 w-5 text-slate-600" />
                  <div className="text-xs font-medium text-slate-300">No thumbnails yet</div>
                  <p className="mx-auto mt-1 max-w-[280px] text-[11px] leading-relaxed text-slate-500">
                    Build one in the Thumbnails tab — exported PNG + JPG files will appear here
                    alongside your clips.
                  </p>
                </div>
              ) : (
                <div className="grid max-h-72 grid-cols-2 gap-2 overflow-y-auto pr-1 sm:grid-cols-3">
                  {thumbnails.map((entry) => {
                    const previewUrl = entry.jpg_url || entry.png_url;
                    return (
                      <div
                        key={entry.id || entry.jpg_filename}
                        className="overflow-hidden rounded-xl border border-white/[0.06] bg-white/[0.025]"
                      >
                        {previewUrl ? (
                          <a
                            href={previewUrl}
                            download={entry.jpg_filename}
                            title={`Download ${entry.jpg_filename}`}
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={previewUrl}
                              alt={entry.title || entry.jpg_filename}
                              className="aspect-video w-full bg-black object-cover"
                            />
                          </a>
                        ) : (
                          <div className="flex aspect-video items-center justify-center bg-black/40 text-[10px] text-slate-500">
                            Preview unavailable
                          </div>
                        )}
                        <div className="space-y-1 p-2">
                          <div
                            className="truncate text-[11px] font-medium text-slate-100"
                            title={entry.title || entry.jpg_filename}
                          >
                            {entry.title || entry.jpg_filename}
                          </div>
                          <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-slate-500">
                            <span>
                              {entry.width}×{entry.height}
                            </span>
                            <span>{entry.aspect === "shorts" ? "9:16" : "16:9"}</span>
                            {entry.mode && <span>{entry.mode === "ai" ? "AI" : "Local"}</span>}
                            {entry.created_at && <span>{shortDate(entry.created_at)}</span>}
                            {entry.exists === false && (
                              <span className="text-rose-300">files missing</span>
                            )}
                          </div>
                          <div className="flex items-center gap-1">
                            {entry.jpg_url && (
                              <a
                                href={entry.jpg_url}
                                download={entry.jpg_filename}
                                className={cn(
                                  "btn-secondary flex-1 justify-center px-1.5 py-1 text-[10px]",
                                  entry.jpg_exists === false && "pointer-events-none opacity-40",
                                )}
                                title={`Download JPG (${formatBytes(entry.jpg_size || 0)}, under 2 MB)`}
                              >
                                <Download className="h-3 w-3" />
                                JPG
                              </a>
                            )}
                            {entry.png_url && (
                              <a
                                href={entry.png_url}
                                download={entry.png_filename}
                                className={cn(
                                  "btn-secondary flex-1 justify-center px-1.5 py-1 text-[10px]",
                                  entry.png_exists === false && "pointer-events-none opacity-40",
                                )}
                                title={`Download PNG (${formatBytes(entry.png_size || 0)})`}
                              >
                                <Download className="h-3 w-3" />
                                PNG
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() => setConfirmThumb(entry)}
                              className="shrink-0 rounded-lg p-1.5 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                              title="Delete saved thumbnail"
                              aria-label={`Delete thumbnail ${entry.jpg_filename}`}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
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

      <ConfirmDialog
        open={!!confirmThumb}
        title="Delete saved thumbnail?"
        message={
          <>
            Delete <span className="font-semibold text-white">{confirmThumb?.title || confirmThumb?.jpg_filename}</span>{" "}
            (PNG + JPG) from the thumbnails export folder? This cannot be undone.
          </>
        }
        confirmLabel="Delete thumbnail"
        busy={deletingThumb}
        onCancel={() => {
          if (!deletingThumb) setConfirmThumb(null);
        }}
        onConfirm={() => void handleDeleteThumbnail()}
      />
    </>
  );
}
