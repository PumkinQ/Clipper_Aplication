"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  Captions,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Palette,
  Rocket,
  Scissors,
  Upload,
  Youtube,
} from "lucide-react";
import { useLocalStorageState } from "@/hooks/useLocalStorageState";
import {
  addClip,
  captureThumbnailFrame,
  deleteClip,
  deleteClipCaptions,
  deleteExport,
  deleteProjectMusic,
  deleteProjectThumbnail,
  detectHighlights,
  downloadClipSections,
  getConfig,
  getFonts,
  getProject,
  getWaveform,
  listExports,
  openExportFolder,
  patchClip,
  prefetchClipPreview,
  redetectHighlights,
  reorderClips,
  requestSubtitles,
  saveClips,
  setLocalProjectMusic,
  startExport,
  startTranscription,
  updateClipCaptions,
  updateConfig,
  uploadProjectMusic,
  waitForJob,
} from "@/lib/api";
import {
  DEFAULT_CAPTION_STYLE,
  DEFAULT_DETECTION_PARAMS,
  DEFAULT_EXPORT_SETTINGS,
  DEFAULT_TRANSCRIBE_OPTIONS,
  DETECTION_STORAGE_KEY,
  STYLE_STORAGE_KEY,
  TRANSCRIBE_STORAGE_KEY,
  type TranscribeOptions,
} from "@/lib/defaults";
import { clamp, cn, errorMessage, formatClock, formatDuration, round } from "@/lib/format";
import type {
  AppConfig,
  CaptionDoc,
  CaptionSegment,
  CaptionStyle,
  Clip,
  DetectionParams,
  DetectionResult,
  ExportEntry,
  ExportJobResult,
  ExportSettings,
  FontsResponse,
  Job,
  Project,
  ProjectMusicEntry,
  SourceType,
  ThumbnailAsset,
  ThumbnailEntry,
  TranscribeEngine,
} from "@/lib/types";
import { CaptionsPanel } from "./CaptionsPanel";
import { ClipList } from "./ClipList";
import { ExportModal } from "./ExportModal";
import { Preview } from "./Preview";
import { StylePanel } from "./StylePanel";
import { SystemBar } from "./SystemBar";
import { ThumbnailsPanel } from "./ThumbnailsPanel";
import { ToastStack, useToasts } from "./Toasts";
import { Spinner } from "./ui";

const EXPORT_SETTINGS_STORAGE_KEY = "clipper.exportSettings.v1";
const MIN_CLIP_LENGTH = 0.5;
const NEW_CLIP_TARGET_LENGTH = 5;

const SOURCE_META: Record<SourceType, { label: string; icon: React.ReactNode }> = {
  youtube: { label: "YouTube", icon: <Youtube className="h-3 w-3" /> },
  upload: { label: "Upload", icon: <Upload className="h-3 w-3" /> },
  local_path: { label: "Local file", icon: <FolderOpen className="h-3 w-3" /> },
};

type RightTab = "captions" | "style" | "thumbnail";

function jobActive(job: Job | null): boolean {
  return !!job && (job.status === "queued" || job.status === "running");
}

interface TimeGap {
  start: number;
  end: number;
}

/** True when a downloaded section file covers the clip's current range. */
function sectionCoversClip(project: Project | null, clip: Clip): boolean {
  if (!project || project.source_type !== "youtube" || project.has_source_video) return false;
  const entry = project.clip_media?.[clip.id];
  if (!entry || !entry.file) return false;
  // Slightly stricter than the backend's 0.08 s tolerance so the UI always
  // requests a re-download before the backend would reject the export.
  const tolerance = 0.075;
  return (
    entry.source_end > entry.source_start &&
    clip.start >= entry.source_start - tolerance &&
    clip.end <= entry.source_end + tolerance
  );
}

function youtubeIdFor(project: Project): string | null {
  if (project.source_type !== "youtube" || project.has_source_video) return null;
  if (project.youtube_id) return project.youtube_id;
  const raw = project.source_url || project.original_url || "";
  const match = raw.match(/(?:youtu\.be\/|v=|live\/|shorts\/|embed\/)([A-Za-z0-9_-]{6,})/);
  return match ? match[1] : null;
}

function triggerBrowserDownload(url: string, filename?: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  if (filename) anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/** Free (unclipped) intervals of the source video, in chronological order. */
function freeGaps(clips: Clip[], duration: number): TimeGap[] {
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  const gaps: TimeGap[] = [];
  let cursor = 0;
  for (const clip of sorted) {
    if (clip.start - cursor >= MIN_CLIP_LENGTH) {
      gaps.push({ start: cursor, end: clip.start });
    }
    cursor = Math.max(cursor, clip.end);
  }
  if (duration - cursor >= MIN_CLIP_LENGTH) {
    gaps.push({ start: cursor, end: duration });
  }
  return gaps;
}

export function Editor({ projectId }: { projectId: string }) {
  const { toasts, push, dismiss } = useToasts();
  const mountedRef = useRef(true);

  // ------------------------------------------------------------------ state
  const [project, setProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [peaks, setPeaks] = useState<number[] | null>(null);

  const [fonts, setFonts] = useState<FontsResponse | null>(null);
  const [fontsLoading, setFontsLoading] = useState(false);

  const [exportsList, setExportsList] = useState<ExportEntry[]>([]);
  const [thumbnailsList, setThumbnailsList] = useState<ThumbnailEntry[]>([]);
  const [outputDir, setOutputDir] = useState<string | null>(null);
  const [exportsLoading, setExportsLoading] = useState(false);

  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rightTab, setRightTab] = useState<RightTab>("captions");
  const [capturedFrame, setCapturedFrame] = useState<ThumbnailAsset | null>(null);
  const [capturingFrame, setCapturingFrame] = useState(false);

  const [captionStyle, setCaptionStyle] = useLocalStorageState<CaptionStyle>(
    STYLE_STORAGE_KEY,
    DEFAULT_CAPTION_STYLE,
  );
  const [detectionParams, setDetectionParams] = useLocalStorageState<DetectionParams>(
    DETECTION_STORAGE_KEY,
    DEFAULT_DETECTION_PARAMS,
  );
  const [transcribeOptions, setTranscribeOptions] = useLocalStorageState<TranscribeOptions>(
    TRANSCRIBE_STORAGE_KEY,
    DEFAULT_TRANSCRIBE_OPTIONS,
  );
  const [exportSettings, setExportSettings] = useLocalStorageState<ExportSettings>(
    EXPORT_SETTINGS_STORAGE_KEY,
    DEFAULT_EXPORT_SETTINGS,
  );

  const [detectJob, setDetectJob] = useState<Job | null>(null);
  const [transcribeJob, setTranscribeJob] = useState<Job | null>(null);
  const detectRunningRef = useRef(false);
  const transcribeRunningRef = useRef(false);
  const [transcribeConfig, setTranscribeConfig] = useState<AppConfig | null>(null);
  const [transcribeError, setTranscribeError] = useState<{
    message: string;
    clipIds: string[] | null;
    engine: TranscribeEngine;
  } | null>(null);

  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [exportRunning, setExportRunning] = useState(false);
  const [exportJob, setExportJob] = useState<Job | null>(null);
  const [exportPhase, setExportPhase] = useState<"idle" | "download" | "render">("idle");
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<ExportJobResult | null>(null);
  const exportRunningRef = useRef(false);

  const [adding, setAdding] = useState(false);

  // ------------------------------------------------------------------ data loaders
  const fetchFonts = useCallback(async () => {
    setFontsLoading(true);
    try {
      const data = await getFonts();
      if (mountedRef.current) setFonts(data);
    } catch {
      // Fonts are optional for browsing; exports fall back to Arial.
    } finally {
      if (mountedRef.current) setFontsLoading(false);
    }
  }, []);

  const fetchWaveform = useCallback(async () => {
    try {
      const data = await getWaveform(projectId);
      if (mountedRef.current) setPeaks(Array.isArray(data?.peaks) ? data.peaks : []);
    } catch {
      if (mountedRef.current) setPeaks([]);
    }
  }, [projectId]);

  const fetchExports = useCallback(async () => {
    setExportsLoading(true);
    try {
      const listing = await listExports(projectId);
      if (!mountedRef.current) return;
      setExportsList(listing.exports || []);
      setThumbnailsList(listing.thumbnails || []);
      setOutputDir(listing.output_dir || null);
    } catch {
      // Non-fatal: keep whatever list we already have.
    } finally {
      if (mountedRef.current) setExportsLoading(false);
    }
  }, [projectId]);

  const refreshProject = useCallback(async (): Promise<Project | null> => {
    try {
      const fresh = await getProject(projectId);
      if (mountedRef.current) setProject(fresh);
      return fresh;
    } catch {
      return null;
    }
  }, [projectId]);

  // Initial load.
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setProject(null);
    setPeaks(null);
    setSelectedClipId(null);
    setCurrentTime(0);
    setPlaying(false);
    setCapturedFrame(null);
    setCapturingFrame(false);

    void (async () => {
      try {
        const fresh = await getProject(projectId);
        if (cancelled) return;
        setProject(fresh);
        void fetchFonts();
        void fetchExports();
        if (fresh.status === "ready") void fetchWaveform();
      } catch (err) {
        if (!cancelled) setLoadError(errorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [projectId, fetchFonts, fetchExports, fetchWaveform]);

  // Load the saved transcription engine / API keys (backend/config.json).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const cfg = await getConfig();
        if (cancelled || !mountedRef.current) return;
        setTranscribeConfig(cfg);
        // config.json is the source of truth for the selected engine.
        if (cfg.transcription_engine) {
          setTranscribeOptions((prev) => ({
            ...prev,
            engine: cfg.transcription_engine,
            ...(cfg.transcription_engine !== "local"
              ? { cloud_provider: cfg.transcription_engine }
              : {}),
          }));
        }
      } catch {
        // Keep local defaults when the config endpoint is unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setTranscribeOptions]);

  // Poll while the project is still downloading / processing.
  const projectStatus = project?.status;
  useEffect(() => {
    if (!projectStatus || projectStatus === "ready" || projectStatus === "error") return;
    let cancelled = false;
    const tick = async () => {
      try {
        const fresh = await getProject(projectId);
        if (cancelled || !mountedRef.current) return;
        setProject((prev) => {
          if (prev && prev.status === fresh.status && prev.status !== "ready") {
            // Keep identity stable while nothing meaningful changed.
            return { ...prev, ...fresh };
          }
          return fresh;
        });
        if (fresh.status === "ready") {
          setPeaks(null);
          void fetchWaveform();
          void fetchExports();
        }
      } catch {
        // Transient error; keep polling.
      }
    };
    const timer = window.setInterval(() => void tick(), 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [projectStatus, projectId, fetchWaveform, fetchExports]);

  // ------------------------------------------------------------------ derived state
  const clips = useMemo(() => project?.clips ?? [], [project]);
  const captions = useMemo(() => project?.captions ?? {}, [project]);
  const selectedClip = useMemo(
    () => clips.find((clip) => clip.id === selectedClipId) ?? null,
    [clips, selectedClipId],
  );
  const selectedCaption: CaptionDoc | undefined = selectedClipId ? captions[selectedClipId] : undefined;
  const selectedClipCount = useMemo(() => clips.filter((clip) => clip.selected).length, [clips]);
  const analysisOnlyYoutube =
    !!project && project.source_type === "youtube" && !project.has_source_video;
  const gaps = useMemo(
    () => freeGaps(clips, project?.duration ?? 0),
    [clips, project?.duration],
  );
  const canAddClip = gaps.length > 0;

  const detecting = jobActive(detectJob);
  const detectingRef = useRef(detecting);
  detectingRef.current = detecting;
  const transcribing = jobActive(transcribeJob);
  const transcribingRef = useRef(transcribing);
  transcribingRef.current = transcribing;

  const busy = detecting || transcribing || exportRunning;

  // Keep a valid clip selected; jump the playhead to it when selection changes.
  useEffect(() => {
    if (!project || project.status !== "ready") return;
    if (selectedClipId && clips.some((clip) => clip.id === selectedClipId)) return;
    const next = [...clips].sort((a, b) => a.start - b.start)[0] ?? null;
    setSelectedClipId(next ? next.id : null);
    setCurrentTime(next ? next.start : 0);
    setPlaying(false);
  }, [project, clips, selectedClipId]);

  // Warm Clip N+1's 360p preview cache once Clip N has loaded so the next click
  // plays instantly from the local cache.
  const prefetchNextClip = useCallback(() => {
    if (!analysisOnlyYoutube || !project || !selectedClip) return;
    const ordered = [...clips].sort((a, b) => a.start - b.start);
    const index = ordered.findIndex((clip) => clip.id === selectedClip.id);
    const nextClip = index >= 0 ? ordered[index + 1] : null;
    if (!nextClip) return;
    void prefetchClipPreview(project.id, nextClip.id).catch(() => {
      // Prefetch is best-effort; the video request will surface any real error.
    });
  }, [analysisOnlyYoutube, project, clips, selectedClip]);

  // Space toggles playback when focus is not in a form control or dialog.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (event.repeat) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          tag === "BUTTON" ||
          tag === "A" ||
          target.isContentEditable
        ) {
          return;
        }
      }
      if (document.querySelector('[role="dialog"]')) return;
      if (!project || project.status !== "ready") return;
      event.preventDefault();
      setPlaying((value) => !value);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [project]);

  // ------------------------------------------------------------------ callbacks: settings
  const handleStyleChange = useCallback(
    (patch: Partial<CaptionStyle>) => {
      setCaptionStyle((prev) => ({ ...prev, ...patch }));
    },
    [setCaptionStyle],
  );

  const handleResetStyle = useCallback(() => {
    setCaptionStyle({ ...DEFAULT_CAPTION_STYLE });
  }, [setCaptionStyle]);

  const handleDetectionChange = useCallback(
    (patch: Partial<DetectionParams>) => {
      setDetectionParams((prev) => ({ ...prev, ...patch }));
    },
    [setDetectionParams],
  );

  const persistConfig = useCallback(
    async (patch: Partial<AppConfig>): Promise<AppConfig | null> => {
      try {
        const payload = await updateConfig(patch);
        if (mountedRef.current) setTranscribeConfig(payload.config);
        return payload.config;
      } catch (err) {
        push("error", errorMessage(err));
        return null;
      }
    },
    [push],
  );

  const handleTranscribeOptionsChange = useCallback(
    (patch: Partial<TranscribeOptions>) => {
      setTranscribeOptions((prev) => ({ ...prev, ...patch }));
      if (patch.engine) {
        void persistConfig({ transcription_engine: patch.engine });
      }
    },
    [setTranscribeOptions, persistConfig],
  );

  const handleExportSettingsChange = useCallback(
    (patch: Partial<ExportSettings>) => {
      setExportSettings((prev) => ({ ...prev, ...patch }));
    },
    [setExportSettings],
  );

  // ------------------------------------------------------------------ callbacks: clips
  const handleSeek = useCallback(
    (time: number) => {
      setCurrentTime(clamp(time, 0, project?.duration ?? 0));
    },
    [project?.duration],
  );

  const handleSelectClip = useCallback(
    (clipId: string) => {
      const clip = clips.find((item) => item.id === clipId);
      if (!clip) return;
      setSelectedClipId(clipId);
      setCurrentTime(clip.start);
      setPlaying(false);
    },
    [clips],
  );

  const handleTrimClip = useCallback(
    async (clipId: string, start: number, end: number): Promise<boolean> => {
      if (!project) return false;
      if (detectingRef.current || transcribingRef.current || exportRunningRef.current) {
        push("warning", "Wait for the running job to finish before trimming clips.");
        return false;
      }
      const clip = project.clips.find((item) => item.id === clipId);
      if (!clip) return false;
      const duration = project.duration || 0;
      const nextStart = round(clamp(start, 0, duration), 3);
      const nextEnd = round(clamp(end, 0, duration), 3);
      if (nextEnd - nextStart < MIN_CLIP_LENGTH) {
        push("warning", `Clips must be at least ${MIN_CLIP_LENGTH} seconds long.`);
        return false;
      }
      const overlap = project.clips.find(
        (other) =>
          other.id !== clipId && nextStart < other.end - 0.011 && nextEnd > other.start + 0.011,
      );
      if (overlap) {
        push(
          "warning",
          `Clips cannot overlap — "${overlap.label}" covers ${formatClock(overlap.start, true)}–${formatClock(
            overlap.end,
            true,
          )}.`,
        );
        return false;
      }
      if (Math.abs(nextStart - clip.start) < 0.001 && Math.abs(nextEnd - clip.end) < 0.001) {
        return true;
      }
      try {
        const res = await patchClip(project.id, clipId, { start: nextStart, end: nextEnd });
        if (!mountedRef.current) return true;
        setProject((prev) => (prev ? { ...prev, clips: res.clips } : prev));
        if (clipId === selectedClipId) {
          setCurrentTime((value) => clamp(value, nextStart, nextEnd));
          setPlaying((value) => {
            if (value && currentTime >= nextEnd - 0.02) return false;
            return value;
          });
        }
        return true;
      } catch (err) {
        push("error", errorMessage(err));
        return false;
      }
    },
    [project, selectedClipId, currentTime, push],
  );

  const handleRenameClip = useCallback(
    async (clipId: string, label: string) => {
      if (!project) return;
      const trimmed = label.trim().slice(0, 80);
      if (!trimmed) return;
      try {
        const res = await patchClip(project.id, clipId, { label: trimmed });
        if (mountedRef.current) {
          setProject((prev) => (prev ? { ...prev, clips: res.clips } : prev));
        }
      } catch (err) {
        push("error", errorMessage(err));
      }
    },
    [project, push],
  );

  const handleToggleClipSelected = useCallback(
    async (clipId: string) => {
      if (!project) return;
      const clip = project.clips.find((item) => item.id === clipId);
      if (!clip) return;
      const next = !clip.selected;
      setProject((prev) =>
        prev
          ? {
              ...prev,
              clips: prev.clips.map((item) =>
                item.id === clipId ? { ...item, selected: next } : item,
              ),
            }
          : prev,
      );
      try {
        const res = await patchClip(project.id, clipId, { selected: next });
        if (mountedRef.current) {
          setProject((prev) => (prev ? { ...prev, clips: res.clips } : prev));
        }
      } catch (err) {
        if (mountedRef.current) {
          setProject((prev) =>
            prev
              ? {
                  ...prev,
                  clips: prev.clips.map((item) =>
                    item.id === clipId ? { ...item, selected: clip.selected } : item,
                  ),
                }
              : prev,
          );
        }
        push("error", errorMessage(err));
      }
    },
    [project, push],
  );

  const handleBulkSelect = useCallback(
    async (mode: "all" | "none" | "top", topN = 10) => {
      if (!project) return;
      if (detectingRef.current || transcribingRef.current || exportRunningRef.current) {
        push("warning", "Wait for the running job to finish before changing clip selection.");
        return;
      }
      const current = project.clips;
      if (current.length === 0) return;
      let keep: Set<string>;
      let message: string;
      if (mode === "all") {
        keep = new Set(current.map((clip) => clip.id));
        message = `Included all ${current.length} clip${current.length === 1 ? "" : "s"}.`;
      } else if (mode === "none") {
        keep = new Set();
        message = "Excluded all clips.";
      } else {
        const limit = Math.max(1, Math.min(current.length, Math.round(topN) || 1));
        const ranked = [...current].sort(
          (a, b) => (b.score || 0) - (a.score || 0) || a.start - b.start,
        );
        keep = new Set(ranked.slice(0, limit).map((clip) => clip.id));
        message = `Kept the top ${limit} clip${limit === 1 ? "" : "s"} by hype score.`;
      }
      if (current.every((clip) => clip.selected === keep.has(clip.id))) return;
      const previous = current;
      const next = current.map((clip) => ({ ...clip, selected: keep.has(clip.id) }));
      setProject((prev) => (prev ? { ...prev, clips: next } : prev));
      try {
        const res = await saveClips(project.id, next);
        if (!mountedRef.current) return;
        setProject((prev) =>
          prev
            ? { ...prev, clips: res.clips, captions: res.captions || prev.captions }
            : prev,
        );
        push("success", message);
      } catch (err) {
        if (mountedRef.current) {
          setProject((prev) => (prev ? { ...prev, clips: previous } : prev));
        }
        push("error", errorMessage(err));
      }
    },
    [project, push],
  );

  const handleDeleteClip = useCallback(
    async (clipId: string) => {
      if (!project) return;
      if (detectingRef.current || transcribingRef.current || exportRunningRef.current) {
        push("warning", "Wait for the running job to finish before deleting clips.");
        return;
      }
      const clip = project.clips.find((item) => item.id === clipId);
      try {
        const res = await deleteClip(project.id, clipId);
        if (!mountedRef.current) return;
        setProject((prev) => {
          if (!prev) return prev;
          const nextCaptions = { ...(prev.captions || {}) };
          delete nextCaptions[clipId];
          return { ...prev, clips: res.clips, captions: nextCaptions };
        });
        if (selectedClipId === clipId) setPlaying(false);
        push("success", `Deleted "${clip?.label || "clip"}".`);
      } catch (err) {
        push("error", errorMessage(err));
      }
    },
    [project, selectedClipId, push],
  );

  const handleReorderClips = useCallback(
    async (clipIds: string[]) => {
      if (!project) return;
      const previousClips = project.clips;
      const byId = new Map(previousClips.map((clip) => [clip.id, clip]));
      const nextClips = clipIds
        .map((id) => byId.get(id))
        .filter((clip): clip is Clip => Boolean(clip));
      setProject((prev) => (prev ? { ...prev, clips: nextClips } : prev));
      try {
        const res = await reorderClips(project.id, clipIds);
        if (mountedRef.current) {
          setProject((prev) => (prev ? { ...prev, clips: res.clips } : prev));
        }
      } catch (err) {
        if (mountedRef.current) {
          setProject((prev) => (prev ? { ...prev, clips: previousClips } : prev));
        }
        push("error", errorMessage(err));
      }
    },
    [project, push],
  );

  const handleUploadMusic = useCallback(
    async (file: File): Promise<ProjectMusicEntry | null> => {
      if (!project) return null;
      try {
        const res = await uploadProjectMusic(project.id, file);
        if (mountedRef.current) {
          setProject((prev) => (prev ? { ...prev, music: res.music } : prev));
        }
        push("success", `Background music set: ${res.music?.filename || file.name}`);
        return res.music ?? null;
      } catch (err) {
        push("error", errorMessage(err));
        return null;
      }
    },
    [project, push],
  );

  const handlePickLocalMusic = useCallback(
    async (path: string): Promise<ProjectMusicEntry | null> => {
      if (!project) return null;
      try {
        const res = await setLocalProjectMusic(project.id, path);
        if (mountedRef.current) {
          setProject((prev) => (prev ? { ...prev, music: res.music } : prev));
        }
        push("success", `Background music set: ${res.music?.filename || path}`);
        return res.music ?? null;
      } catch (err) {
        push("error", errorMessage(err));
        return null;
      }
    },
    [project, push],
  );

  const handleRemoveMusic = useCallback(async () => {
    if (!project) return;
    try {
      await deleteProjectMusic(project.id);
      if (mountedRef.current) {
        setProject((prev) => (prev ? { ...prev, music: null } : prev));
      }
      push("success", "Background music removed.");
    } catch (err) {
      push("error", errorMessage(err));
    }
  }, [project, push]);

  const handleMusicChanged = useCallback((music: ProjectMusicEntry | null) => {
    setProject((prev) => (prev ? { ...prev, music } : prev));
  }, []);

  const handleAddClip = useCallback(async () => {
    if (!project || adding) return;
    if (detectingRef.current || transcribingRef.current || exportRunningRef.current) {
      push("warning", "Wait for the running job to finish before adding clips.");
      return;
    }
    const allGaps = freeGaps(project.clips, project.duration || 0);
    if (!allGaps.length) {
      push("warning", "No free gap long enough for another clip.");
      return;
    }
    const preferred = currentTime;
    const containing = allGaps.find(
      (gap) => preferred >= gap.start - 0.001 && preferred <= gap.end - MIN_CLIP_LENGTH,
    );
    const largest = allGaps.reduce((best, gap) =>
      gap.end - gap.start > best.end - best.start ? gap : best,
    );
    const target = allGaps.find((gap) => gap.end - gap.start >= NEW_CLIP_TARGET_LENGTH) ?? largest;
    const gap = containing ?? target;
    let start = gap.start;
    if (containing) {
      const desired = Math.min(NEW_CLIP_TARGET_LENGTH, gap.end - gap.start);
      start = gap.end - preferred >= desired ? preferred : gap.start;
    }
    start = round(clamp(start, gap.start, gap.end - MIN_CLIP_LENGTH), 3);
    let end = round(Math.min(gap.end, start + NEW_CLIP_TARGET_LENGTH), 3);
    if (end - start < MIN_CLIP_LENGTH) {
      end = round(Math.min(gap.end, start + MIN_CLIP_LENGTH), 3);
    }
    if (end - start < MIN_CLIP_LENGTH) {
      start = round(gap.start, 3);
      end = round(Math.min(gap.end, start + NEW_CLIP_TARGET_LENGTH), 3);
    }
    setAdding(true);
    try {
      const res = await addClip(project.id, {
        start,
        end,
        label: `Custom clip ${project.clips.length + 1}`,
      });
      if (!mountedRef.current) return;
      setProject((prev) => (prev ? { ...prev, clips: res.clips } : prev));
      setSelectedClipId(res.clip.id);
      setCurrentTime(res.clip.start);
      setPlaying(false);
      push("success", `Added "${res.clip.label}" (${formatDuration(res.clip.end - res.clip.start)}).`);
    } catch (err) {
      push("error", errorMessage(err));
    } finally {
      if (mountedRef.current) setAdding(false);
    }
  }, [project, adding, currentTime, push]);

  // ------------------------------------------------------------------ callbacks: jobs
  const handleDetect = useCallback(async () => {
    if (!project || detectingRef.current) return;
    if (project.status !== "ready") return;
    detectingRef.current = true;
    setPlaying(false);
    setDetectJob({
      id: "pending",
      type: "detect_highlights",
      project_id: project.id,
      status: "queued",
      progress: 0,
      message: "Starting highlight detection…",
      result: null,
      error: null,
      created_at: Date.now() / 1000,
      started_at: null,
      finished_at: null,
    });
    try {
      const accepted = project.clips.length
        ? await redetectHighlights(project.id, detectionParams)
        : await detectHighlights(project.id, detectionParams);
      if (mountedRef.current) setDetectJob(accepted.job);
      const final = await waitForJob(
        accepted.job.id,
        (job) => {
          if (mountedRef.current) setDetectJob(job);
        },
        { intervalMs: 450 },
      );
      if (final.status === "completed") {
        const fresh = await refreshProject();
        const result = final.result as DetectionResult | null;
        const count = result?.clips?.length ?? fresh?.clips.length ?? 0;
        if (fresh) {
          setSelectedClipId(null);
          setCurrentTime(0);
        }
        push("success", count ? `Detected ${count} clip${count === 1 ? "" : "s"}.` : "No highlight clips found — try raising sensitivity.");
      } else {
        push("error", final.error || "Highlight detection failed.");
      }
    } catch (err) {
      push("error", errorMessage(err));
    } finally {
      detectingRef.current = false;
      if (mountedRef.current) setDetectJob(null);
    }
  }, [project, detectionParams, refreshProject, push]);

  const handleTranscribe = useCallback(
    async (clipIds?: string[] | null, optionsOverride?: TranscribeOptions) => {
      if (!project || transcribingRef.current) return;
      if (project.status !== "ready") return;
      const options = optionsOverride ?? transcribeOptions;
      transcribingRef.current = true;
      setPlaying(false);
      setTranscribeError(null);
      setTranscribeJob({
        id: "pending",
        type: "transcribe_clips",
        project_id: project.id,
        status: "queued",
        progress: 0,
        message: "Starting transcription…",
        result: null,
        error: null,
        created_at: Date.now() / 1000,
        started_at: null,
        finished_at: null,
      });
      try {
        const accepted = await startTranscription(project.id, {
          clip_ids: clipIds ?? null,
          engine: options.engine,
          model_size: options.model_size,
          language: options.language,
          use_vad: options.use_vad,
          initial_prompt: options.initial_prompt?.trim() || null,
        });
        if (mountedRef.current) setTranscribeJob(accepted.job);
        const final = await waitForJob(
          accepted.job.id,
          (job) => {
            if (mountedRef.current) setTranscribeJob(job);
          },
          { intervalMs: 550 },
        );
        if (final.status === "completed") {
          setTranscribeError(null);
          await refreshProject();
          push("success", "Captions are ready — review them in the Captions tab.");
        } else {
          const message = final.error || "Transcription failed.";
          push("error", message);
          if (options.engine !== "local" && mountedRef.current) {
            setTranscribeError({ message, clipIds: clipIds ?? null, engine: options.engine });
          }
        }
      } catch (err) {
        const message = errorMessage(err);
        push("error", message);
        if (options.engine !== "local" && mountedRef.current) {
          setTranscribeError({ message, clipIds: clipIds ?? null, engine: options.engine });
        }
      } finally {
        transcribingRef.current = false;
        if (mountedRef.current) setTranscribeJob(null);
      }
    },
    [project, transcribeOptions, refreshProject, push],
  );

  const handleSwitchToLocal = useCallback(() => {
    if (!transcribeError || transcribingRef.current) return;
    const clipIds = transcribeError.clipIds;
    const nextOptions: TranscribeOptions = { ...transcribeOptions, engine: "local" };
    setTranscribeOptions(nextOptions);
    void persistConfig({ transcription_engine: "local" });
    setTranscribeError(null);
    void handleTranscribe(clipIds, nextOptions);
  }, [transcribeError, transcribeOptions, setTranscribeOptions, persistConfig, handleTranscribe]);

  // ------------------------------------------------------------------ callbacks: captions
  const handleSaveCaptions = useCallback(
    async (segments: CaptionSegment[]): Promise<boolean> => {
      if (!project || !selectedClipId) return false;
      try {
        const res = await updateClipCaptions(project.id, selectedClipId, {
          segments,
          language: selectedCaption?.language,
        });
        if (!mountedRef.current) return true;
        setProject((prev) =>
          prev
            ? {
                ...prev,
                captions: { ...(prev.captions || {}), [selectedClipId]: res.caption },
              }
            : prev,
        );
        push("success", "Captions saved.");
        return true;
      } catch (err) {
        push("error", errorMessage(err));
        return false;
      }
    },
    [project, selectedClipId, selectedCaption?.language, push],
  );

  const handleDeleteCaptions = useCallback(async (): Promise<boolean> => {
    if (!project || !selectedClipId) return false;
    try {
      await deleteClipCaptions(project.id, selectedClipId);
      if (!mountedRef.current) return true;
      const clipId = selectedClipId;
      setProject((prev) => {
        if (!prev) return prev;
        const nextCaptions = { ...(prev.captions || {}) };
        delete nextCaptions[clipId];
        return { ...prev, captions: nextCaptions };
      });
      push("success", "Captions deleted.");
      return true;
    } catch (err) {
      push("error", errorMessage(err));
      return false;
    }
  }, [project, selectedClipId, push]);

  // ------------------------------------------------------------------ callbacks: exports
  const handleOpenExportModal = useCallback(() => {
    setExportModalOpen(true);
    void fetchExports();
  }, [fetchExports]);

  const handleOpenCompileModal = useCallback(() => {
    handleExportSettingsChange({ mode: "merged" });
    setExportModalOpen(true);
    void fetchExports();
  }, [handleExportSettingsChange, fetchExports]);

  const handleDownloadSubtitles = useCallback(
    async (format: "srt" | "ass", clipId?: string | null): Promise<boolean> => {
      if (!project) return false;
      try {
        const res = await requestSubtitles(project.id, {
          format,
          clip_id: clipId ?? null,
          clip_ids: clipId ? null : project.clips.filter((c) => c.selected).map((c) => c.id),
          style: captionStyle,
          aspect: exportSettings.aspect,
          transition: exportSettings.transition,
          transition_duration: exportSettings.transition_duration,
        });
        triggerBrowserDownload(res.url, res.filename);
        push("success", `Downloaded ${res.filename} (${res.cues} cue${res.cues === 1 ? "" : "s"}).`);
        return true;
      } catch (err) {
        push("error", errorMessage(err));
        return false;
      }
    },
    [project, captionStyle, exportSettings, push],
  );

  const handleStartExport = useCallback(async () => {
    if (!project || exportRunningRef.current) return;
    if (project.status !== "ready") return;
    const includedIds = project.clips.filter((clip) => clip.selected).map((clip) => clip.id);
    if (!includedIds.length) {
      setExportError("No clips are marked as included.");
      return;
    }
    exportRunningRef.current = true;
    setExportRunning(true);
    setExportError(null);
    setExportResult(null);
    setExportJob(null);
    setExportPhase("idle");
    setPlaying(false);
    try {
      // Analyze-first YouTube projects only hold audio + heatmap metadata, so
      // download the selected clip sections (yt-dlp --download-sections) before
      // rendering. Already-covered sections are skipped by the backend.
      let latestProject = project;
      if (project.source_type === "youtube" && !project.has_source_video) {
        const includedClips = project.clips.filter((clip) => includedIds.includes(clip.id));
        const missingIds = includedClips
          .filter((clip) => !sectionCoversClip(latestProject, clip))
          .map((clip) => clip.id);
        if (missingIds.length > 0) {
          setExportPhase("download");
          const acceptedSections = await downloadClipSections(project.id, missingIds);
          if (mountedRef.current) setExportJob(acceptedSections.job);
          const sectionsFinal = await waitForJob(
            acceptedSections.job.id,
            (job) => {
              if (mountedRef.current) setExportJob(job);
            },
            { intervalMs: 600 },
          );
          if (!mountedRef.current) return;
          if (sectionsFinal.status !== "completed") {
            const message = sectionsFinal.error || "Downloading the selected clip sections failed.";
            setExportError(message);
            push("error", message);
            return;
          }
          const refreshed = await refreshProject();
          if (refreshed) latestProject = refreshed;
          const stillMissing = includedClips.filter((clip) => !sectionCoversClip(latestProject, clip));
          if (stillMissing.length > 0) {
            const message = `Clip section download did not cover: ${stillMissing
              .map((clip) => clip.label)
              .join(", ")}. Try again or trim the clip.`;
            setExportError(message);
            push("error", message);
            return;
          }
        }
      }
      setExportPhase("render");
      const accepted = await startExport(
        project.id,
        exportSettings,
        captionStyle,
        includedIds,
        exportSettings.captions_enabled,
      );
      if (mountedRef.current) setExportJob(accepted.job);
      const final = await waitForJob(
        accepted.job.id,
        (job) => {
          if (mountedRef.current) setExportJob(job);
        },
        { intervalMs: 600 },
      );
      if (!mountedRef.current) return;
      if (final.status === "completed") {
        const result = final.result as ExportJobResult;
        const rendered = result.exports ?? [];
        setExportResult({ ...result, exports: rendered, warnings: result.warnings ?? [] });
        setExportsList(rendered);
        if (result.output_dir) setOutputDir(result.output_dir);
        const count = rendered.length;
        push(
          result.warnings?.length ? "warning" : "success",
          `Export finished — ${count} file${count === 1 ? "" : "s"} rendered.`,
        );
        if (result.gpu_fallback) {
          push("info", "GPU encoding was unavailable mid-render, so the export fell back to CPU (libx264).");
        }
        void refreshProject();
        void fetchExports();
      } else {
        const message = final.error || "Export failed.";
        setExportError(message);
        push("error", message);
      }
    } catch (err) {
      const message = errorMessage(err);
      if (mountedRef.current) {
        setExportError(message);
        push("error", message);
      }
    } finally {
      exportRunningRef.current = false;
      if (mountedRef.current) {
        setExportRunning(false);
        setExportJob(null);
        setExportPhase("idle");
      }
    }
  }, [project, exportSettings, captionStyle, refreshProject, fetchExports, push]);

  const handleDeleteExport = useCallback(
    async (filename: string): Promise<boolean> => {
      if (!project) return false;
      try {
        const res = await deleteExport(project.id, filename);
        if (mountedRef.current) {
          setExportsList(res.exports || []);
          setProject((prev) =>
            prev ? { ...prev, exports: res.exports || [] } : prev,
          );
        }
        push("success", "Export file deleted.");
        return true;
      } catch (err) {
        push("error", errorMessage(err));
        return false;
      }
    },
    [project, push],
  );

  const handleOpenExportFolder = useCallback(async () => {
    if (!project) return;
    try {
      const res = await openExportFolder(project.id);
      if (!res.opened) {
        push("warning", res.message || `Open this folder manually: ${res.path}`);
      }
    } catch (err) {
      push("error", errorMessage(err));
    }
  }, [project, push]);

  // ------------------------------------------------------------ thumbnail tools
  const handleDeleteThumbnail = useCallback(
    async (filename: string): Promise<boolean> => {
      if (!project) return false;
      try {
        const res = await deleteProjectThumbnail(project.id, filename);
        if (mountedRef.current) {
          setThumbnailsList(res.thumbnails || []);
        }
        push("success", "Thumbnail deleted.");
        return true;
      } catch (err) {
        push("error", errorMessage(err));
        return false;
      }
    },
    [project, push],
  );

  const handleCaptureFrame = useCallback(
    async (timeOverride?: number) => {
      if (!project || capturingFrame) return;
      const time =
        typeof timeOverride === "number" && Number.isFinite(timeOverride)
          ? timeOverride
          : currentTime;
      const clipId =
        selectedClip && time >= selectedClip.start - 0.05 && time <= selectedClip.end + 0.05
          ? selectedClip.id
          : null;
      setCapturingFrame(true);
      try {
        const res = await captureThumbnailFrame(project.id, Math.max(0, time), clipId);
        if (!mountedRef.current) return;
        const capturedTime = res.frame.time ?? Math.max(0, time);
        setCapturedFrame({ ...res.frame, kind: "capture", time: capturedTime });
        setRightTab("thumbnail");
        push(
          "success",
          `Captured current frame at ${formatClock(capturedTime, true)} — edit it on the Thumbnail canvas.`,
        );
      } catch (err) {
        push("error", errorMessage(err));
      } finally {
        if (mountedRef.current) setCapturingFrame(false);
      }
    },
    [capturingFrame, currentTime, project, push, selectedClip],
  );

  // ------------------------------------------------------------------ render: loading / errors
  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-ink-950">
        <div className="flex flex-col items-center gap-3 text-slate-400">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-accent to-accent-pink shadow-glow">
            <Scissors className="h-5 w-5 text-white" />
          </div>
          <div className="flex items-center gap-2 text-sm">
            <Spinner className="h-4 w-4 text-accent-soft" />
            Loading project…
          </div>
        </div>
      </div>
    );
  }

  if (loadError || !project) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-ink-950 px-4">
        <div className="panel w-full max-w-md p-6 text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-rose-500/15 text-rose-300">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold text-white">Could not open this project</h1>
          <p className="mt-1.5 break-words text-xs leading-relaxed text-slate-400">
            {loadError || "Project not found."}
          </p>
          <div className="mt-5 flex items-center justify-center gap-2">
            <Link href="/" className="btn-secondary">
              <ArrowLeft className="h-4 w-4" />
              Back to projects
            </Link>
            <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (project.status === "error") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-ink-950 px-4">
        <div className="panel w-full max-w-md p-6 text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-rose-500/15 text-rose-300">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <h1 className="text-base font-semibold text-white">This project failed to prepare</h1>
          <p className="mt-1.5 break-words text-xs leading-relaxed text-slate-400">
            {project.error || "The source video could not be downloaded or analyzed."}
          </p>
          <div className="mt-5 flex items-center justify-center gap-2">
            <Link href="/" className="btn-primary">
              <ArrowLeft className="h-4 w-4" />
              Back to projects
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (project.status !== "ready") {
    const downloading = project.status === "downloading";
    return (
      <div className="flex min-h-screen items-center justify-center bg-ink-950 px-4">
        <div className="panel w-full max-w-md p-6 text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-accent/15 text-accent-soft">
            <Spinner className="h-5 w-5" />
          </div>
          <h1 className="truncate text-base font-semibold text-white">{project.title || "Preparing project"}</h1>
          <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
            {downloading
              ? "Fetching video info, audio and analysing highlights…"
              : "Probing the video, building the waveform and analyzing highlights…"}
          </p>
          <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
            This page updates automatically as soon as the project is ready. You can also head back —
            the project will show up in Recent projects.
          </p>
          <div className="mt-5 flex items-center justify-center">
            <Link href="/" className="btn-secondary">
              <ArrowLeft className="h-4 w-4" />
              Back to projects
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // ------------------------------------------------------------------ render: editor
  const sourceMeta = SOURCE_META[project.source_type] ?? SOURCE_META.upload;
  const previewCaption = selectedCaption?.segments ?? null;
  const detectProgress = detectJob?.progress ?? 0;
  const detectMessage = detectJob?.message ?? "";
  const transcribeProgress = transcribeJob?.progress ?? 0;
  const transcribeMessage = transcribeJob?.message ?? "";
  const exportProgress = exportJob?.progress ?? 0;
  const exportMessage = exportJob?.message ?? "";
  const heatmapAvailable = (project.heatmap?.length ?? 0) > 0;
  const youtubeId = youtubeIdFor(project);
  const sourceMissing = project.has_source_video === false && !analysisOnlyYoutube;
  const downloadedClipCount = analysisOnlyYoutube
    ? clips.filter((clip) => sectionCoversClip(project, clip)).length
    : clips.length;

  const setAspect = (aspect: ExportSettings["aspect"]) => handleExportSettingsChange({ aspect });
  const setVerticalFill = (vertical_fill: ExportSettings["vertical_fill"]) =>
    handleExportSettingsChange({ vertical_fill });

  return (
    <div className="flex h-screen min-h-0 flex-col overflow-hidden bg-ink-950 text-slate-100">
      {/* top bar */}
      <header className="relative z-20 flex shrink-0 flex-wrap items-center gap-2.5 border-b border-white/[0.06] bg-ink-900/80 px-3 py-2.5 backdrop-blur sm:px-4">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-slate-400 transition hover:bg-white/[0.06] hover:text-white"
          title="Back to project library"
        >
          <ArrowLeft className="h-4 w-4" />
          <span className="hidden sm:inline">Projects</span>
        </Link>
        <div className="h-5 w-px bg-white/10" />
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-accent-pink shadow-glow">
            <Scissors className="h-3.5 w-3.5 text-white" />
          </div>
          <div className="min-w-0">
            <h1
              className="max-w-[38vw] truncate text-sm font-semibold leading-tight text-white sm:max-w-[34vw] lg:max-w-[30vw]"
              title={project.title}
            >
              {project.title || "Untitled project"}
            </h1>
            <div className="mt-0.5 flex items-center gap-2 text-[10px] text-slate-500">
              <span className="hidden items-center gap-1 sm:inline-flex">
                {sourceMeta.icon}
                {sourceMeta.label}
              </span>
              <span className="inline-flex items-center gap-1 font-mono">
                <Film className="h-2.5 w-2.5" />
                {formatClock(project.duration || 0)}
              </span>
              <span className="hidden font-mono md:inline">
                {project.width && project.height
                  ? `${project.width}×${project.height}`
                  : "size on export"}
              </span>
              {project.fps ? <span className="font-mono">{Math.round(project.fps)} fps</span> : null}
            </div>
          </div>
        </div>

        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <SystemBar compact onError={(message) => push("error", message)} />
          <button
            type="button"
            onClick={handleOpenCompileModal}
            className="btn-secondary px-3 py-2 text-xs"
            title="Compile the checked clips in order with transitions, music and beat-synced cuts"
          >
            <Layers className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Compile Selected Clips</span>
            <span className="sm:hidden">Compile</span>
          </button>
          <button
            type="button"
            onClick={handleOpenExportModal}
            className={cn("btn-primary px-3.5 py-2 text-xs", exportRunning && "opacity-90")}
            title="Open export options"
          >
            {exportRunning ? <Spinner className="h-3.5 w-3.5" /> : <Rocket className="h-3.5 w-3.5" />}
            <span>{exportRunning ? "Exporting…" : "Export"}</span>
          </button>
        </div>
      </header>

      {/* workspace */}
      <div className="min-h-0 flex-1 overflow-y-auto lg:overflow-hidden">
        <div className="flex min-h-full flex-col gap-3 p-3 lg:h-full lg:min-h-0 lg:flex-row lg:gap-3 lg:p-3.5">
          {/* left: clips + detection */}
          <aside className="flex max-h-[70vh] shrink-0 flex-col lg:h-auto lg:max-h-none lg:min-h-0 lg:w-[308px] xl:w-[326px]">
            <ClipList
              clips={clips}
              selectedClipId={selectedClipId}
              captions={captions}
              detection={detectionParams}
              onDetectionChange={handleDetectionChange}
              onDetect={() => void handleDetect()}
              detecting={detecting}
              detectProgress={detectProgress}
              detectMessage={detectMessage}
              heatmapAvailable={heatmapAvailable}
              onSelect={handleSelectClip}
              onToggleSelected={(clipId) => void handleToggleClipSelected(clipId)}
              onRename={(clipId, label) => void handleRenameClip(clipId, label)}
              onTrim={handleTrimClip}
              onDelete={(clipId) => void handleDeleteClip(clipId)}
              onAddClip={() => void handleAddClip()}
              canAddClip={canAddClip}
              adding={adding}
              onReorder={(clipIds) => void handleReorderClips(clipIds)}
              onBulkSelect={(mode, topN) => void handleBulkSelect(mode, topN)}
              busy={detecting || transcribing || exportRunning}
              duration={project.duration || 0}
            />
          </aside>

          {/* center: preview + timeline */}
          <section className="flex min-h-[560px] min-w-0 flex-1 flex-col gap-3 lg:min-h-0">
            {sourceMissing && (
              <div className="flex shrink-0 items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-[11px] leading-snug text-amber-200">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                The source video file is missing on disk. Preview and export are unavailable until the
                file is back in place.
              </div>
            )}
            {analysisOnlyYoutube && (
              <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-sky-500/25 bg-sky-500/[0.08] px-3 py-2 text-[11px] leading-snug text-sky-200">
                <Youtube className="h-3.5 w-3.5 shrink-0" />
                <span>
                  Analyze-first mode: each clip preview plays from a fast cached 360p local copy (±10 s
                  buffer), and only the clip ranges you export are downloaded in full quality.
                </span>
                <span className="ml-auto rounded-full bg-black/25 px-2 py-0.5 font-mono text-[10px]">
                  {downloadedClipCount}/{clips.length} sections saved
                </span>
              </div>
            )}
            <Preview
              projectId={project.id}
              duration={project.duration || 0}
              width={project.width || 0}
              height={project.height || 0}
              thumbnail={project.thumbnail ?? null}
              selectedClip={selectedClip}
              captionSegments={previewCaption}
              captionStyle={captionStyle}
              showCaptions={exportSettings.captions_enabled}
              aspect={exportSettings.aspect}
              verticalFill={exportSettings.vertical_fill}
              verticalScale={exportSettings.vertical_scale}
              verticalOffsetY={exportSettings.vertical_offset_y}
              blurSigma={exportSettings.blur_sigma}
              darken={exportSettings.darken}
              onAspectChange={setAspect}
              onVerticalFillChange={setVerticalFill}
              onVerticalScaleChange={(value) => handleExportSettingsChange({ vertical_scale: value })}
              onVerticalOffsetYChange={(value) => handleExportSettingsChange({ vertical_offset_y: value })}
              onBlurSigmaChange={(value) => handleExportSettingsChange({ blur_sigma: value })}
              onDarkenChange={(value) => handleExportSettingsChange({ darken: value })}
              currentTime={currentTime}
              playing={playing}
              onTimeChange={setCurrentTime}
              onPlayingChange={setPlaying}
              onSetClipStart={() => {
                if (selectedClip) void handleTrimClip(selectedClip.id, currentTime, selectedClip.end);
              }}
              onSetClipEnd={() => {
                if (selectedClip) void handleTrimClip(selectedClip.id, selectedClip.start, currentTime);
              }}
              onCaptureFrame={(time) => void handleCaptureFrame(time)}
              capturingFrame={capturingFrame}
              onMediaReady={prefetchNextClip}
              peaks={peaks}
              clips={clips}
              onSeek={handleSeek}
              onSelectClip={handleSelectClip}
              onTrimClip={handleTrimClip}
              previewStream={analysisOnlyYoutube}
              youtubeId={youtubeId}
            />
          </section>

          {/* right: captions / style */}
          <aside className="flex h-[660px] shrink-0 flex-col lg:h-auto lg:min-h-0 lg:w-[338px] xl:w-[362px]">
            <div className="panel flex h-full min-h-0 flex-col overflow-hidden">
              <div className="flex shrink-0 items-center gap-1 border-b border-white/5 px-2 pt-2">
                {(
                  [
                    {
                      id: "captions" as RightTab,
                      label: "Captions",
                      icon: <Captions className="h-3.5 w-3.5" />,
                    },
                    {
                      id: "style" as RightTab,
                      label: "Style",
                      icon: <Palette className="h-3.5 w-3.5" />,
                    },
                    {
                      id: "thumbnail" as RightTab,
                      label: "Thumbnails",
                      icon: <ImageIcon className="h-3.5 w-3.5" />,
                    },
                  ]
                ).map((tab) => {
                  const active = rightTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setRightTab(tab.id)}
                      className={cn(
                        "relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-t-lg px-2.5 py-2.5 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 xl:px-3",
                        active ? "text-white" : "text-slate-400 hover:text-slate-200",
                      )}
                    >
                      {tab.icon}
                      {tab.label}
                      {tab.id === "captions" && selectedCaption && (
                        <span
                          className={cn(
                            "h-1.5 w-1.5 rounded-full",
                            active ? "bg-accent-soft" : "bg-emerald-400/80",
                          )}
                          title="Selected clip has captions"
                        />
                      )}
                      {active && (
                        <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent" />
                      )}
                    </button>
                  );
                })}
                <span className="ml-auto min-w-0 truncate pl-1 pr-2 text-[10px] text-slate-500">
                  {selectedClip ? selectedClip.label : "No clip"}
                </span>
              </div>

              <div className="min-h-0 flex-1">
                <div className={cn("h-full min-h-0", rightTab !== "captions" && "hidden")}>
                  <CaptionsPanel
                    clip={selectedClip}
                    caption={selectedCaption}
                    transcribeOptions={transcribeOptions}
                    onTranscribeOptionsChange={handleTranscribeOptionsChange}
                    onTranscribe={(clipIds) => void handleTranscribe(clipIds)}
                    transcribing={transcribing}
                    transcribeProgress={transcribeProgress}
                    transcribeMessage={transcribeMessage}
                    config={transcribeConfig}
                    onSaveConfig={persistConfig}
                    transcribeError={transcribeError}
                    onSwitchToLocal={handleSwitchToLocal}
                    onNotify={(message) => push("error", message)}
                    onSave={handleSaveCaptions}
                    onDelete={handleDeleteCaptions}
                    onDownloadSubtitle={(format) => handleDownloadSubtitles(format, selectedClipId)}
                    selectedClipCount={selectedClipCount}
                    busy={detecting || exportRunning}
                  />
                </div>
                <div className={cn("h-full min-h-0", rightTab !== "style" && "hidden")}>
                  <StylePanel
                    style={captionStyle}
                    onChange={handleStyleChange}
                    onReset={handleResetStyle}
                    fonts={fonts}
                    fontsLoading={fontsLoading}
                    onRefreshFonts={() => void fetchFonts()}
                  />
                </div>
                <div className={cn("h-full min-h-0", rightTab !== "thumbnail" && "hidden")}>
                  <ThumbnailsPanel
                    active={rightTab === "thumbnail"}
                    projectId={project.id}
                    clip={selectedClip}
                    currentTime={currentTime}
                    fonts={fonts}
                    fontsLoading={fontsLoading}
                    onRefreshFonts={() => void fetchFonts()}
                    capturedFrame={capturedFrame}
                    onNotify={push}
                    onThumbnailsChanged={() => void fetchExports()}
                  />
                </div>
              </div>
            </div>
          </aside>
        </div>
      </div>

      <ExportModal
        open={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
        projectId={project.id}
        width={project.width || 0}
        height={project.height || 0}
        fps={project.fps || 0}
        clips={clips}
        captions={captions}
        music={project.music ?? null}
        onUploadMusic={handleUploadMusic}
        onPickLocalMusic={handlePickLocalMusic}
        onRemoveMusic={handleRemoveMusic}
        onMusicChanged={handleMusicChanged}
        style={captionStyle}
        settings={exportSettings}
        onSettingsChange={handleExportSettingsChange}
        exporting={exportRunning}
        exportPhase={exportPhase}
        exportProgress={exportProgress}
        exportMessage={exportMessage}
        exportError={exportError}
        exportResult={exportResult}
        exports={exportsList}
        thumbnails={thumbnailsList}
        outputDir={outputDir}
        exportsLoading={exportsLoading}
        onStart={() => void handleStartExport()}
        onDownloadSubtitles={handleDownloadSubtitles}
        onDeleteExport={handleDeleteExport}
        onDeleteThumbnail={handleDeleteThumbnail}
        onOpenFolder={() => void handleOpenExportFolder()}
        onRefreshExports={() => void fetchExports()}
      />

      {/* Keep editor toasts within the right-hand panel so they never cover the timeline controls. */}
      <ToastStack toasts={toasts} onDismiss={dismiss} widthClass="w-[min(92vw,326px)]" />
    </div>
  );
}
