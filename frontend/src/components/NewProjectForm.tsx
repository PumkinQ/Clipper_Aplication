"use client";

import { useEffect, useRef, useState, type DragEvent, type FormEvent } from "react";
import type { ReactNode } from "react";
import {
  Clock,
  Film,
  Flame,
  FolderOpen,
  Link2,
  Search,
  Upload,
  Youtube,
} from "lucide-react";
import { cn, errorMessage, formatBytes, formatClock } from "@/lib/format";
import { createFromLocalPath, createFromYoutube, getYoutubeInfo, uploadVideo } from "@/lib/api";
import { getDesktopBridge, type ClipperDesktopBridge } from "@/lib/desktop";
import type { JobAccepted, YoutubeInfo } from "@/lib/types";
import { ProgressBar, Spinner } from "./ui";

type Tab = "youtube" | "upload" | "local";

const TABS: Array<{ id: Tab; label: string; icon: ReactNode }> = [
  { id: "youtube", label: "YouTube", icon: <Youtube className="h-3.5 w-3.5" /> },
  { id: "upload", label: "Upload", icon: <Upload className="h-3.5 w-3.5" /> },
  { id: "local", label: "Local path", icon: <FolderOpen className="h-3.5 w-3.5" /> },
];

export function NewProjectForm({
  busy,
  onStart,
  onError,
}: {
  busy: boolean;
  onStart: (accepted: JobAccepted) => void;
  onError: (message: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("youtube");

  // ------------------------------------------------------------- YouTube
  const [youtubeUrl, setYoutubeUrl] = useState("");
  const [ytInfo, setYtInfo] = useState<YoutubeInfo | null>(null);
  const [ytLoading, setYtLoading] = useState(false);
  const [ytError, setYtError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const fetchYoutubeInfo = async () => {
    const url = youtubeUrl.trim();
    if (!url) {
      setYtError("Paste a YouTube URL first.");
      return;
    }
    setYtLoading(true);
    setYtError(null);
    try {
      const info = await getYoutubeInfo(url);
      setYtInfo(info);
    } catch (err) {
      const message = errorMessage(err);
      setYtError(message);
      onError(message);
    } finally {
      setYtLoading(false);
    }
  };

  const handleYoutubeSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const url = youtubeUrl.trim();
    if (!url) {
      setYtError("Paste a YouTube URL first.");
      return;
    }
    setYtError(null);
    setStarting(true);
    try {
      const accepted = await createFromYoutube(url);
      onStart(accepted);
    } catch (err) {
      const message = errorMessage(err);
      setYtError(message);
      onError(message);
    } finally {
      setStarting(false);
    }
  };

  // ------------------------------------------------------------- Upload
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [dragging, setDragging] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const uploading = uploadProgress !== null;

  const pickFile = (next: File | null) => {
    setUploadError(null);
    if (next && !/\.(mp4|m4v|mov|mkv|webm|avi|ts)$/i.test(next.name) && !next.type.startsWith("video/")) {
      setUploadError("Unsupported file type. Choose an MP4, MOV, MKV, WebM, AVI or TS video.");
      return;
    }
    setFile(next);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (busy || uploading) return;
    const dropped = event.dataTransfer.files?.[0] || null;
    if (dropped) pickFile(dropped);
  };

  const handleUpload = async (event: FormEvent) => {
    event.preventDefault();
    if (!file) {
      setUploadError("Choose a video file first.");
      return;
    }
    setUploadError(null);
    setUploadProgress(0);
    try {
      const accepted = await uploadVideo(file, title.trim() || undefined, (fraction) => {
        setUploadProgress(Math.round(Math.min(1, Math.max(0, fraction)) * 100));
      });
      setUploadProgress(null);
      setFile(null);
      setTitle("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      onStart(accepted);
    } catch (err) {
      const message = errorMessage(err);
      setUploadError(message);
      setUploadProgress(null);
      onError(message);
    }
  };

  // ------------------------------------------------------------- Local
  const [localPath, setLocalPath] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [desktop, setDesktop] = useState<ClipperDesktopBridge | null>(null);

  useEffect(() => {
    setDesktop(getDesktopBridge());
  }, []);

  const handleBrowse = async () => {
    if (!desktop) return;
    setLocalError(null);
    setBrowsing(true);
    try {
      const picked = await desktop.pickVideoFile();
      if (picked) {
        setLocalPath(picked);
        setLocalError(null);
      }
    } catch (err) {
      const message = errorMessage(err);
      setLocalError(message);
      onError(message);
    } finally {
      setBrowsing(false);
    }
  };

  const handleLocalSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const path = localPath.trim();
    if (!path) {
      setLocalError("Enter the full path of a video file on this computer.");
      return;
    }
    setLocalError(null);
    setStarting(true);
    try {
      const accepted = await createFromLocalPath(path);
      onStart(accepted);
    } catch (err) {
      const message = errorMessage(err);
      setLocalError(message);
      onError(message);
    } finally {
      setStarting(false);
    }
  };

  const disabled = busy || uploading || starting;

  return (
    <div className="panel relative overflow-hidden">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/60 to-transparent" />
      <div className="flex items-center gap-1 border-b border-white/5 px-3 pt-3">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            disabled={disabled}
            onClick={() => setTab(item.id)}
            className={cn(
              "relative inline-flex items-center gap-1.5 rounded-t-lg px-3 py-2.5 text-xs font-semibold transition-colors focus:outline-none disabled:opacity-50",
              tab === item.id ? "text-white" : "text-slate-400 hover:text-slate-200",
            )}
          >
            {item.icon}
            {item.label}
            {tab === item.id && (
              <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent" />
            )}
          </button>
        ))}
      </div>

      <div className="p-4 sm:p-5">
        {tab === "youtube" && (
          <form onSubmit={handleYoutubeSubmit} className="space-y-3">
            <div>
              <label htmlFor="youtube-url" className="label mb-1.5 block">
                YouTube URL
              </label>
              <div className="flex gap-2">
                <div className="relative min-w-0 flex-1">
                  <Link2 className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                  <input
                    id="youtube-url"
                    type="url"
                    value={youtubeUrl}
                    onChange={(event) => {
                      setYoutubeUrl(event.target.value);
                      setYtInfo(null);
                      setYtError(null);
                    }}
                    placeholder="https://www.youtube.com/watch?v=..."
                    className="input pl-9"
                    disabled={disabled || ytLoading}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => void fetchYoutubeInfo()}
                  disabled={disabled || ytLoading || !youtubeUrl.trim()}
                  className="btn-secondary shrink-0"
                  title="Preview title, duration and heatmap without downloading"
                >
                  {ytLoading ? <Spinner className="h-3.5 w-3.5" /> : <Search className="h-3.5 w-3.5" />}
                  Preview
                </button>
              </div>
            </div>

            {ytError && (
              <p className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-200">
                {ytError}
              </p>
            )}

            {ytInfo && (
              <div className="flex gap-3 overflow-hidden rounded-xl border border-white/10 bg-black/30 p-2.5 animate-fade-in">
                <div className="relative aspect-video w-32 shrink-0 overflow-hidden rounded-lg bg-ink-800 sm:w-36">
                  {ytInfo.thumbnail ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={ytInfo.thumbnail} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-slate-600">
                      <Youtube className="h-6 w-6" />
                    </div>
                  )}
                  <span className="absolute bottom-1 right-1 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] text-white">
                    {formatClock(ytInfo.duration)}
                  </span>
                </div>
                <div className="min-w-0 flex-1 py-0.5">
                  <div className="line-clamp-2 text-sm font-semibold leading-snug text-white">{ytInfo.title}</div>
                  <div className="mt-1 truncate text-xs text-slate-400">
                    {ytInfo.uploader || "Unknown channel"}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <span className="chip py-0.5 text-[10px]">
                      <Clock className="h-3 w-3" />
                      {formatClock(ytInfo.duration)}
                    </span>
                    {ytInfo.heatmap.length > 0 ? (
                      <span className="chip border-amber-500/30 bg-amber-500/10 py-0.5 text-[10px] text-amber-300">
                        <Flame className="h-3 w-3" />
                        Most-replayed heatmap
                      </span>
                    ) : (
                      <span className="chip py-0.5 text-[10px] text-slate-400">No heatmap available</span>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="max-w-[290px] text-[11px] leading-snug text-slate-500">
                Fetches metadata + the Most Replayed heatmap and downloads only the low-bitrate audio to map
                moments. Full video quality is downloaded only for the clips you keep.
              </p>
              <button type="submit" className="btn-primary" disabled={disabled || !youtubeUrl.trim()}>
                {starting ? <Spinner className="h-4 w-4" /> : <Youtube className="h-4 w-4" />}
                Analyze &amp; map moments
              </button>
            </div>
          </form>
        )}

        {tab === "upload" && (
          <form onSubmit={handleUpload} className="space-y-3">
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*,.mp4,.m4v,.mov,.mkv,.webm,.avi,.ts"
              className="hidden"
              onChange={(event) => pickFile(event.target.files?.[0] || null)}
            />
            <div
              role="button"
              tabIndex={0}
              onClick={() => {
                if (!disabled) fileInputRef.current?.click();
              }}
              onKeyDown={(event) => {
                if ((event.key === "Enter" || event.key === " ") && !disabled) {
                  event.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(event) => {
                event.preventDefault();
                if (!disabled) setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              className={cn(
                "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors",
                dragging
                  ? "border-accent bg-accent/10"
                  : "border-white/10 bg-black/20 hover:border-white/20 hover:bg-white/[0.03]",
                disabled && "pointer-events-none opacity-50",
              )}
            >
              {file ? (
                <>
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/15 text-accent-soft">
                    <Film className="h-5 w-5" />
                  </div>
                  <div className="max-w-full truncate text-sm font-medium text-white">{file.name}</div>
                  <div className="text-xs text-slate-400">
                    {formatBytes(file.size)} · click or drop to replace
                  </div>
                </>
              ) : (
                <>
                  <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/[0.05] text-slate-300">
                    <Upload className="h-5 w-5" />
                  </div>
                  <div className="text-sm font-medium text-slate-200">Drop a video here or click to browse</div>
                  <div className="text-xs text-slate-500">MP4, MOV, MKV, WebM, AVI or TS · stays on this computer</div>
                </>
              )}
            </div>

            {file && (
              <div>
                <label htmlFor="upload-title" className="label mb-1.5 block">
                  Title <span className="normal-case tracking-normal text-slate-500">(optional)</span>
                </label>
                <input
                  id="upload-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder={file.name.replace(/\.[^.]+$/, "")}
                  className="input"
                  disabled={disabled}
                  maxLength={140}
                />
              </div>
            )}

            {uploading && (
              <div className="space-y-1.5 rounded-lg border border-white/10 bg-black/25 px-3 py-2.5">
                <div className="flex items-center justify-between text-xs text-slate-300">
                  <span>Uploading to local backend…</span>
                  <span className="font-mono">{uploadProgress}%</span>
                </div>
                <ProgressBar value={uploadProgress ?? 0} />
              </div>
            )}

            {uploadError && (
              <p className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-200">
                {uploadError}
              </p>
            )}

            <div className="flex justify-end pt-1">
              <button type="submit" className="btn-primary" disabled={disabled || !file}>
                {uploading ? <Spinner className="h-4 w-4" /> : <Upload className="h-4 w-4" />}
                {uploading ? "Uploading…" : "Upload & analyze"}
              </button>
            </div>
          </form>
        )}

        {tab === "local" && (
          <form onSubmit={handleLocalSubmit} className="space-y-3">
            <div>
              <label htmlFor="local-path" className="label mb-1.5 block">
                Path to a local video
              </label>
              <div className="relative">
                <FolderOpen className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                <input
                  id="local-path"
                  value={localPath}
                  onChange={(event) => {
                    setLocalPath(event.target.value);
                    setLocalError(null);
                  }}
                  placeholder="C:\\Videos\\stream.mp4"
                  className="input pl-9 font-mono text-xs"
                  disabled={disabled}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
              {desktop && (
                <button
                  type="button"
                  onClick={() => void handleBrowse()}
                  disabled={disabled || browsing}
                  className="btn-secondary mt-2 w-full justify-center"
                >
                  {browsing ? <Spinner className="h-3.5 w-3.5" /> : <Search className="h-3.5 w-3.5" />}
                  {browsing ? "Opening file picker…" : "Browse Video File…"}
                </button>
              )}
            </div>

            {localError && (
              <p className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs leading-relaxed text-rose-200">
                {localError}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="max-w-[280px] text-[11px] leading-snug text-slate-500">
                The file is referenced in place — nothing is copied. Analysis metadata lives in the
                project workspace.
              </p>
              <button type="submit" className="btn-primary" disabled={disabled || !localPath.trim()}>
                {starting ? <Spinner className="h-4 w-4" /> : <FolderOpen className="h-4 w-4" />}
                Open project
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
