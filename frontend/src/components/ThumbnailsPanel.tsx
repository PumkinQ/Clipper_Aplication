"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Badge,
  Camera,
  Check,
  Circle,
  Cloud,
  Cpu,
  Download,
  FlipHorizontal2,
  Image as ImageIcon,
  ImagePlus,
  Palette,
  RefreshCw,
  Save,
  Smile,
  Sparkles,
  Trash2,
  Type,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import {
  cloneThumbnailStyleAI,
  composeThumbnailLocal,
  createThumbnailCutout,
  deleteProjectThumbnail,
  deleteThumbnailPreset,
  deleteThumbnailReference,
  exportThumbnail,
  getConfig,
  getThumbnailFrames,
  listProjectThumbnails,
  listThumbnailPresets,
  listThumbnailReferences,
  saveThumbnailPreset,
  uploadThumbnailAsset,
  uploadThumbnailReference,
} from "@/lib/api";
import { cn, errorMessage, formatBytes, formatClock } from "@/lib/format";
import {
  DEFAULT_SUBJECT_SETTINGS,
  THUMBNAIL_ASPECT_OPTIONS,
  THUMBNAIL_DIMENSIONS,
  createDefaultThumbnailSpec,
  createGraphicLayer,
  createPresetSpec,
  createTextLayer,
  mergePresetSpec,
} from "@/lib/thumbnail";
import type {
  AppConfig,
  Clip,
  FontsResponse,
  ThumbnailAspect,
  ThumbnailAsset,
  ThumbnailEntry,
  ThumbnailGraphicLayer,
  ThumbnailGraphicType,
  ThumbnailLayer,
  ThumbnailLocalSettings,
  ThumbnailMode,
  ThumbnailPreset,
  ThumbnailSpec,
  ThumbnailStyleReference,
  ThumbnailTextLayer,
} from "@/lib/types";
import { ThumbnailCanvas, type ThumbnailCanvasHandle } from "./ThumbnailCanvas";
import type { ToastKind } from "./Toasts";
import {
  ColorField,
  ConfirmDialog,
  SegmentedControl,
  Slider,
  Spinner,
  Toggle,
} from "./ui";

export interface ThumbnailsPanelProps {
  active: boolean;
  projectId: string;
  clip: Clip | null;
  currentTime: number;
  fonts: FontsResponse | null;
  fontsLoading: boolean;
  onRefreshFonts: () => void;
  capturedFrame: ThumbnailAsset | null;
  onNotify: (kind: ToastKind, message: string) => void;
  onThumbnailsChanged?: () => void;
}

const FALLBACK_FONTS = ["Impact", "Arial Black", "Arial", "Verdana", "Georgia", "Trebuchet MS"];

function triggerDownload(url: string, filename: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function shortTime(iso?: string): string {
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

function PanelSection({
  title,
  icon,
  right,
  children,
}: {
  title: string;
  icon?: React.ReactNode;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-300">
          {icon}
          <span>{title}</span>
        </div>
        {right}
      </div>
      <div className="space-y-2.5">{children}</div>
    </section>
  );
}

export function ThumbnailsPanel({
  active,
  projectId,
  clip,
  currentTime,
  fonts,
  fontsLoading,
  onRefreshFonts,
  capturedFrame,
  onNotify,
  onThumbnailsChanged,
}: ThumbnailsPanelProps) {
  const [spec, setSpec] = useState<ThumbnailSpec>(() => createDefaultThumbnailSpec("youtube"));
  const specRef = useRef(spec);
  specRef.current = spec;
  const [sourceAsset, setSourceAsset] = useState<ThumbnailAsset | null>(null);
  const sourceRef = useRef<ThumbnailAsset | null>(null);
  sourceRef.current = sourceAsset;
  const [selectedId, setSelectedId] = useState<string | null>("title_main");
  const [reactionAsset, setReactionAsset] = useState<ThumbnailAsset | null>(null);

  const [frames, setFrames] = useState<ThumbnailAsset[]>([]);
  const [framesClipId, setFramesClipId] = useState<string | null>(null);
  const [framesLoading, setFramesLoading] = useState(false);
  const framesSeqRef = useRef(0);

  const [referenceList, setReferenceList] = useState<ThumbnailStyleReference[]>([]);
  const [selectedRefs, setSelectedRefs] = useState<string[]>([]);
  const [refsLoading, setRefsLoading] = useState(false);
  const [refsUploading, setRefsUploading] = useState(false);

  const [presets, setPresets] = useState<ThumbnailPreset[]>([]);
  const [presetName, setPresetName] = useState("");
  const [presetsBusy, setPresetsBusy] = useState(false);

  const [thumbnails, setThumbnails] = useState<ThumbnailEntry[]>([]);
  const [thumbsDir, setThumbsDir] = useState<string | null>(null);
  const [thumbsLoading, setThumbsLoading] = useState(false);
  const [confirmThumb, setConfirmThumb] = useState<ThumbnailEntry | null>(null);
  const [deletingThumb, setDeletingThumb] = useState(false);

  const [config, setConfig] = useState<AppConfig | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [subjectBusy, setSubjectBusy] = useState<"upload" | "cutout" | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportTitle, setExportTitle] = useState("");
  const [lastExport, setLastExport] = useState<ThumbnailEntry | null>(null);

  const localSeqRef = useRef(0);
  const localTimerRef = useRef<number | null>(null);
  const aiBaseRef = useRef<{ asset: string; url: string; aspect: ThumbnailAspect; source: string } | null>(null);
  const canvasRef = useRef<ThumbnailCanvasHandle | null>(null);
  const reactionInputRef = useRef<HTMLInputElement | null>(null);
  const refsInputRef = useRef<HTMLInputElement | null>(null);
  const lastCaptureKeyRef = useRef<string | null>(null);

  const dims = THUMBNAIL_DIMENSIONS[spec.aspect];
  const aiProvider = useMemo(() => {
    if (!config) return null;
    if (config.gemini_api_key?.trim()) {
      return { name: "Gemini", model: config.gemini_image_model || "gemini-2.5-flash-image" };
    }
    if (config.openai_api_key?.trim()) return { name: "OpenAI", model: "gpt-image-1" };
    if (config.fal_api_key?.trim()) return { name: "Fal", model: "fal-ai/nano-banana/edit" };
    return null;
  }, [config]);

  // ------------------------------------------------------------------ loaders
  const refreshConfig = useCallback(async () => {
    try {
      const next = await getConfig();
      setConfig(next);
    } catch {
      // Non-fatal: the Local Compositor works without config.
    }
  }, []);

  const refreshReferences = useCallback(async () => {
    setRefsLoading(true);
    try {
      const data = await listThumbnailReferences();
      const list = data.references || [];
      setReferenceList(list);
      setSelectedRefs((prev) => {
        const valid = prev.filter((name) => list.some((item) => item.filename === name));
        if (valid.length) return valid;
        return list.slice(0, 2).map((item) => item.filename);
      });
    } catch (err) {
      onNotify("error", errorMessage(err));
    } finally {
      setRefsLoading(false);
    }
  }, [onNotify]);

  const refreshPresets = useCallback(async () => {
    try {
      const data = await listThumbnailPresets();
      setPresets(data.presets || []);
    } catch (err) {
      onNotify("error", errorMessage(err));
    }
  }, [onNotify]);

  const refreshThumbnails = useCallback(async () => {
    setThumbsLoading(true);
    try {
      const data = await listProjectThumbnails(projectId);
      setThumbnails(data.thumbnails || []);
      setThumbsDir(data.output_dir || null);
    } catch (err) {
      onNotify("error", errorMessage(err));
    } finally {
      setThumbsLoading(false);
    }
  }, [onNotify, projectId]);

  useEffect(() => {
    void refreshReferences();
    void refreshPresets();
    void refreshThumbnails();
    void refreshConfig();
  }, [refreshConfig, refreshPresets, refreshReferences, refreshThumbnails]);

  useEffect(() => {
    if (!active) return;
    void refreshConfig();
  }, [active, refreshConfig]);

  // ------------------------------------------------------------ local compose
  const runLocalCompose = useCallback(
    async (
      source: ThumbnailAsset,
      settingsOverride?: ThumbnailLocalSettings,
      aspectOverride?: ThumbnailAspect,
    ) => {
      const seq = ++localSeqRef.current;
      setLocalBusy(true);
      try {
        const settings = settingsOverride ?? specRef.current.local;
        const aspect = aspectOverride ?? specRef.current.aspect;
        const out = await composeThumbnailLocal(projectId, source.asset, aspect, settings);
        if (seq !== localSeqRef.current) return;
        setSpec((prev) => ({ ...prev, base: { ...prev.base, asset: out.asset, url: out.url } }));
      } catch (err) {
        if (seq === localSeqRef.current) onNotify("error", errorMessage(err));
      } finally {
        if (seq === localSeqRef.current) setLocalBusy(false);
      }
    },
    [onNotify, projectId],
  );

  const applySource = useCallback(
    (asset: ThumbnailAsset) => {
      setSourceAsset(asset);
      sourceRef.current = asset;
      setSelectedId((prev) => (prev === "subject" && asset.kind !== "capture" ? prev : prev ?? "base"));
      if (specRef.current.mode === "local") {
        void runLocalCompose(asset);
      } else {
        localSeqRef.current += 1;
        setLocalBusy(false);
        setSpec((prev) => ({ ...prev, base: { ...prev.base, asset: asset.asset, url: asset.url } }));
      }
    },
    [runLocalCompose],
  );

  const scheduleLocalCompose = useCallback(
    (settings: ThumbnailLocalSettings, aspect: ThumbnailAspect, delay = 420) => {
      if (localTimerRef.current) window.clearTimeout(localTimerRef.current);
      localTimerRef.current = window.setTimeout(() => {
        localTimerRef.current = null;
        const source = sourceRef.current;
        if (!source || specRef.current.mode !== "local") return;
        void runLocalCompose(source, settings, aspect);
      }, delay);
    },
    [runLocalCompose],
  );

  useEffect(
    () => () => {
      if (localTimerRef.current) window.clearTimeout(localTimerRef.current);
    },
    [],
  );

  const loadFrames = useCallback(
    async (clipId: string, force = false) => {
      const seq = ++framesSeqRef.current;
      setFramesLoading(true);
      try {
        const data = await getThumbnailFrames(projectId, clipId, 6);
        if (seq !== framesSeqRef.current) return;
        const list = data.frames || [];
        setFrames(list);
        setFramesClipId(clipId);
        if (list.length) {
          const existing = sourceRef.current;
          const belongs = !!existing && list.some((frame) => frame.asset === existing.asset);
          const isCapture = !!existing && (existing.kind === "capture" || existing.asset.startsWith("captures/"));
          if (!existing || (!belongs && !isCapture)) {
            applySource(list[0]);
          }
        }
      } catch (err) {
        if (seq === framesSeqRef.current) {
          setFrames([]);
          setFramesClipId(clipId);
          onNotify("error", errorMessage(err));
        }
      } finally {
        if (seq === framesSeqRef.current) setFramesLoading(false);
      }
    },
    [applySource, onNotify, projectId],
  );

  useEffect(() => {
    if (!active || !clip?.id) return;
    if (framesClipId === clip.id) return;
    void loadFrames(clip.id);
  }, [active, clip?.id, framesClipId, loadFrames]);

  // Captured frame from the Preview player.
  useEffect(() => {
    if (!capturedFrame) return;
    const key = `${capturedFrame.asset}|${capturedFrame.time ?? ""}`;
    if (lastCaptureKeyRef.current === key) return;
    lastCaptureKeyRef.current = key;
    applySource({ ...capturedFrame, kind: "capture" });
    setSelectedId("base");
  }, [applySource, capturedFrame]);

  // ------------------------------------------------------------- spec editing
  const handleAspectChange = useCallback(
    (aspect: ThumbnailAspect) => {
      const current = specRef.current;
      if (current.aspect === aspect) return;
      if (localTimerRef.current) window.clearTimeout(localTimerRef.current);
      aiBaseRef.current = null;
      setSpec((prev) => ({
        ...prev,
        aspect,
        base:
          prev.mode === "ai" && sourceRef.current
            ? { ...prev.base, asset: sourceRef.current.asset, url: sourceRef.current.url }
            : prev.base,
      }));
      if (current.mode === "local" && sourceRef.current) {
        void runLocalCompose(sourceRef.current, current.local, aspect);
      }
    },
    [runLocalCompose],
  );

  const handleModeChange = useCallback(
    (mode: ThumbnailMode) => {
      const current = specRef.current;
      if (mode === current.mode) return;
      if (localTimerRef.current) window.clearTimeout(localTimerRef.current);
      localSeqRef.current += 1;
      setLocalBusy(false);
      if (mode === "ai") {
        const cached = aiBaseRef.current;
        const source = sourceRef.current;
        const useCached = !!cached && !!source && cached.source === source.asset && cached.aspect === current.aspect;
        setSpec((prev) => ({
          ...prev,
          mode,
          base: useCached && cached
            ? { ...prev.base, asset: cached.asset, url: cached.url }
            : source
              ? { ...prev.base, asset: source.asset, url: source.url }
              : prev.base,
        }));
        void refreshConfig();
      } else {
        setSpec((prev) => ({ ...prev, mode }));
        if (sourceRef.current) void runLocalCompose(sourceRef.current, current.local, current.aspect);
      }
    },
    [refreshConfig, runLocalCompose],
  );

  const handleLocalChange = useCallback(
    (patch: Partial<ThumbnailLocalSettings>) => {
      const current = specRef.current;
      const nextLocal = { ...current.local, ...patch };
      setSpec((prev) => ({ ...prev, local: { ...prev.local, ...patch } }));
      if (current.mode === "local" && sourceRef.current) {
        scheduleLocalCompose(nextLocal, current.aspect);
      }
    },
    [scheduleLocalCompose],
  );

  const updateLayer = useCallback(
    (id: string, updater: (layer: ThumbnailLayer) => ThumbnailLayer) => {
      setSpec((prev) => ({
        ...prev,
        layers: prev.layers.map((layer) => (layer.id === id ? updater(layer) : layer)),
      }));
    },
    [],
  );

  const patchTextLayer = useCallback(
    (id: string, patch: Partial<ThumbnailTextLayer>) => {
      updateLayer(id, (layer) => (layer.kind === "text" ? ({ ...layer, ...patch } as ThumbnailLayer) : layer));
    },
    [updateLayer],
  );

  const patchGraphicLayer = useCallback(
    (id: string, patch: Partial<ThumbnailGraphicLayer>) => {
      updateLayer(id, (layer) =>
        layer.kind === "graphic" ? ({ ...layer, ...patch } as ThumbnailLayer) : layer,
      );
    },
    [updateLayer],
  );

  const patchSubject = useCallback((patch: Partial<ThumbnailSpec["subject"]>) => {
    setSpec((prev) => ({ ...prev, subject: { ...prev.subject, ...patch } }));
  }, []);

  const patchBase = useCallback((patch: Partial<ThumbnailSpec["base"]>) => {
    setSpec((prev) => ({ ...prev, base: { ...prev.base, ...patch } }));
  }, []);

  const handleAddText = useCallback(
    (variant: "hook" | "subtitle") => {
      const current = specRef.current;
      const customFont = fonts?.custom_fonts?.[0]?.font_name;
      const layer =
        variant === "subtitle"
          ? createTextLayer({
              name: "Subtitle badge",
              text: "MUST WATCH",
              x: 0.5,
              y: current.aspect === "shorts" ? 0.82 : 0.82,
              fontFamily: "Arial Black",
              fontSize: 44,
              fillColor: "#111111",
              strokeColor: "#FFFFFF",
              strokeWidth: 3,
              shadowBlur: 12,
              shadowOffsetY: 6,
              highlightEnabled: true,
              highlightColor: "#FFD400",
              highlightPadding: 20,
            })
          : createTextLayer({
              name: "Text",
              text: "NEW HOOK",
              x: 0.5,
              y: 0.5,
              fontFamily: customFont || "Impact",
              fontSize: 86,
            });
      setSpec((prev) => ({ ...prev, layers: [...prev.layers, layer] }));
      setSelectedId(layer.id);
    },
    [fonts],
  );

  const handleAddGraphic = useCallback(
    (type: ThumbnailGraphicType, label?: string) => {
      let layer: ThumbnailGraphicLayer;
      if (type === "arrow") {
        layer = createGraphicLayer("arrow", { x: 0.7, y: 0.52, width: 300, height: 130 });
      } else if (type === "circle") {
        layer = createGraphicLayer("circle", {
          x: 0.52,
          y: 0.56,
          width: 340,
          height: 230,
          strokeColor: "#FACC15",
          fillColor: "#FACC15",
          strokeWidth: 10,
        });
      } else {
        const tag = label || "LIVE";
        if (tag === "🔥") {
          layer = createGraphicLayer("badge", {
            label: tag,
            name: "Sticker 🔥",
            x: 0.82,
            y: 0.78,
            width: 156,
            height: 156,
            fillColor: "#1F2937",
            strokeColor: "#F97316",
            strokeWidth: 7,
            rotation: 8,
          });
        } else if (tag === "😱") {
          layer = createGraphicLayer("badge", {
            label: tag,
            name: "Sticker 😱",
            x: 0.2,
            y: 0.78,
            width: 156,
            height: 156,
            fillColor: "#1F2937",
            strokeColor: "#8B5CF6",
            strokeWidth: 7,
            rotation: -8,
          });
        } else {
          const color =
            tag === "LIVE" ? "#EF4444" : tag === "GG" ? "#22C55E" : tag === "WTF" ? "#F97316" : "#3B82F6";
          layer = createGraphicLayer("badge", {
            label: tag,
            name: `Badge ${tag}`,
            x: tag === "LIVE" ? 0.18 : 0.82,
            y: 0.16,
            width: tag === "LIVE" ? 206 : 188,
            height: 82,
            fillColor: color,
            strokeColor: "#FFFFFF",
            strokeWidth: 5,
            rotation: tag === "LIVE" ? -4 : 4,
          });
        }
      }
      setSpec((prev) => ({ ...prev, layers: [...prev.layers, layer] }));
      setSelectedId(layer.id);
    },
    [],
  );

  const handleDeleteLayer = useCallback((id: string) => {
    setSpec((prev) => ({ ...prev, layers: prev.layers.filter((layer) => layer.id !== id) }));
    setSelectedId((prev) => (prev === id ? null : prev));
  }, []);

  // --------------------------------------------------- references / reaction
  const handleReferenceUpload = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (!list.length) return;
      setRefsUploading(true);
      try {
        let latest: ThumbnailStyleReference[] | null = null;
        for (const file of list) {
          const res = await uploadThumbnailReference(file);
          latest = res.references;
        }
        if (latest) {
          setReferenceList(latest);
          setSelectedRefs((prev) => {
            const valid = prev.filter((name) => latest!.some((item) => item.filename === name));
            if (valid.length) return valid.slice(0, 5);
            return latest!.slice(0, 2).map((item) => item.filename);
          });
        }
        onNotify("success", `Uploaded ${list.length} style reference${list.length === 1 ? "" : "s"}.`);
      } catch (err) {
        onNotify("error", errorMessage(err));
      } finally {
        setRefsUploading(false);
      }
    },
    [onNotify],
  );

  const toggleReference = useCallback(
    (filename: string) => {
      setSelectedRefs((prev) => {
        if (prev.includes(filename)) return prev.filter((name) => name !== filename);
        if (prev.length >= 5) {
          onNotify("warning", "You can select up to 5 style references.");
          return prev;
        }
        return [...prev, filename];
      });
    },
    [onNotify],
  );

  const handleDeleteReference = useCallback(
    async (filename: string) => {
      try {
        const res = await deleteThumbnailReference(filename);
        setReferenceList(res.references || []);
        setSelectedRefs((prev) => prev.filter((name) => name !== filename));
      } catch (err) {
        onNotify("error", errorMessage(err));
      }
    },
    [onNotify],
  );

  const handleReactionUpload = useCallback(
    async (file: File) => {
      setSubjectBusy("upload");
      try {
        const uploaded = await uploadThumbnailAsset(projectId, file);
        setReactionAsset(uploaded.asset);
        const result = await createThumbnailCutout(projectId, uploaded.asset.asset);
        const cutout = result.cutout;
        setSpec((prev) => ({
          ...prev,
          subject: {
            ...prev.subject,
            enabled: true,
            asset: cutout.asset,
            url: cutout.url,
            x: prev.aspect === "shorts" ? 0.5 : 0.76,
            y: prev.aspect === "shorts" ? 0.7 : 0.64,
            scale: prev.aspect === "shorts" ? 0.55 : 0.68,
          },
        }));
        setSelectedId("subject");
        onNotify(
          "success",
          `Reaction photo cutout ready (${cutout.method || "auto"}) — drag it on the canvas.`,
        );
      } catch (err) {
        onNotify("error", errorMessage(err));
      } finally {
        setSubjectBusy(null);
      }
    },
    [onNotify, projectId],
  );

  const handleAutoCutout = useCallback(async () => {
    const source = sourceRef.current;
    if (!source) {
      onNotify("warning", "Select or capture a base frame first.");
      return;
    }
    setSubjectBusy("cutout");
    try {
      const result = await createThumbnailCutout(projectId, source.asset);
      const cutout = result.cutout;
      setSpec((prev) => ({
        ...prev,
        subject: {
          ...prev.subject,
          enabled: true,
          asset: cutout.asset,
          url: cutout.url,
          x: prev.aspect === "shorts" ? 0.5 : 0.72,
          y: prev.aspect === "shorts" ? 0.68 : 0.66,
          scale: prev.aspect === "shorts" ? 0.58 : 0.7,
        },
      }));
      setSelectedId("subject");
      onNotify("success", `Subject cutout ready (${cutout.method || "auto"}).`);
    } catch (err) {
      onNotify("error", errorMessage(err));
    } finally {
      setSubjectBusy(null);
    }
  }, [onNotify, projectId]);

  const handleRemoveSubject = useCallback(() => {
    setSpec((prev) => ({
      ...prev,
      subject: {
        ...prev.subject,
        ...DEFAULT_SUBJECT_SETTINGS,
        enabled: false,
        asset: null,
        url: null,
      },
    }));
    setSelectedId((prev) => (prev === "subject" ? null : prev));
  }, []);

  // ----------------------------------------------------------------- ai clone
  const handleAiClone = useCallback(async () => {
    const source = sourceRef.current;
    const current = specRef.current;
    if (!source) {
      onNotify("warning", "Pick a keyframe or capture a frame first.");
      return;
    }
    if (selectedRefs.length < 2) {
      onNotify("warning", "Select 2–5 style references for AI Style Clone.");
      return;
    }
    if (!aiProvider) {
      onNotify(
        "error",
        "Add a Gemini API key (or OpenAI / Fal key) in System settings, or switch to Local Compositor (100% offline).",
      );
      return;
    }
    setAiBusy(true);
    try {
      const result = await cloneThumbnailStyleAI(projectId, {
        source_asset: source.asset,
        aspect: current.aspect,
        reference_filenames: selectedRefs,
        face_asset: reactionAsset?.asset ?? null,
        prompt: current.prompt,
      });
      setSpec((prev) => ({ ...prev, base: { ...prev.base, asset: result.asset, url: result.url } }));
      aiBaseRef.current = {
        asset: result.asset,
        url: result.url,
        aspect: current.aspect,
        source: source.asset,
      };
      onNotify(
        "success",
        `AI Style Clone complete (${result.provider || "cloud"} · ${result.model || ""}). Text was NOT baked in — add titles on the canvas.`,
      );
    } catch (err) {
      onNotify("error", errorMessage(err));
    } finally {
      setAiBusy(false);
    }
  }, [aiProvider, onNotify, projectId, reactionAsset, selectedRefs]);

  // ------------------------------------------------------------------ presets
  const handleSavePreset = useCallback(async () => {
    const current = specRef.current;
    const fallbackName = `${current.mode === "ai" ? "AI" : "Local"} ${THUMBNAIL_DIMENSIONS[current.aspect].shortLabel}`;
    const name = presetName.trim() || fallbackName;
    const existing = presets.find((preset) => preset.name.toLowerCase() === name.toLowerCase());
    setPresetsBusy(true);
    try {
      const res = await saveThumbnailPreset(name, createPresetSpec(current), existing?.id ?? null);
      setPresets(res.presets || []);
      setPresetName(res.preset.name);
      onNotify("success", existing ? `Updated preset "${res.preset.name}".` : `Saved preset "${res.preset.name}".`);
    } catch (err) {
      onNotify("error", errorMessage(err));
    } finally {
      setPresetsBusy(false);
    }
  }, [onNotify, presetName, presets]);

  const handleLoadPreset = useCallback(
    (preset: ThumbnailPreset) => {
      const current = specRef.current;
      const merged = mergePresetSpec(preset.spec, current);
      if (merged.mode === "ai" && sourceRef.current) {
        merged.base = { ...merged.base, asset: sourceRef.current.asset, url: sourceRef.current.url };
      }
      setSpec(merged);
      setPresetName(preset.name);
      onNotify("info", `Loaded preset "${preset.name}".`);
      if (localTimerRef.current) window.clearTimeout(localTimerRef.current);
      if (merged.mode === "local" && sourceRef.current) {
        void runLocalCompose(sourceRef.current, merged.local, merged.aspect);
      } else {
        localSeqRef.current += 1;
        setLocalBusy(false);
      }
    },
    [onNotify, runLocalCompose],
  );

  const handleDeletePreset = useCallback(
    async (preset: ThumbnailPreset) => {
      try {
        const res = await deleteThumbnailPreset(preset.id);
        setPresets(res.presets || []);
        onNotify("info", `Deleted preset "${preset.name}".`);
      } catch (err) {
        onNotify("error", errorMessage(err));
      }
    },
    [onNotify],
  );

  // ------------------------------------------------------------------- export
  const handleExport = useCallback(
    async (download?: "jpg" | "png"): Promise<ThumbnailEntry | null> => {
      const canvasApi = canvasRef.current;
      if (!canvasApi) {
        onNotify("error", "The thumbnail canvas is not ready yet.");
        return null;
      }
      setExporting(true);
      setExportError(null);
      try {
        const dataUrl = await canvasApi.exportPng();
        const current = specRef.current;
        const fallbackTitle = clip?.label ? `${clip.label} thumbnail` : "Thumbnail";
        const result = await exportThumbnail(projectId, {
          image_base64: dataUrl,
          aspect: current.aspect,
          title: exportTitle.trim() || fallbackTitle,
          clip_id: clip?.id ?? null,
          mode: current.mode,
          spec: createPresetSpec(current),
        });
        const entry = result.thumbnail;
        setLastExport(entry);
        setThumbsDir(result.output_dir || null);
        setThumbnails((prev) => [entry, ...prev.filter((item) => item.id !== entry.id)]);
        onThumbnailsChanged?.();
        if (download === "png" && entry.png_url) triggerDownload(entry.png_url, entry.png_filename);
        if (download === "jpg" && entry.jpg_url) triggerDownload(entry.jpg_url, entry.jpg_filename);
        onNotify(
          "success",
          download
            ? `Downloaded ${download.toUpperCase()} thumbnail (${entry.width}×${entry.height}).`
            : `Exported PNG + JPG (${formatBytes(entry.jpg_size || 0)} JPG, under 2 MB) to exports/${projectId}/thumbnails/.`,
        );
        return entry;
      } catch (err) {
        const message = errorMessage(err);
        setExportError(message);
        onNotify("error", message);
        return null;
      } finally {
        setExporting(false);
      }
    },
    [clip?.id, clip?.label, exportTitle, onNotify, onThumbnailsChanged, projectId],
  );

  const handleDeleteThumbnail = useCallback(async () => {
    const target = confirmThumb;
    if (!target) return;
    setDeletingThumb(true);
    try {
      const res = await deleteProjectThumbnail(projectId, target.jpg_filename || target.png_filename);
      setThumbnails(res.thumbnails || []);
      if (lastExport && lastExport.id === target.id) setLastExport(null);
      setConfirmThumb(null);
      onThumbnailsChanged?.();
      onNotify("info", "Deleted saved thumbnail.");
    } catch (err) {
      onNotify("error", errorMessage(err));
    } finally {
      setDeletingThumb(false);
    }
  }, [confirmThumb, lastExport, onNotify, onThumbnailsChanged, projectId]);

  // ------------------------------------------------------------ derived views
  const selectedLayer = useMemo(
    () => spec.layers.find((layer) => layer.id === selectedId) || null,
    [selectedId, spec.layers],
  );
  const selectedText = selectedLayer && selectedLayer.kind === "text" ? selectedLayer : null;
  const selectedGraphic = selectedLayer && selectedLayer.kind === "graphic" ? selectedLayer : null;

  const fontOptions = useMemo(() => {
    const custom = fonts?.custom_fonts ?? [];
    const system = fonts?.system_fonts ?? [];
    if (!custom.length && !system.length) {
      return FALLBACK_FONTS.map((name) => ({ font_name: name, source: "system" as const }));
    }
    return [...custom, ...system];
  }, [fonts]);

  const fontSelectOptions = useMemo(() => {
    const list = fontOptions.map((font) => ({ font_name: font.font_name, source: font.source }));
    const currentFamily = selectedText?.fontFamily;
    if (currentFamily && !list.some((font) => font.font_name === currentFamily)) {
      list.unshift({ font_name: currentFamily, source: "system" });
    }
    return list;
  }, [fontOptions, selectedText?.fontFamily]);

  const refsSelectedCount = selectedRefs.length;
  const canAiClone =
    !!sourceAsset && refsSelectedCount >= 2 && refsSelectedCount <= 5 && !!aiProvider && !aiBusy;
  const showCaptureNote =
    sourceAsset &&
    (sourceAsset.kind === "capture" || sourceAsset.asset.startsWith("captures/")) &&
    typeof sourceAsset.time === "number";

  return (
    <div className={cn("flex h-full min-h-0 flex-col", !active && "hidden")}>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {/* mode + aspect */}
        <PanelSection
          title="Base Layer Mode"
          icon={<Palette className="h-3.5 w-3.5 text-accent-soft" />}
          right={
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-medium",
                spec.mode === "local"
                  ? "bg-emerald-500/10 text-emerald-300"
                  : aiProvider
                    ? "bg-sky-500/10 text-sky-300"
                    : "bg-amber-500/10 text-amber-300",
              )}
            >
              {spec.mode === "local" ? (
                <>
                  <Cpu className="h-2.5 w-2.5" /> Offline
                </>
              ) : aiProvider ? (
                <>
                  <Cloud className="h-2.5 w-2.5" /> {aiProvider.name} key ready
                </>
              ) : (
                <>
                  <Cloud className="h-2.5 w-2.5" /> AI key missing
                </>
              )}
            </span>
          }
        >
          <SegmentedControl<ThumbnailMode>
            size="sm"
            value={spec.mode}
            onChange={handleModeChange}
            className="w-full [&>button]:flex-1"
            options={[
              {
                value: "local",
                label: (
                  <>
                    <Cpu className="h-3 w-3" /> Local Compositor (100% Offline)
                  </>
                ),
                title: "No API key. Background enhancements, vignette, blur and rembg/OpenCV cutouts run locally.",
              },
              {
                value: "ai",
                label: (
                  <>
                    <Cloud className="h-3 w-3" /> AI Style Clone (Cloud API)
                  </>
                ),
                title: "Uses your Gemini API key with 2-5 style references to clone lighting, grading and composition without text.",
              },
            ]}
          />
          <p className="text-[11px] leading-snug text-slate-500">
            {spec.mode === "local"
              ? "100% offline: brightness, contrast, saturation, vignette, blur, subject cutout, outline, shadow and rim glow are processed on this machine."
              : aiProvider
                ? `Cloud API: ${aiProvider.name} (${aiProvider.model}) clones lighting, color grading, contrast, depth and composition from your references. Text is never baked in.`
                : "No AI image key detected. Add a Gemini API key in System settings, or use Local Compositor (100% offline)."}
          </p>
          <div>
            <div className="label mb-1">Aspect ratio</div>
            <select
              className="input w-full px-2 py-1.5 text-xs"
              value={spec.aspect}
              onChange={(event) => handleAspectChange(event.target.value as ThumbnailAspect)}
              aria-label="Thumbnail aspect ratio"
            >
              {THUMBNAIL_ASPECT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value} className="bg-ink-900">
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        </PanelSection>

        {/* base keyframes */}
        <PanelSection
          title="Base Frame — 6 Keyframes"
          icon={<ImageIcon className="h-3.5 w-3.5 text-accent-soft" />}
          right={
            <button
              type="button"
              onClick={() => clip?.id && void loadFrames(clip.id, true)}
              disabled={!clip?.id || framesLoading}
              className="btn-ghost px-1.5 py-1 text-[10px]"
              title="Extract 6 sharp, high-contrast candidate keyframes from this clip"
            >
              <RefreshCw className={cn("h-3 w-3", framesLoading && "animate-spin")} />
              {framesLoading ? "Extracting…" : "Extract 6 Keyframes"}
            </button>
          }
        >
          {!clip ? (
            <div className="rounded-lg border border-dashed border-white/10 bg-black/20 px-2.5 py-4 text-center text-[11px] text-slate-500">
              Select a clip to extract 6 candidate keyframes.
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500">
                <span className="truncate font-medium text-slate-300">
                  {clip.label} · {formatClock(clip.start, true)} → {formatClock(clip.end, true)}
                </span>
                {framesLoading && <Spinner className="h-3 w-3 shrink-0" />}
              </div>
              {showCaptureNote && (
                <div className="flex items-center gap-1.5 rounded-lg border border-accent/25 bg-accent/10 px-2 py-1 text-[10px] text-accent-soft">
                  <Camera className="h-3 w-3 shrink-0" />
                  Captured current frame at {formatClock(sourceAsset?.time ?? currentTime, true)}
                </div>
              )}
              {frames.length > 0 ? (
                <div className="grid grid-cols-3 gap-1.5">
                  {frames.map((frame, index) => {
                    const activeFrame = sourceAsset?.asset === frame.asset;
                    return (
                      <button
                        key={frame.asset}
                        type="button"
                        onClick={() => applySource(frame)}
                        className={cn(
                          "group relative overflow-hidden rounded-lg border bg-black text-left transition",
                          activeFrame
                            ? "border-accent ring-2 ring-accent/50"
                            : "border-white/10 hover:border-white/30",
                        )}
                        title={`Keyframe ${index + 1} · ${formatClock(frame.time ?? 0, true)} · score ${(frame.score ?? 0).toFixed(2)}`}
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={frame.url}
                          alt={`Keyframe ${index + 1}`}
                          className="aspect-video w-full object-cover"
                        />
                        <span className="absolute left-1 top-1 rounded bg-black/70 px-1 py-0.5 font-mono text-[9px] text-white">
                          {formatClock(frame.time ?? 0, true)}
                        </span>
                        {frame.best_rank === 1 && (
                          <span className="absolute right-1 top-1 rounded bg-accent px-1 py-0.5 text-[8px] font-bold text-white">
                            BEST
                          </span>
                        )}
                        {activeFrame && (
                          <span className="absolute bottom-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-white">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : !framesLoading ? (
                <div className="rounded-lg border border-dashed border-white/10 bg-black/20 px-2.5 py-3 text-center text-[11px] text-slate-500">
                  No keyframes yet. Click “Extract 6 Keyframes” or use Capture Current Frame in the player.
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 rounded-lg border border-white/10 bg-black/20 px-2.5 py-4 text-[11px] text-slate-400">
                  <Spinner className="h-3.5 w-3.5" /> Analyzing sharpness, contrast and brightness…
                </div>
              )}
              {sourceAsset && !frames.some((frame) => frame.asset === sourceAsset.asset) && (
                <div className="rounded-lg border border-white/10 bg-black/20 p-1.5">
                  <div className="mb-1 text-[10px] text-slate-400">Current base source</div>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={sourceAsset.url}
                    alt="Current base source"
                    className="max-h-28 w-full rounded object-contain"
                  />
                </div>
              )}
            </>
          )}
        </PanelSection>

        {/* style references */}
        <PanelSection
          title="My Thumbnail Style References"
          icon={<Sparkles className="h-3.5 w-3.5 text-accent-soft" />}
          right={
            <button
              type="button"
              onClick={() => refsInputRef.current?.click()}
              disabled={refsUploading}
              className="btn-ghost px-1.5 py-1 text-[10px]"
              title="Upload style reference thumbnails (JPG/PNG/WEBP)"
            >
              {refsUploading ? <Spinner className="h-3 w-3" /> : <Upload className="h-3 w-3" />}
              Upload
            </button>
          }
        >
          <input
            ref={refsInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            className="hidden"
            onChange={(event) => {
              const files = event.target.files;
              if (files && files.length) void handleReferenceUpload(files);
              event.target.value = "";
            }}
          />
          <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500">
            <span>
              Select 2–5 references to clone ({refsSelectedCount}/5 selected)
            </span>
            <button
              type="button"
              onClick={() => void refreshReferences()}
              disabled={refsLoading}
              className="text-slate-400 hover:text-white"
              title="Refresh style references"
            >
              <RefreshCw className={cn("h-3 w-3", refsLoading && "animate-spin")} />
            </button>
          </div>
          {referenceList.length > 0 ? (
            <div className="grid grid-cols-4 gap-1.5">
              {referenceList.map((ref) => {
                const selected = selectedRefs.includes(ref.filename);
                return (
                  <div key={ref.filename} className="group relative">
                    <button
                      type="button"
                      onClick={() => toggleReference(ref.filename)}
                      className={cn(
                        "relative block w-full overflow-hidden rounded-lg border bg-black transition",
                        selected
                          ? "border-accent ring-2 ring-accent/50"
                          : "border-white/10 opacity-80 hover:opacity-100",
                      )}
                      title={`${ref.filename} · ${ref.width || "?"}×${ref.height || "?"} · click to ${selected ? "deselect" : "select"} for AI style cloning`}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={ref.url} alt={ref.filename} className="aspect-video w-full object-cover" />
                      {selected && (
                        <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-white">
                          <Check className="h-2.5 w-2.5" />
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteReference(ref.filename)}
                      className="absolute -right-1 -top-1 hidden h-4 w-4 items-center justify-center rounded-full bg-rose-600 text-white shadow group-hover:flex"
                      title={`Delete ${ref.filename}`}
                      aria-label={`Delete reference ${ref.filename}`}
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-white/10 bg-black/20 px-2.5 py-3 text-center text-[11px] leading-snug text-slate-500">
              Upload 2–5 thumbnails whose lighting, colors and layout you love. They are stored locally in
              backend/thumbnail_styles/ (git-ignored).
            </div>
          )}
        </PanelSection>

        {/* mode-specific generation */}
        {spec.mode === "ai" ? (
          <PanelSection
            title="AI Style Clone"
            icon={<Wand2 className="h-3.5 w-3.5 text-accent-soft" />}
          >
            <div>
              <div className="label mb-1">Optional prompt</div>
              <textarea
                value={spec.prompt}
                onChange={(event) =>
                  setSpec((prev) => ({ ...prev, prompt: event.target.value.slice(0, 600) }))
                }
                rows={2}
                placeholder="e.g. make background darker, add red glow behind character"
                className="input w-full resize-none px-2 py-1.5 text-xs leading-snug"
              />
              <p className="mt-1 text-[10px] leading-snug text-slate-500">
                Sends the base frame, optional reaction photo, {refsSelectedCount || 0} selected style
                reference{refsSelectedCount === 1 ? "" : "s"} and this prompt to {aiProvider ? `${aiProvider.name}` : "your cloud image API"}. Prompts forbid baked-in text.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleAiClone()}
              disabled={!canAiClone}
              className="btn-primary w-full px-3 py-2 text-xs"
              title={
                !aiProvider
                  ? "Add a Gemini API key in System settings"
                  : selectedRefs.length < 2
                    ? "Select 2–5 style references"
                    : "Generate AI-styled base visual"
              }
            >
              {aiBusy ? <Spinner className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
              {aiBusy ? "Cloning style…" : "Generate AI Style Clone"}
            </button>
            {!aiProvider && (
              <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.07] px-2 py-1.5 text-[10px] leading-snug text-amber-200">
                No cloud image key found. Add a Gemini API key in System settings, or switch to Local
                Compositor for a 100% offline result.
              </p>
            )}
          </PanelSection>
        ) : (
          <PanelSection
            title="Local Compositor (Offline)"
            icon={<Cpu className="h-3.5 w-3.5 text-accent-soft" />}
            right={localBusy ? <Spinner className="h-3 w-3" /> : null}
          >
            <Slider
              label="Brightness"
              min={0.5}
              max={2}
              step={0.02}
              value={spec.local.brightness}
              display={`${Math.round(spec.local.brightness * 100)}%`}
              onChange={(value) => handleLocalChange({ brightness: value })}
            />
            <Slider
              label="Contrast"
              min={0.5}
              max={2}
              step={0.02}
              value={spec.local.contrast}
              display={`${Math.round(spec.local.contrast * 100)}%`}
              onChange={(value) => handleLocalChange({ contrast: value })}
            />
            <Slider
              label="Saturation"
              min={0}
              max={2}
              step={0.02}
              value={spec.local.saturation}
              display={`${Math.round(spec.local.saturation * 100)}%`}
              onChange={(value) => handleLocalChange({ saturation: value })}
            />
            <Slider
              label="Vignette"
              min={0}
              max={100}
              step={1}
              value={spec.local.vignette}
              display={`${Math.round(spec.local.vignette)}`}
              onChange={(value) => handleLocalChange({ vignette: value })}
            />
            <Slider
              label="Background blur"
              min={0}
              max={20}
              step={0.5}
              value={spec.local.blur}
              display={`${spec.local.blur.toFixed(1)}px`}
              onChange={(value) => handleLocalChange({ blur: value })}
            />
            <p className="text-[10px] leading-snug text-slate-500">
              Uses Pillow/OpenCV + FFmpeg locally — no API key. Changes apply automatically to the base
              frame.
            </p>
          </PanelSection>
        )}

        {/* subject cutout */}
        <PanelSection
          title="Subject / Reaction Cutout"
          icon={<ImagePlus className="h-3.5 w-3.5 text-accent-soft" />}
          right={
            spec.subject.asset ? (
              <button
                type="button"
                onClick={handleRemoveSubject}
                className="btn-ghost px-1.5 py-1 text-[10px] text-rose-300"
                title="Remove subject cutout layer"
              >
                <Trash2 className="h-3 w-3" /> Remove
              </button>
            ) : null
          }
        >
          <input
            ref={reactionInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/bmp"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void handleReactionUpload(file);
            }}
          />
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => reactionInputRef.current?.click()}
              disabled={subjectBusy !== null}
              className="btn-secondary flex-1 px-2 py-1.5 text-[11px]"
              title="Upload a separate reaction/face photo, auto-cutout the subject and composite it over the frame"
            >
              {subjectBusy === "upload" ? <Spinner className="h-3 w-3" /> : <Upload className="h-3 w-3" />}
              Upload Reaction Photo
            </button>
            <button
              type="button"
              onClick={() => void handleAutoCutout()}
              disabled={subjectBusy !== null || !sourceAsset}
              className="btn-secondary flex-1 px-2 py-1.5 text-[11px]"
              title="Auto-detect and cut out the subject from the current base frame (rembg, OpenCV fallback)"
            >
              {subjectBusy === "cutout" ? <Spinner className="h-3 w-3" /> : <ImagePlus className="h-3 w-3" />}
              Auto Cutout Subject
            </button>
          </div>
          {spec.subject.asset && spec.subject.url ? (
            <>
              <Toggle
                checked={spec.subject.enabled}
                onChange={(value) => patchSubject({ enabled: value })}
                label="Show cutout subject layer"
                hint="Drag on the canvas to move · drag the purple corner handle to resize."
              />
              <Slider
                label="Subject scale"
                min={0.15}
                max={2.2}
                step={0.01}
                value={spec.subject.scale}
                display={`${Math.round(spec.subject.scale * 100)}%`}
                onChange={(value) => patchSubject({ scale: value })}
              />
              <Slider
                label="Rotation"
                min={-45}
                max={45}
                step={1}
                value={spec.subject.rotation}
                display={`${spec.subject.rotation}°`}
                onChange={(value) => patchSubject({ rotation: value })}
              />
              <div className="flex items-end gap-2">
                <button
                  type="button"
                  onClick={() => patchSubject({ flipX: !spec.subject.flipX })}
                  className={cn(
                    "btn-secondary px-2 py-1.5 text-[11px]",
                    spec.subject.flipX && "border-accent/50 text-accent-soft",
                  )}
                  title="Mirror the cutout horizontally"
                >
                  <FlipHorizontal2 className="h-3.5 w-3.5" /> Flip X
                </button>
                <div className="min-w-0 flex-1">
                  <ColorField
                    label="Outline color"
                    value={spec.subject.outlineColor}
                    onChange={(value) => patchSubject({ outlineColor: value })}
                  />
                </div>
              </div>
              <Slider
                label="Outer stroke / white outline"
                min={0}
                max={30}
                step={0.5}
                value={spec.subject.outlineWidth}
                display={`${spec.subject.outlineWidth.toFixed(1)}px`}
                onChange={(value) => patchSubject({ outlineWidth: value })}
              />
              <ColorField
                label="Rim glow color"
                value={spec.subject.glowColor}
                onChange={(value) => patchSubject({ glowColor: value })}
              />
              <Slider
                label="Rim glow size"
                min={0}
                max={60}
                step={1}
                value={spec.subject.glowSize}
                display={`${Math.round(spec.subject.glowSize)}px`}
                onChange={(value) => patchSubject({ glowSize: value })}
              />
              <Slider
                label="Drop shadow blur"
                min={0}
                max={60}
                step={1}
                value={spec.subject.shadowBlur}
                display={`${Math.round(spec.subject.shadowBlur)}px`}
                onChange={(value) => patchSubject({ shadowBlur: value })}
              />
              <div className="grid grid-cols-2 gap-2">
                <Slider
                  label="Shadow X"
                  min={-40}
                  max={40}
                  step={1}
                  value={spec.subject.shadowOffsetX}
                  display={`${Math.round(spec.subject.shadowOffsetX)}`}
                  onChange={(value) => patchSubject({ shadowOffsetX: value })}
                />
                <Slider
                  label="Shadow Y"
                  min={-40}
                  max={40}
                  step={1}
                  value={spec.subject.shadowOffsetY}
                  display={`${Math.round(spec.subject.shadowOffsetY)}`}
                  onChange={(value) => patchSubject({ shadowOffsetY: value })}
                />
              </div>
            </>
          ) : (
            <p className="text-[10px] leading-snug text-slate-500">
              Upload a reaction photo to composite over the frame, or click “Auto Cutout Subject” to
              isolate the subject from the current base frame. Cutouts use rembg when available with an
              OpenCV fallback.
            </p>
          )}
        </PanelSection>

        {/* interactive canvas */}
        <PanelSection
          title="Canvas Editor"
          icon={<ImageIcon className="h-3.5 w-3.5 text-accent-soft" />}
          right={
            <span className="font-mono text-[10px] text-slate-500">
              {dims.width}×{dims.height}
            </span>
          }
        >
          <ThumbnailCanvas
            ref={canvasRef}
            spec={spec}
            setSpec={setSpec}
            selectedId={selectedId}
            onSelect={setSelectedId}
            fonts={fonts}
          />
          <p className="text-[10px] leading-snug text-slate-500">
            Drag text, graphics or the subject to move · drag the purple corner handle to resize · drag
            empty space to pan the base frame.
          </p>

          {/* base transform */}
          <div className="rounded-lg border border-white/[0.06] bg-black/20 p-2">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                Base visual framing
              </span>
              <button
                type="button"
                onClick={() => patchBase({ zoom: 1, offsetX: 0, offsetY: 0 })}
                className="btn-ghost px-1.5 py-0.5 text-[10px]"
                title="Reset base zoom and pan"
              >
                Reset framing
              </button>
            </div>
            <div className="space-y-2">
              <Slider
                label="Base zoom"
                min={1}
                max={2.6}
                step={0.01}
                value={spec.base.zoom}
                display={`${spec.base.zoom.toFixed(2)}×`}
                onChange={(value) => patchBase({ zoom: value })}
              />
              <div className="grid grid-cols-2 gap-2">
                <Slider
                  label="Pan X"
                  min={-0.6}
                  max={0.6}
                  step={0.01}
                  value={spec.base.offsetX}
                  display={`${Math.round(spec.base.offsetX * 100)}%`}
                  onChange={(value) => patchBase({ offsetX: value })}
                />
                <Slider
                  label="Pan Y"
                  min={-0.6}
                  max={0.6}
                  step={0.01}
                  value={spec.base.offsetY}
                  display={`${Math.round(spec.base.offsetY * 100)}%`}
                  onChange={(value) => patchBase({ offsetY: value })}
                />
              </div>
            </div>
          </div>

          {/* quick add toolbar */}
          <div>
            <div className="label mb-1">Add layers & quick graphics</div>
            <div className="flex flex-wrap gap-1">
              <button
                type="button"
                onClick={() => handleAddText("hook")}
                className="btn-secondary px-2 py-1 text-[10px]"
                title="Add a big hook title text layer"
              >
                <Type className="h-3 w-3" /> Add Text
              </button>
              <button
                type="button"
                onClick={() => handleAddText("subtitle")}
                className="btn-secondary px-2 py-1 text-[10px]"
                title="Add a subtitle badge text layer with highlight box"
              >
                <Badge className="h-3 w-3" /> Subtitle Badge
              </button>
              <button
                type="button"
                onClick={() => handleAddGraphic("arrow")}
                className="btn-secondary px-2 py-1 text-[10px]"
                title="Add an arrow graphic"
              >
                <ArrowRight className="h-3 w-3" /> Arrow
              </button>
              <button
                type="button"
                onClick={() => handleAddGraphic("circle")}
                className="btn-secondary px-2 py-1 text-[10px]"
                title="Add a circle highlight"
              >
                <Circle className="h-3 w-3" /> Circle
              </button>
              {["LIVE", "GG", "WTF", "PRO"].map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => handleAddGraphic("badge", tag)}
                  className="btn-secondary px-2 py-1 text-[10px]"
                  title={`Add ${tag} badge sticker`}
                >
                  <Badge className="h-3 w-3" /> {tag}
                </button>
              ))}
              {["🔥", "😱"].map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => handleAddGraphic("badge", emoji)}
                  className="btn-secondary px-2 py-1 text-[10px]"
                  title={`Add ${emoji} sticker`}
                >
                  <Smile className="h-3 w-3" /> {emoji}
                </button>
              ))}
            </div>
          </div>

          {/* layers list */}
          <div>
            <div className="label mb-1">Layers</div>
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setSelectedId("base")}
                className={cn(
                  "flex w-full items-center gap-1.5 rounded-lg border px-2 py-1.5 text-left text-[11px] transition",
                  selectedId === "base"
                    ? "border-accent/50 bg-accent/10 text-white"
                    : "border-white/[0.06] bg-white/[0.02] text-slate-300 hover:bg-white/[0.05]",
                )}
              >
                <ImageIcon className="h-3 w-3 shrink-0" />
                <span className="min-w-0 flex-1 truncate">Base visual / background</span>
              </button>
              {spec.subject.asset && (
                <button
                  type="button"
                  onClick={() => setSelectedId("subject")}
                  className={cn(
                    "flex w-full items-center gap-1.5 rounded-lg border px-2 py-1.5 text-left text-[11px] transition",
                    selectedId === "subject"
                      ? "border-accent/50 bg-accent/10 text-white"
                      : "border-white/[0.06] bg-white/[0.02] text-slate-300 hover:bg-white/[0.05]",
                  )}
                >
                  <ImagePlus className="h-3 w-3 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">
                    Subject cutout {spec.subject.enabled ? "" : "(hidden)"}
                  </span>
                </button>
              )}
              {[...spec.layers].reverse().map((layer) => {
                const activeLayer = selectedId === layer.id;
                const labelText =
                  layer.kind === "text"
                    ? layer.text || layer.name || "Text"
                    : layer.name || (layer.type === "badge" ? `Badge ${layer.label}` : layer.type);
                return (
                  <div
                    key={layer.id}
                    className={cn(
                      "flex items-center gap-1 rounded-lg border transition",
                      activeLayer
                        ? "border-accent/50 bg-accent/10 text-white"
                        : "border-white/[0.06] bg-white/[0.02] text-slate-300 hover:bg-white/[0.05]",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedId(layer.id)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left text-[11px]"
                    >
                      {layer.kind === "text" ? (
                        <Type className="h-3 w-3 shrink-0" />
                      ) : (
                        <Palette className="h-3 w-3 shrink-0" />
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {layer.kind === "text"
                          ? `Text: ${labelText}`
                          : `${layer.type === "badge" ? `Badge ${layer.label}` : layer.type === "arrow" ? "Arrow" : "Circle"}`}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteLayer(layer.id)}
                      className="mr-1 rounded p-1 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                      title="Delete layer"
                      aria-label={`Delete layer ${labelText}`}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* selected layer properties */}
          {selectedText && (
            <div className="space-y-2 rounded-lg border border-white/[0.06] bg-black/20 p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                  Text layer{selectedText.name ? ` · ${selectedText.name}` : ""}
                </span>
                <button
                  type="button"
                  onClick={() => handleDeleteLayer(selectedText.id)}
                  className="rounded p-1 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                  title="Delete text layer"
                  aria-label="Delete selected text layer"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
              <div>
                <div className="label mb-1">Text content</div>
                <textarea
                  value={selectedText.text}
                  onChange={(event) =>
                    patchTextLayer(selectedText.id, { text: event.target.value.slice(0, 160) })
                  }
                  rows={2}
                  placeholder="Type your hook title…"
                  className="input w-full resize-none px-2 py-1.5 text-xs leading-snug"
                  aria-label="Selected text layer content"
                />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-300">Font family</span>
                  <button
                    type="button"
                    onClick={onRefreshFonts}
                    disabled={fontsLoading}
                    className="text-[10px] text-accent-soft hover:underline disabled:opacity-50"
                    title="Rescan backend/fonts/ for custom TTF/OTF fonts"
                  >
                    {fontsLoading ? "Refreshing…" : "Refresh fonts"}
                  </button>
                </div>
                <select
                  value={selectedText.fontFamily}
                  onChange={(event) =>
                    patchTextLayer(selectedText.id, { fontFamily: event.target.value })
                  }
                  className="input w-full px-2 py-1.5 text-xs"
                  aria-label="Text layer font family"
                >
                  {fontSelectOptions.map((font) => (
                    <option
                      key={`${font.source}:${font.font_name}`}
                      value={font.font_name}
                      className="bg-ink-900"
                    >
                      {font.font_name}
                      {font.source === "custom" ? " (custom)" : ""}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[10px] leading-snug text-slate-500">
                  Custom fonts: add .ttf / .otf files to backend/fonts/ then click Refresh fonts
                  {` (${fonts?.custom_fonts?.length ?? 0} custom loaded).`}
                </p>
              </div>
              <Slider
                label="Font size"
                min={16}
                max={260}
                step={1}
                value={selectedText.fontSize}
                display={`${Math.round(selectedText.fontSize)}px`}
                onChange={(value) => patchTextLayer(selectedText.id, { fontSize: value })}
              />
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  onClick={() => patchTextLayer(selectedText.id, { bold: !selectedText.bold })}
                  className={cn(
                    "btn-secondary px-2 py-1 text-[10px] font-bold",
                    selectedText.bold && "border-accent/60 bg-accent/15 text-accent-soft",
                  )}
                  title="Toggle bold"
                >
                  B Bold
                </button>
                <button
                  type="button"
                  onClick={() => patchTextLayer(selectedText.id, { italic: !selectedText.italic })}
                  className={cn(
                    "btn-secondary px-2 py-1 text-[10px] italic",
                    selectedText.italic && "border-accent/60 bg-accent/15 text-accent-soft",
                  )}
                  title="Toggle italic"
                >
                  I Italic
                </button>
                <button
                  type="button"
                  onClick={() =>
                    patchTextLayer(selectedText.id, { uppercase: !selectedText.uppercase })
                  }
                  className={cn(
                    "btn-secondary px-2 py-1 text-[10px] uppercase",
                    selectedText.uppercase && "border-accent/60 bg-accent/15 text-accent-soft",
                  )}
                  title="Toggle uppercase"
                >
                  AA Uppercase
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Slider
                  label="Rotation"
                  min={-45}
                  max={45}
                  step={1}
                  value={selectedText.rotation}
                  display={`${Math.round(selectedText.rotation)}°`}
                  onChange={(value) => patchTextLayer(selectedText.id, { rotation: value })}
                />
                <Slider
                  label="Opacity"
                  min={0.1}
                  max={1}
                  step={0.05}
                  value={selectedText.opacity}
                  display={`${Math.round(selectedText.opacity * 100)}%`}
                  onChange={(value) => patchTextLayer(selectedText.id, { opacity: value })}
                />
              </div>
              <div>
                <div className="label mb-1">Fill</div>
                <SegmentedControl<"solid" | "gradient">
                  size="sm"
                  value={selectedText.fillType}
                  onChange={(value) => patchTextLayer(selectedText.id, { fillType: value })}
                  className="w-full [&>button]:flex-1"
                  options={[
                    { value: "solid", label: "Solid" },
                    { value: "gradient", label: "Gradient" },
                  ]}
                />
              </div>
              {selectedText.fillType === "gradient" ? (
                <div className="grid grid-cols-2 gap-2">
                  <ColorField
                    label="Gradient top"
                    value={selectedText.gradientFrom}
                    onChange={(value) => patchTextLayer(selectedText.id, { gradientFrom: value })}
                  />
                  <ColorField
                    label="Gradient bottom"
                    value={selectedText.gradientTo}
                    onChange={(value) => patchTextLayer(selectedText.id, { gradientTo: value })}
                  />
                </div>
              ) : (
                <ColorField
                  label="Fill color"
                  value={selectedText.fillColor}
                  onChange={(value) => patchTextLayer(selectedText.id, { fillColor: value })}
                />
              )}
              <div className="grid grid-cols-2 gap-2">
                <ColorField
                  label="Outline color"
                  value={selectedText.strokeColor}
                  onChange={(value) => patchTextLayer(selectedText.id, { strokeColor: value })}
                />
                <ColorField
                  label="Shadow color"
                  value={selectedText.shadowColor}
                  onChange={(value) => patchTextLayer(selectedText.id, { shadowColor: value })}
                />
              </div>
              <Slider
                label="Outline thickness"
                min={0}
                max={24}
                step={0.5}
                value={selectedText.strokeWidth}
                display={`${selectedText.strokeWidth.toFixed(1)}px`}
                onChange={(value) => patchTextLayer(selectedText.id, { strokeWidth: value })}
              />
              <div className="grid grid-cols-2 gap-2">
                <Slider
                  label="Shadow blur"
                  min={0}
                  max={50}
                  step={1}
                  value={selectedText.shadowBlur}
                  display={`${Math.round(selectedText.shadowBlur)}px`}
                  onChange={(value) => patchTextLayer(selectedText.id, { shadowBlur: value })}
                />
                <Slider
                  label="Shadow Y"
                  min={-30}
                  max={30}
                  step={1}
                  value={selectedText.shadowOffsetY}
                  display={`${Math.round(selectedText.shadowOffsetY)}px`}
                  onChange={(value) => patchTextLayer(selectedText.id, { shadowOffsetY: value })}
                />
              </div>
              <Toggle
                checked={selectedText.highlightEnabled}
                onChange={(value) => patchTextLayer(selectedText.id, { highlightEnabled: value })}
                label="Highlight background box"
                hint="Rounded solid box behind the text — great for subtitle badges and labels."
              />
              {selectedText.highlightEnabled && (
                <div className="grid grid-cols-2 gap-2">
                  <ColorField
                    label="Highlight color"
                    value={selectedText.highlightColor}
                    onChange={(value) => patchTextLayer(selectedText.id, { highlightColor: value })}
                  />
                  <Slider
                    label="Highlight padding"
                    min={0}
                    max={48}
                    step={1}
                    value={selectedText.highlightPadding}
                    display={`${Math.round(selectedText.highlightPadding)}px`}
                    onChange={(value) => patchTextLayer(selectedText.id, { highlightPadding: value })}
                  />
                </div>
              )}
            </div>
          )}

          {selectedGraphic && (
            <div className="space-y-2 rounded-lg border border-white/[0.06] bg-black/20 p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                  {selectedGraphic.type === "badge"
                    ? `Badge · ${selectedGraphic.label || "LIVE"}`
                    : selectedGraphic.type === "arrow"
                      ? "Arrow graphic"
                      : "Circle highlight"}
                </span>
                <button
                  type="button"
                  onClick={() => handleDeleteLayer(selectedGraphic.id)}
                  className="rounded p-1 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                  title="Delete graphic layer"
                  aria-label="Delete selected graphic layer"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
              {selectedGraphic.type === "badge" && (
                <div>
                  <div className="label mb-1">Badge label / emoji</div>
                  <input
                    value={selectedGraphic.label}
                    onChange={(event) =>
                      patchGraphicLayer(selectedGraphic.id, {
                        label: event.target.value.slice(0, 12),
                      })
                    }
                    maxLength={12}
                    className="input w-full px-2 py-1.5 text-xs"
                    aria-label="Badge label"
                  />
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <ColorField
                  label={selectedGraphic.type === "circle" ? "Highlight color" : "Fill color"}
                  value={selectedGraphic.fillColor}
                  onChange={(value) => patchGraphicLayer(selectedGraphic.id, { fillColor: value })}
                />
                <ColorField
                  label={selectedGraphic.type === "circle" ? "Ring color" : "Stroke color"}
                  value={selectedGraphic.strokeColor}
                  onChange={(value) => patchGraphicLayer(selectedGraphic.id, { strokeColor: value })}
                />
              </div>
              <Slider
                label={selectedGraphic.type === "circle" ? "Ring width" : "Stroke width"}
                min={0}
                max={30}
                step={0.5}
                value={selectedGraphic.strokeWidth}
                display={`${selectedGraphic.strokeWidth.toFixed(1)}px`}
                onChange={(value) => patchGraphicLayer(selectedGraphic.id, { strokeWidth: value })}
              />
              <div className="grid grid-cols-2 gap-2">
                <Slider
                  label="Width"
                  min={40}
                  max={1000}
                  step={2}
                  value={selectedGraphic.width}
                  display={`${Math.round(selectedGraphic.width)}px`}
                  onChange={(value) => patchGraphicLayer(selectedGraphic.id, { width: value })}
                />
                <Slider
                  label="Height"
                  min={40}
                  max={800}
                  step={2}
                  value={selectedGraphic.height}
                  display={`${Math.round(selectedGraphic.height)}px`}
                  onChange={(value) => patchGraphicLayer(selectedGraphic.id, { height: value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Slider
                  label="Rotation"
                  min={-180}
                  max={180}
                  step={1}
                  value={selectedGraphic.rotation}
                  display={`${Math.round(selectedGraphic.rotation)}°`}
                  onChange={(value) =>
                    patchGraphicLayer(selectedGraphic.id, { rotation: value })
                  }
                />
                <Slider
                  label="Opacity"
                  min={0.1}
                  max={1}
                  step={0.05}
                  value={selectedGraphic.opacity}
                  display={`${Math.round(selectedGraphic.opacity * 100)}%`}
                  onChange={(value) =>
                    patchGraphicLayer(selectedGraphic.id, { opacity: value })
                  }
                />
              </div>
            </div>
          )}
        </PanelSection>

        {/* style presets */}
        <PanelSection
          title="My Style Presets"
          icon={<Save className="h-3.5 w-3.5 text-accent-soft" />}
          right={
            <button
              type="button"
              onClick={() => void refreshPresets()}
              className="text-slate-400 hover:text-white"
              title="Refresh presets"
              aria-label="Refresh style presets"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          }
        >
          <div className="flex gap-1.5">
            <input
              value={presetName}
              onChange={(event) => setPresetName(event.target.value.slice(0, 80))}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void handleSavePreset();
                }
              }}
              placeholder="Preset name…"
              className="input min-w-0 flex-1 px-2 py-1.5 text-[11px]"
              aria-label="Style preset name"
            />
            <button
              type="button"
              onClick={() => void handleSavePreset()}
              disabled={presetsBusy}
              className="btn-primary shrink-0 px-2.5 py-1.5 text-[11px]"
              title="Save current font, colors, stroke, shadow and layout positions as a reusable preset"
            >
              {presetsBusy ? <Spinner className="h-3 w-3" /> : <Save className="h-3 w-3" />}
              Save Preset
            </button>
          </div>
          <p className="text-[10px] leading-snug text-slate-500">
            Saves font, colors, stroke, shadow and layout positions to backend/thumbnail_presets.json
            (git-ignored). Using the same name updates the existing preset.
          </p>
          {presets.length === 0 ? (
            <div className="rounded-lg border border-dashed border-white/10 bg-black/20 px-2.5 py-2.5 text-center text-[11px] text-slate-500">
              No saved presets yet. Style your canvas and click “Save Preset”.
            </div>
          ) : (
            <div className="space-y-1">
              {presets.map((preset) => (
                <div
                  key={preset.id}
                  className="flex items-center gap-1 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11px] font-medium text-slate-200">
                      {preset.name}
                    </div>
                    <div className="mt-0.5 flex flex-wrap gap-x-1.5 text-[9px] text-slate-500">
                      <span>{preset.spec?.aspect === "shorts" ? "9:16" : "16:9"}</span>
                      <span>{preset.spec?.mode === "ai" ? "AI" : "Local"}</span>
                      <span>{(preset.spec?.layers || []).length} layers</span>
                      {preset.updated_at && <span>{shortTime(preset.updated_at)}</span>}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleLoadPreset(preset)}
                    className="btn-secondary px-2 py-1 text-[10px]"
                    title={`Load preset ${preset.name}`}
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeletePreset(preset)}
                    className="rounded p-1 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                    title={`Delete preset ${preset.name}`}
                    aria-label={`Delete preset ${preset.name}`}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </PanelSection>

        {/* saved thumbnails */}
        <PanelSection
          title="Saved Thumbnails"
          icon={<ImageIcon className="h-3.5 w-3.5 text-accent-soft" />}
          right={
            <button
              type="button"
              onClick={() => void refreshThumbnails()}
              disabled={thumbsLoading}
              className="text-slate-400 hover:text-white disabled:opacity-50"
              title="Refresh saved thumbnails"
              aria-label="Refresh saved thumbnails"
            >
              <RefreshCw className={cn("h-3 w-3", thumbsLoading && "animate-spin")} />
            </button>
          }
        >
          {thumbsDir && (
            <div className="truncate font-mono text-[10px] text-slate-600" title={thumbsDir}>
              {thumbsDir}
            </div>
          )}
          {thumbnails.length === 0 ? (
            <div className="rounded-lg border border-dashed border-white/10 bg-black/20 px-2.5 py-3 text-center text-[11px] leading-snug text-slate-500">
              Exported thumbnails (PNG + JPG under 2 MB) appear here and alongside exported clips in
              Export.
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5">
              {thumbnails.map((entry) => {
                const previewUrl = entry.jpg_url || entry.png_url;
                return (
                  <div
                    key={entry.id || entry.jpg_filename}
                    className="overflow-hidden rounded-lg border border-white/10 bg-black/30"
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
                          className="aspect-video w-full object-cover"
                        />
                      </a>
                    ) : (
                      <div className="flex aspect-video items-center justify-center text-[10px] text-slate-500">
                        No preview
                      </div>
                    )}
                    <div className="space-y-1 p-1.5">
                      <div
                        className="truncate text-[10px] font-medium text-slate-200"
                        title={entry.title || entry.jpg_filename}
                      >
                        {entry.title || entry.jpg_filename}
                      </div>
                      <div className="flex flex-wrap gap-x-1.5 text-[9px] text-slate-500">
                        <span>
                          {entry.width}×{entry.height}
                        </span>
                        <span>{entry.aspect === "shorts" ? "9:16" : "16:9"}</span>
                        {entry.mode && <span>{entry.mode === "ai" ? "AI" : "Local"}</span>}
                      </div>
                      <div className="flex items-center gap-1">
                        {entry.jpg_url && (
                          <a
                            href={entry.jpg_url}
                            download={entry.jpg_filename}
                            className="btn-secondary flex-1 justify-center px-1.5 py-0.5 text-[9px]"
                            title={`Download JPG (${formatBytes(entry.jpg_size || 0)})`}
                          >
                            JPG
                          </a>
                        )}
                        {entry.png_url && (
                          <a
                            href={entry.png_url}
                            download={entry.png_filename}
                            className="btn-secondary flex-1 justify-center px-1.5 py-0.5 text-[9px]"
                            title={`Download PNG (${formatBytes(entry.png_size || 0)})`}
                          >
                            PNG
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => setConfirmThumb(entry)}
                          className="rounded p-1 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300"
                          title="Delete saved thumbnail"
                          aria-label={`Delete thumbnail ${entry.jpg_filename}`}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </PanelSection>
      </div>

      {/* sticky footer with export actions */}
      <div className="shrink-0 space-y-1.5 border-t border-white/5 bg-ink-900/60 px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <input
            value={exportTitle}
            onChange={(event) => setExportTitle(event.target.value)}
            placeholder="Thumbnail title (optional)"
            className="input min-w-0 flex-1 px-2 py-1 text-[11px]"
            aria-label="Thumbnail export title"
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => void handleExport()}
            disabled={exporting}
            className="btn-primary flex-1 px-2.5 py-1.5 text-[11px]"
            title="Export the final canvas as PNG + JPG (under 2MB) into exports/<project>/thumbnails/"
          >
            {exporting ? <Spinner className="h-3.5 w-3.5" /> : <Save className="h-3.5 w-3.5" />}
            {exporting ? "Exporting…" : "Export PNG + JPG"}
          </button>
          <button
            type="button"
            onClick={() => void handleExport("jpg")}
            disabled={exporting}
            className="btn-secondary px-2.5 py-1.5 text-[11px]"
            title="Export (if needed) and download the JPG thumbnail (under 2MB)"
          >
            <Download className="h-3.5 w-3.5" /> Download Thumbnail
          </button>
        </div>
        {exportError && <p className="text-[10px] leading-snug text-rose-300">{exportError}</p>}
        {lastExport && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-slate-400">
            <span className="truncate">Saved {lastExport.width}×{lastExport.height}</span>
            {lastExport.jpg_url && (
              <a
                href={lastExport.jpg_url}
                download={lastExport.jpg_filename}
                className="text-accent-soft hover:underline"
              >
                JPG {formatBytes(lastExport.jpg_size || 0)}
              </a>
            )}
            {lastExport.png_url && (
              <a
                href={lastExport.png_url}
                download={lastExport.png_filename}
                className="text-accent-soft hover:underline"
              >
                PNG {formatBytes(lastExport.png_size || 0)}
              </a>
            )}
          </div>
        )}
      </div>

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
    </div>
  );
}
