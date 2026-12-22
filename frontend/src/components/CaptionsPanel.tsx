"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Captions,
  Check,
  Cloud,
  Cpu,
  KeyRound,
  Languages,
  PencilLine,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  CLOUD_ENGINES,
  WHISPER_LANGUAGES,
  WHISPER_MODELS,
  type TranscribeOptions,
} from "@/lib/defaults";
import {
  clamp,
  cn,
  errorMessage,
  formatDuration,
  formatTimeInput,
  parseTimeInput,
  round,
} from "@/lib/format";
import { testTranscriptionConnection } from "@/lib/api";
import type {
  AppConfig,
  CaptionDoc,
  CaptionSegment,
  Clip,
  CloudTranscribeEngine,
  TranscribeEngine,
  Word,
} from "@/lib/types";
import { ConfirmDialog, ProgressBar, Spinner, Toggle } from "./ui";
import { SystemBar } from "./SystemBar";

interface DraftSegment {
  key: string;
  id?: string;
  startText: string;
  endText: string;
  text: string;
  words?: Word[];
  originalStart: number;
  originalEnd: number;
  originalText: string;
}

let draftCounter = 0;
function nextKey(): string {
  draftCounter += 1;
  return `draft_${draftCounter}`;
}

function buildDraft(caption: CaptionDoc | undefined, clip: Clip | null): DraftSegment[] {
  if (!caption || !clip) return [];
  return [...caption.segments]
    .sort((a, b) => a.start - b.start)
    .map((segment) => ({
      key: segment.id || nextKey(),
      id: segment.id,
      startText: formatTimeInput(Math.max(0, segment.start - clip.start)),
      endText: formatTimeInput(Math.max(0, segment.end - clip.start)),
      text: segment.text || "",
      words: segment.words,
      originalStart: segment.start,
      originalEnd: segment.end,
      originalText: (segment.text || "").trim(),
    }));
}

function AutoTextarea({
  value,
  onChange,
  disabled,
  placeholder,
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(180, Math.max(34, element.scrollHeight))}px`;
  }, [value]);

  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      placeholder={placeholder}
      aria-label={ariaLabel}
      rows={1}
      spellCheck
      className="input min-h-[34px] resize-none overflow-y-auto px-2 py-1.5 text-xs leading-snug"
    />
  );
}

export interface CaptionsPanelProps {
  clip: Clip | null;
  caption: CaptionDoc | undefined;
  transcribeOptions: TranscribeOptions;
  onTranscribeOptionsChange: (patch: Partial<TranscribeOptions>) => void;
  onTranscribe: (clipIds?: string[] | null) => void;
  transcribing: boolean;
  transcribeProgress: number;
  transcribeMessage: string;
  onSave: (segments: CaptionSegment[]) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
  onDownloadSubtitle?: (format: "srt" | "ass") => Promise<boolean>;
  selectedClipCount: number;
  busy?: boolean;
  config: AppConfig | null;
  onSaveConfig: (patch: Partial<AppConfig>) => Promise<AppConfig | null>;
  transcribeError?: { message: string; clipIds: string[] | null; engine: TranscribeEngine } | null;
  onSwitchToLocal?: () => void;
  onNotify?: (message: string) => void;
}

export function CaptionsPanel({
  clip,
  caption,
  transcribeOptions,
  onTranscribeOptionsChange,
  onTranscribe,
  transcribing,
  transcribeProgress,
  transcribeMessage,
  onSave,
  onDelete,
  onDownloadSubtitle,
  selectedClipCount,
  busy,
  config,
  onSaveConfig,
  transcribeError,
  onSwitchToLocal,
  onNotify,
}: CaptionsPanelProps) {
  const clipId = clip?.id ?? null;
  const clipStart = clip?.start ?? 0;
  const clipLength = clip ? Math.max(0.1, clip.end - clip.start) : 0;
  const captionStamp = caption?.updated_at || caption?.created_at || "";
  const captionCount = caption?.segments.length ?? 0;

  const [draft, setDraft] = useState<DraftSegment[]>([]);
  const [dirty, setDirty] = useState(false);
  const [manualMode, setManualMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [downloadingSubtitle, setDownloadingSubtitle] = useState<"srt" | "ass" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const engine: TranscribeEngine = transcribeOptions.engine || "local";
  const mode: "local" | "cloud" = engine === "local" ? "local" : "cloud";
  const cloudProvider: CloudTranscribeEngine =
    engine === "local" ? transcribeOptions.cloud_provider || "groq" : engine;
  const cloudMeta = CLOUD_ENGINES.find((item) => item.value === cloudProvider) ?? CLOUD_ENGINES[0];
  const savedApiKey =
    cloudProvider === "groq" ? config?.groq_api_key || "" : config?.gemini_api_key || "";
  const hasApiKey = savedApiKey.trim().length > 0;
  const weakIndonesianModel =
    mode === "local" &&
    transcribeOptions.language === "id" &&
    (transcribeOptions.model_size === "tiny" || transcribeOptions.model_size === "base");

  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    setApiKeyDraft("");
    setTestResult(null);
  }, [cloudProvider]);

  const handleModeChange = (nextMode: "local" | "cloud") => {
    if (nextMode === "local") {
      onTranscribeOptionsChange({ engine: "local" });
    } else {
      const provider = transcribeOptions.cloud_provider || "groq";
      onTranscribeOptionsChange({ engine: provider, cloud_provider: provider });
    }
    setApiKeyDraft("");
    setTestResult(null);
  };

  const handleCloudProviderChange = (provider: CloudTranscribeEngine) => {
    onTranscribeOptionsChange({ engine: provider, cloud_provider: provider });
    setApiKeyDraft("");
    setTestResult(null);
  };

  const handleSaveApiKey = async () => {
    const key = apiKeyDraft.trim();
    if (!key || savingKey) return;
    setSavingKey(true);
    setTestResult(null);
    try {
      const field = cloudProvider === "groq" ? "groq_api_key" : "gemini_api_key";
      const updated = await onSaveConfig({ [field]: key });
      if (updated) {
        setApiKeyDraft("");
        setTestResult({
          ok: true,
          message: `${cloudMeta.label} API key saved to backend/config.json.`,
        });
      }
    } finally {
      setSavingKey(false);
    }
  };

  const handleTestConnection = async () => {
    if (testingConnection) return;
    const draft = apiKeyDraft.trim();
    setTestingConnection(true);
    setTestResult(null);
    try {
      if (draft) {
        const field = cloudProvider === "groq" ? "groq_api_key" : "gemini_api_key";
        const updated = await onSaveConfig({ [field]: draft });
        if (!updated) return;
        setApiKeyDraft("");
      }
      const result = await testTranscriptionConnection(cloudProvider);
      setTestResult({ ok: result.ok, message: result.message });
    } catch (err) {
      setTestResult({ ok: false, message: errorMessage(err) });
    } finally {
      setTestingConnection(false);
    }
  };

  const handleDownloadSubtitle = async (format: "srt" | "ass") => {
    if (!onDownloadSubtitle || downloadingSubtitle) return;
    setDownloadingSubtitle(format);
    try {
      await onDownloadSubtitle(format);
    } finally {
      setDownloadingSubtitle(null);
    }
  };

  // Rebuild the editor whenever the selected clip or saved caption changes.
  useEffect(() => {
    setDraft(buildDraft(caption, clip));
    setDirty(false);
    setManualMode(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipId, clipStart, captionStamp, captionCount]);

  // If the selected clip was deleted or deselected while editing, drop stale error state.
  useEffect(() => {
    if (!clip) {
      setDraft([]);
      setDirty(false);
      setManualMode(false);
      setError(null);
    }
  }, [clip]);

  const updateSegment = useCallback((key: string, patch: Partial<DraftSegment>) => {
    setDraft((prev) => prev.map((segment) => (segment.key === key ? { ...segment, ...patch } : segment)));
    setDirty(true);
    setError(null);
  }, []);

  const handleReset = () => {
    setDraft(buildDraft(caption, clip));
    setDirty(false);
    setManualMode(false);
    setError(null);
  };

  const handleStartManual = () => {
    if (!clip) return;
    const end = round(Math.min(clipLength, 2.5), 3);
    setDraft([
      {
        key: nextKey(),
        startText: formatTimeInput(0),
        endText: formatTimeInput(end),
        text: "",
        originalStart: NaN,
        originalEnd: NaN,
        originalText: "",
      },
    ]);
    setManualMode(true);
    setDirty(true);
    setError(null);
  };

  const handleAddSegment = () => {
    if (!clip) return;
    setDraft((prev) => {
      let start = 0;
      if (prev.length) {
        const last = prev[prev.length - 1];
        const lastEnd = parseTimeInput(last.endText);
        start = lastEnd !== null ? lastEnd : 0;
      }
      if (start >= clipLength - 0.1) {
        start = Math.max(0, clipLength - 1);
      }
      const end = Math.min(clipLength, start + Math.max(0.8, Math.min(2.5, clipLength - start)));
      return [
        ...prev,
        {
          key: nextKey(),
          startText: formatTimeInput(start),
          endText: formatTimeInput(Math.max(start + 0.1, end)),
          text: "",
          originalStart: NaN,
          originalEnd: NaN,
          originalText: "",
        },
      ];
    });
    setDirty(true);
    setError(null);
  };

  const handleRemoveSegment = (key: string) => {
    setDraft((prev) => prev.filter((segment) => segment.key !== key));
    setDirty(true);
    setError(null);
  };

  const handleSave = async () => {
    if (!clip || saving) return;
    setError(null);
    const prepared: Array<{
      order: number;
      absStart: number;
      absEnd: number;
      text: string;
      words?: Word[];
      id?: string;
    }> = [];

    for (let index = 0; index < draft.length; index += 1) {
      const segment = draft[index];
      const text = segment.text.replace(/\s+/g, " ").trim();
      if (!text) continue; // empty lines are removed on save
      const relStart = parseTimeInput(segment.startText);
      const relEnd = parseTimeInput(segment.endText);
      if (relStart === null || relEnd === null) {
        setError(`Segment ${index + 1}: times must look like 01:23.4 or 83.4.`);
        return;
      }
      const boundedStart = clamp(relStart, 0, clipLength);
      const boundedEnd = clamp(relEnd, 0, clipLength);
      if (boundedEnd - boundedStart < 0.05) {
        setError(`Segment ${index + 1}: end time must be at least 0.05s after the start time.`);
        return;
      }
      const absStart = round(clipStart + boundedStart, 3);
      const absEnd = round(clipStart + boundedEnd, 3);
      const unchanged =
        text === segment.originalText &&
        Number.isFinite(segment.originalStart) &&
        Math.abs(absStart - segment.originalStart) < 0.005 &&
        Math.abs(absEnd - segment.originalEnd) < 0.005;
      prepared.push({
        order: index,
        absStart,
        absEnd,
        text,
        words: unchanged ? segment.words : undefined,
        id: segment.id,
      });
    }

    if (prepared.length === 0) {
      setError("Add at least one caption line with text, or delete the captions instead.");
      return;
    }

    prepared.sort((a, b) => a.absStart - b.absStart || a.order - b.order);
    for (let index = 1; index < prepared.length; index += 1) {
      const previous = prepared[index - 1];
      const current = prepared[index];
      if (current.absStart < previous.absEnd - 0.001) {
        setError(
          `Caption lines overlap: "${previous.text.slice(0, 24)}…" ends at ${formatTimeInput(
            previous.absEnd - clipStart,
          )} but the next line starts at ${formatTimeInput(current.absStart - clipStart)}.`,
        );
        return;
      }
    }

    const segments: CaptionSegment[] = prepared.map((item) => ({
      ...(item.id ? { id: item.id } : {}),
      start: item.absStart,
      end: item.absEnd,
      text: item.text,
      ...(item.words && item.words.length ? { words: item.words } : {}),
    }));

    setSaving(true);
    try {
      const ok = await onSave(segments);
      if (ok) {
        setDirty(false);
        setManualMode(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      const ok = await onDelete();
      if (ok) {
        setConfirmDelete(false);
        setDraft([]);
        setDirty(false);
        setManualMode(false);
        setError(null);
      }
    } finally {
      setDeleting(false);
    }
  };

  const hasCaption = !!caption && captionCount > 0;
  const showEditor = (hasCaption || manualMode) && !!clip;
  const selectedClipsLabel = selectedClipCount === 0 ? "No clips selected" : "";

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* transcribe settings */}
      <div className="shrink-0 space-y-3 border-b border-white/5 px-3.5 py-3.5">
        <div className="flex items-center gap-2">
          <Sparkles className="h-3.5 w-3.5 text-accent-soft" />
          <span className="text-xs font-semibold text-slate-200">Generate Subtitles</span>
          <span className="ml-auto text-[10px] text-slate-500">
            {mode === "local" ? "faster-whisper · offline" : `${cloudMeta.label} · cloud`}
          </span>
        </div>

        {/* prominent Local (Offline) vs AI API (Cloud) mode toggle */}
        <div
          role="tablist"
          aria-label="Subtitle generation mode"
          className="grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-black/30 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "local"}
            onClick={() => handleModeChange("local")}
            disabled={transcribing}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-not-allowed disabled:opacity-60",
              mode === "local" ? "bg-accent text-white shadow-sm" : "text-slate-400 hover:text-slate-100",
            )}
          >
            <Cpu className="h-3.5 w-3.5" />
            Local (Offline)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "cloud"}
            onClick={() => handleModeChange("cloud")}
            disabled={transcribing}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-not-allowed disabled:opacity-60",
              mode === "cloud" ? "bg-accent text-white shadow-sm" : "text-slate-400 hover:text-slate-100",
            )}
          >
            <Cloud className="h-3.5 w-3.5" />
            AI API (Cloud)
          </button>
        </div>

        {mode === "local" ? (
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="label mb-1 block text-[10px]">Model</span>
                <select
                  value={transcribeOptions.model_size}
                  onChange={(event) => onTranscribeOptionsChange({ model_size: event.target.value })}
                  disabled={transcribing}
                  className="input px-2 py-1.5 text-xs"
                  aria-label="Local Whisper model"
                >
                  {WHISPER_MODELS.map((model) => (
                    <option key={model.value} value={model.value} className="bg-ink-900">
                      {model.label}
                    </option>
                  ))}
                  {!WHISPER_MODELS.some((model) => model.value === transcribeOptions.model_size) && (
                    <option value={transcribeOptions.model_size} className="bg-ink-900">
                      {transcribeOptions.model_size}
                    </option>
                  )}
                </select>
              </label>
              <label className="block">
                <span className="label mb-1 block text-[10px]">Language</span>
                <select
                  value={transcribeOptions.language}
                  onChange={(event) => onTranscribeOptionsChange({ language: event.target.value })}
                  disabled={transcribing}
                  className="input px-2 py-1.5 text-xs"
                  aria-label="Subtitle language"
                >
                  {WHISPER_LANGUAGES.map((language) => (
                    <option key={language.value} value={language.value} className="bg-ink-900">
                      {language.label}
                    </option>
                  ))}
                  {!WHISPER_LANGUAGES.some((language) => language.value === transcribeOptions.language) && (
                    <option value={transcribeOptions.language} className="bg-ink-900">
                      {transcribeOptions.language}
                    </option>
                  )}
                </select>
              </label>
            </div>
            {weakIndonesianModel && (
              <p className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[10px] leading-relaxed text-amber-200">
                Tiny and Base models frequently hallucinate on Indonesian speech. Use Small, Medium or
                Large v3 Turbo (or an AI API engine) for accurate Indonesian captions.
              </p>
            )}
            <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-2">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="label text-[10px]">CPU / GPU Hardware</span>
                <span className="text-[10px] text-slate-500">
                  {transcribeOptions.model_size === "auto" ? "Auto model per device" : ""}
                </span>
              </div>
              <SystemBar compact onError={onNotify} className="!gap-1.5" />
            </div>
            <Toggle
              checked={transcribeOptions.use_vad}
              disabled={transcribing}
              onChange={(value) => onTranscribeOptionsChange({ use_vad: value })}
              label="Voice activity detection"
              hint="Skips silence so timestamps stay tight on clips with pauses."
            />
            <p className="rounded-lg border border-white/[0.05] bg-white/[0.02] px-2.5 py-1.5 text-[10px] leading-relaxed text-slate-500">
              100% offline — no API key required. Anti-hallucination pipeline: VAD, no previous-text
              conditioning, beam search, repetition penalty and artifact filtering.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-1.5">
              {CLOUD_ENGINES.map((option) => {
                const active = cloudProvider === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleCloudProviderChange(option.value)}
                    disabled={transcribing}
                    className={cn(
                      "rounded-lg border px-2 py-1.5 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-not-allowed disabled:opacity-60",
                      active
                        ? "border-accent/70 bg-accent/15 text-white"
                        : "border-white/10 bg-black/20 text-slate-300 hover:border-white/20",
                    )}
                  >
                    <span className="block truncate text-xs font-semibold">{option.label}</span>
                    <span className="block truncate font-mono text-[9px] text-slate-400">
                      {option.model}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  "chip",
                  hasApiKey
                    ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-300",
                )}
              >
                {hasApiKey ? "✓ API Key Ready" : "⚠ Set API Key"}
              </span>
              <span className="text-[10px] text-slate-500">stored locally in backend/config.json</span>
            </div>

            <div className="space-y-1.5 rounded-lg border border-white/[0.06] bg-white/[0.02] p-2">
              <label className="block">
                <span className="label mb-1 block text-[10px]">{cloudMeta.label} API Key</span>
                <div className="flex items-center gap-1.5">
                  <div className="relative min-w-0 flex-1">
                    <KeyRound className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
                    <input
                      type="password"
                      value={apiKeyDraft}
                      onChange={(event) => setApiKeyDraft(event.target.value)}
                      disabled={savingKey || transcribing}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={
                        hasApiKey
                          ? "•••••••• saved — paste new key to replace"
                          : `Paste ${cloudMeta.label} API key…`
                      }
                      className="input w-full py-1.5 pl-7 pr-2 text-xs"
                      aria-label={`${cloudMeta.label} API key`}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleSaveApiKey()}
                    disabled={!apiKeyDraft.trim() || savingKey || transcribing}
                    className="btn-secondary shrink-0 px-2 py-1.5 text-[11px]"
                    title="Save this API key to backend/config.json"
                  >
                    {savingKey ? <Spinner className="h-3 w-3" /> : <Check className="h-3 w-3" />}
                    Save
                  </button>
                </div>
              </label>
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={
                  testingConnection ||
                  transcribing ||
                  savingKey ||
                  (!hasApiKey && !apiKeyDraft.trim())
                }
                className="btn-secondary w-full py-1.5 text-[11px]"
                title="Verify the API key and connection before transcribing"
              >
                {testingConnection ? <Spinner className="h-3 w-3" /> : <Cloud className="h-3 w-3" />}
                Test Connection
              </button>
              {testResult && (
                <p
                  className={cn(
                    "rounded-md border px-2 py-1.5 text-[10px] leading-relaxed",
                    testResult.ok
                      ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-200"
                      : "border-rose-500/25 bg-rose-500/10 text-rose-200",
                  )}
                >
                  {testResult.ok ? "✓ " : "⚠ "}
                  {testResult.message}
                </p>
              )}
            </div>

            <p className="text-[10px] leading-relaxed text-slate-500">{cloudMeta.hint}</p>

            <label className="block">
              <span className="label mb-1 block text-[10px]">Language</span>
              <select
                value={transcribeOptions.language}
                onChange={(event) => onTranscribeOptionsChange({ language: event.target.value })}
                disabled={transcribing}
                className="input w-full px-2 py-1.5 text-xs"
                aria-label="Subtitle language"
              >
                {WHISPER_LANGUAGES.map((language) => (
                  <option key={language.value} value={language.value} className="bg-ink-900">
                    {language.label}
                  </option>
                ))}
                {!WHISPER_LANGUAGES.some((language) => language.value === transcribeOptions.language) && (
                  <option value={transcribeOptions.language} className="bg-ink-900">
                    {transcribeOptions.language}
                  </option>
                )}
              </select>
            </label>
          </div>
        )}

        <label className="block">
          <span className="label mb-1 block text-[10px]">Context / Vocabulary Prompt</span>
          <textarea
            value={transcribeOptions.initial_prompt || ""}
            onChange={(event) => onTranscribeOptionsChange({ initial_prompt: event.target.value })}
            disabled={transcribing}
            rows={2}
            maxLength={1000}
            spellCheck={false}
            placeholder="Optional: names, jargon, regional terms or topic — e.g. nama orang, istilah teknis, lokasi."
            className="input min-h-[52px] resize-y px-2 py-1.5 text-xs leading-snug"
            aria-label="Context or vocabulary prompt"
          />
          <span className="mt-1 block text-[10px] leading-snug text-slate-500">
            {mode === "local" ? (
              <>
                Biases transcription toward your names and vocabulary. Audio is cleaned to 16 kHz mono
                with <span className="font-mono text-slate-400">afftdn + high-pass/low-pass + dynaudnorm</span>{" "}
                before Whisper runs.
              </>
            ) : (
              <>
                Passed to {cloudMeta.label} as a vocabulary/context hint. Clip audio is cleaned locally
                and uploaded for transcription only.
              </>
            )}
          </span>
        </label>

        <button
          type="button"
          onClick={() => onTranscribe(null)}
          disabled={transcribing || selectedClipCount === 0 || busy}
          className="btn-primary w-full py-2 text-xs"
          title={
            selectedClipCount === 0
              ? "Mark at least one clip as included first"
              : "Transcribe every included clip and overwrite their captions"
          }
        >
          {transcribing ? <Spinner className="h-3.5 w-3.5" /> : <Captions className="h-3.5 w-3.5" />}
          {transcribing
            ? "Transcribing…"
            : `Transcribe ${selectedClipCount === 1 ? "1 included clip" : `${selectedClipCount} included clips`}`}
        </button>
        {selectedClipCount === 0 && (
          <p className="text-center text-[10px] text-slate-500">{selectedClipsLabel}</p>
        )}

        {transcribing && (
          <div className="space-y-1.5 rounded-lg border border-white/10 bg-black/25 px-2.5 py-2">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="truncate text-slate-300">{transcribeMessage || "Running Whisper…"}</span>
              <span className="font-mono text-slate-400">{Math.round(transcribeProgress)}%</span>
            </div>
            <ProgressBar value={transcribeProgress} />
          </div>
        )}

        {transcribeError && !transcribing && (
          <div className="space-y-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-200">
            <div className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-words leading-relaxed">{transcribeError.message}</span>
            </div>
            {onSwitchToLocal && transcribeError.engine !== "local" && (
              <button
                type="button"
                onClick={onSwitchToLocal}
                disabled={busy}
                className="btn-secondary w-full py-1.5 text-[11px]"
              >
                <Cpu className="h-3 w-3" />
                Switch to Local (Offline)
              </button>
            )}
          </div>
        )}
      </div>

      {/* caption editor */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3.5">
        {!clip ? (
          <div className="rounded-xl border border-dashed border-white/10 bg-black/20 px-3 py-7 text-center">
            <Captions className="mx-auto mb-2 h-5 w-5 text-slate-600" />
            <div className="text-xs font-medium text-slate-300">No clip selected</div>
            <p className="mx-auto mt-1 max-w-[210px] text-[11px] leading-relaxed text-slate-500">
              Pick a clip on the left to view, edit or transcribe its captions.
            </p>
          </div>
        ) : !showEditor ? (
          <div className="space-y-2.5">
            <div className="rounded-xl border border-dashed border-white/10 bg-black/20 px-3 py-6 text-center">
              <Captions className="mx-auto mb-2 h-5 w-5 text-slate-600" />
              <div className="text-xs font-medium text-slate-300">No captions for this clip yet</div>
              <p className="mx-auto mt-1 max-w-[230px] text-[11px] leading-relaxed text-slate-500">
                Run transcription above, or write the caption lines manually and style them on the
                Style tab.
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => onTranscribe([clip.id])}
                disabled={transcribing || busy}
                className="btn-secondary w-full py-2 text-xs"
              >
                {transcribing ? <Spinner className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
                Transcribe just this clip
              </button>
              <button
                type="button"
                onClick={handleStartManual}
                disabled={transcribing || busy}
                className="btn-ghost w-full py-2 text-xs"
              >
                <PencilLine className="h-3.5 w-3.5" />
                Write captions manually
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <PencilLine className="h-3.5 w-3.5 text-accent-soft" />
                <span className="text-xs font-semibold text-slate-200">
                  {manualMode && !hasCaption ? "New caption lines" : "Edit caption lines"}
                </span>
              </div>
              {caption && (
                <span className="inline-flex items-center gap-1 rounded-full bg-white/[0.05] px-2 py-0.5 text-[10px] text-slate-400">
                  <Languages className="h-2.5 w-2.5" />
                  {(caption.language || "auto").toUpperCase()}
                  {caption.language_probability ? ` ${Math.round(caption.language_probability * 100)}%` : ""}
                </span>
              )}
            </div>

            {caption && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-500">
                <span>
                  Engine:{" "}
                  {caption.engine === "groq"
                    ? "Groq Whisper"
                    : caption.engine === "gemini"
                      ? "Gemini API"
                      : caption.engine === "local"
                        ? "Local (Offline)"
                        : "—"}
                </span>
                <span>Model: {caption.model || "—"}</span>
                <span>Device: {(caption.device || "—").toUpperCase()}</span>
                <span>Lines: {draft.length}</span>
                {caption.edited && <span className="text-amber-300">Manually edited</span>}
              </div>
            )}

            <button
              type="button"
              onClick={() => onTranscribe([clip.id])}
              disabled={transcribing || busy}
              className="btn-secondary w-full py-1.5 text-[11px]"
              title={`Re-transcribe this clip with ${
                mode === "local" ? `local Whisper (${transcribeOptions.model_size})` : `${cloudMeta.label} (${cloudMeta.model})`
              } and the current language / vocabulary hint`}
            >
              {transcribing ? <Spinner className="h-3 w-3" /> : <Sparkles className="h-3 w-3" />}
              Re-transcribe This Clip
            </button>

            {hasCaption && onDownloadSubtitle && (
              <div className="flex items-center gap-1.5 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1.5">
                <span className="text-[10px] font-medium text-slate-400">Subtitles</span>
                <span className="text-[10px] text-slate-600">clip timing</span>
                <div className="ml-auto flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleDownloadSubtitle("srt")}
                    disabled={!!downloadingSubtitle}
                    className="btn-secondary px-2 py-1 text-[10px]"
                    title="Download .srt subtitles for this clip"
                  >
                    {downloadingSubtitle === "srt" ? (
                      <Spinner className="h-3 w-3" />
                    ) : (
                      <Languages className="h-3 w-3" />
                    )}
                    .SRT
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDownloadSubtitle("ass")}
                    disabled={!!downloadingSubtitle}
                    className="btn-secondary px-2 py-1 text-[10px]"
                    title="Download .ass subtitles with the current font and word-highlight styling"
                  >
                    {downloadingSubtitle === "ass" ? (
                      <Spinner className="h-3 w-3" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    .ASS
                  </button>
                </div>
              </div>
            )}

            <p className="rounded-lg border border-white/5 bg-white/[0.02] px-2.5 py-1.5 text-[10px] leading-relaxed text-slate-500">
              Times are relative to this clip (00:00 = clip start). Clip length{" "}
              {formatDuration(clipLength)}. Changing text re-syncs word highlight timings.
            </p>

            {draft.length === 0 ? (
              <div className="rounded-xl border border-dashed border-white/10 bg-black/20 px-3 py-5 text-center text-[11px] text-slate-500">
                No caption lines. Add one below.
              </div>
            ) : (
              <div className="space-y-2">
                {draft.map((segment, index) => (
                  <div
                    key={segment.key}
                    className="rounded-xl border border-white/[0.07] bg-white/[0.025] p-2"
                  >
                    <div className="mb-1.5 flex items-center gap-1.5">
                      <span className="flex h-5 min-w-[20px] items-center justify-center rounded-md bg-white/[0.06] px-1 font-mono text-[10px] font-bold text-slate-400">
                        {index + 1}
                      </span>
                      <input
                        value={segment.startText}
                        onChange={(event) => updateSegment(segment.key, { startText: event.target.value })}
                        disabled={saving}
                        spellCheck={false}
                        className="input w-[68px] px-1.5 py-1 text-center font-mono text-[11px]"
                        aria-label={`Caption ${index + 1} start time`}
                      />
                      <span className="text-slate-600">→</span>
                      <input
                        value={segment.endText}
                        onChange={(event) => updateSegment(segment.key, { endText: event.target.value })}
                        disabled={saving}
                        spellCheck={false}
                        className="input w-[68px] px-1.5 py-1 text-center font-mono text-[11px]"
                        aria-label={`Caption ${index + 1} end time`}
                      />
                      <button
                        type="button"
                        onClick={() => handleRemoveSegment(segment.key)}
                        disabled={saving}
                        className="ml-auto rounded-md p-1.5 text-slate-500 transition hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40"
                        title="Remove caption line"
                        aria-label={`Remove caption line ${index + 1}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <AutoTextarea
                      value={segment.text}
                      onChange={(value) => updateSegment(segment.key, { text: value })}
                      disabled={saving}
                      placeholder="Caption text…"
                      ariaLabel={`Caption ${index + 1} text`}
                    />
                  </div>
                ))}
              </div>
            )}

            {error && (
              <p className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-rose-200">
                {error}
              </p>
            )}

            <button
              type="button"
              onClick={handleAddSegment}
              disabled={saving || draft.length >= 400}
              className="btn-secondary w-full py-1.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              Add caption line
            </button>

            <div className="sticky bottom-0 -mx-3.5 mt-1 flex flex-wrap items-center gap-2 border-t border-white/5 bg-ink-900/95 px-3.5 py-3 backdrop-blur">
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving || !dirty || busy}
                className="btn-primary flex-1 py-2 text-xs"
              >
                {saving ? <Spinner className="h-3.5 w-3.5" /> : <Save className="h-3.5 w-3.5" />}
                Save changes
              </button>
              <button
                type="button"
                onClick={handleReset}
                disabled={saving || !dirty}
                className="btn-secondary px-2.5 py-2 text-xs"
                title="Discard unsaved edits"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset
              </button>
              {(hasCaption || manualMode) && (
                <button
                  type="button"
                  onClick={() => (hasCaption ? setConfirmDelete(true) : handleReset())}
                  disabled={saving || busy}
                  className={cn(
                    "px-2.5 py-2 text-xs",
                    hasCaption ? "btn-danger" : "btn-ghost",
                  )}
                  title={hasCaption ? "Delete all captions for this clip" : "Cancel manual captions"}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmDelete}
        title="Delete captions?"
        message={
          <>
            Remove all caption lines for{" "}
            <span className="font-semibold text-white">{clip?.label || "this clip"}</span>? You can
            always transcribe the clip again.
          </>
        }
        confirmLabel="Delete captions"
        busy={deleting}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
