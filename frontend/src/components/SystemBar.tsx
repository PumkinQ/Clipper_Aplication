"use client";

import { AlertTriangle, Check, Cpu, RefreshCw, RotateCw, X, Zap } from "lucide-react";
import { useHardware } from "@/hooks/useHardware";
import { cn, errorMessage } from "@/lib/format";
import type { HardwareMode } from "@/lib/types";
import { SegmentedControl, Spinner } from "./ui";

/**
 * Compact hardware / environment status with the CPU <-> GPU toggle.
 * Shown on the home page header and in the editor top bar.
 */
export function SystemBar({
  compact = false,
  onError,
  className,
}: {
  compact?: boolean;
  onError?: (message: string) => void;
  className?: string;
}) {
  const { payload, loading, saving, error, refresh, setMode } = useHardware();

  const handleMode = async (mode: HardwareMode) => {
    if (!payload || payload.config.hardware_mode === mode) return;
    try {
      await setMode(mode);
    } catch (err) {
      onError?.(errorMessage(err));
    }
  };

  if (!payload) {
    if (loading) {
      return (
        <div className={cn("flex items-center gap-2 text-xs text-slate-500", className)}>
          <Spinner className="h-3.5 w-3.5" />
          <span>Checking hardware…</span>
        </div>
      );
    }
    return (
      <div className={cn("flex items-center gap-2", className)}>
        <span className="chip border-rose-500/30 bg-rose-500/10 text-rose-300" title={error || undefined}>
          <AlertTriangle className="h-3 w-3" />
          Backend offline
        </span>
        <button
          type="button"
          onClick={() => void refresh(true)}
          className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/[0.06] hover:text-white"
          title="Retry connection"
        >
          <RotateCw className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  const hw = payload.hardware;
  const effective = hw.effective;
  const mode = payload.config.hardware_mode;
  const ffmpegOk = hw.ffmpeg.available && hw.ffmpeg.encoders.libx264;
  const ffprobeOk = hw.ffprobe.available;
  const gpuAvailable = hw.cuda.available;
  const cudaRequested = mode === "cuda";

  return (
    <div className={cn("flex flex-wrap items-center gap-2", className)}>
      {!compact && (
        <>
          <span
            className={cn(
              "chip",
              ffmpegOk ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" : "border-rose-500/30 bg-rose-500/10 text-rose-300",
            )}
            title={
              ffmpegOk
                ? `FFmpeg ${hw.ffmpeg.version || ""} — ${hw.ffmpeg.path || ""}`
                : "FFmpeg with libx264 was not found. Install FFmpeg or set ffmpeg_path in backend/config.json."
            }
          >
            {ffmpegOk ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
            FFmpeg
          </span>
          <span
            className={cn(
              "chip",
              ffprobeOk ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300" : "border-rose-500/30 bg-rose-500/10 text-rose-300",
            )}
            title={ffprobeOk ? `ffprobe ${hw.ffprobe.version || ""}` : "ffprobe was not found."}
          >
            {ffprobeOk ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
            ffprobe
          </span>
        </>
      )}

      {compact && !ffmpegOk && (
        <span className="chip border-rose-500/30 bg-rose-500/10 text-rose-300" title="FFmpeg was not found. Check backend/config.json.">
          <AlertTriangle className="h-3 w-3" />
          FFmpeg missing
        </span>
      )}

      <span
        className={cn(
          "chip",
          effective.use_gpu
            ? "border-accent/40 bg-accent/15 text-accent-soft"
            : cudaRequested && !gpuAvailable
              ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
              : "",
        )}
        title={
          effective.use_gpu
            ? `${hw.cuda.name || "NVIDIA GPU"}${hw.cuda.driver_version ? ` · driver ${hw.cuda.driver_version}` : ""}`
            : cudaRequested && !gpuAvailable
              ? "CUDA was requested but no NVIDIA GPU / driver was detected. Using CPU instead."
              : `CPU mode · ${effective.whisper_compute_type} · x264 ${effective.encoder_preset}`
        }
      >
        {effective.use_gpu ? <Zap className="h-3 w-3" /> : <Cpu className="h-3 w-3" />}
        {effective.use_gpu ? "GPU · NVENC" : "CPU · x264"}
      </span>

      {cudaRequested && !gpuAvailable && (
        <span className="chip border-amber-500/30 bg-amber-500/10 text-amber-300">CUDA unavailable — CPU fallback</span>
      )}

      <div className="flex items-center gap-1.5">
        <SegmentedControl<HardwareMode>
          size="sm"
          value={mode}
          disabled={saving}
          onChange={(value) => void handleMode(value)}
          options={[
            { value: "auto", label: "Auto", title: "Use GPU when available, otherwise CPU" },
            { value: "cpu", label: "CPU", title: "Force CPU for Whisper and FFmpeg" },
            { value: "cuda", label: "CUDA", title: "Force NVIDIA GPU (Whisper CUDA + NVENC)" },
          ]}
        />
        {saving && <Spinner className="h-3.5 w-3.5 text-accent-soft" />}
      </div>

      <button
        type="button"
        onClick={() => void refresh(true)}
        disabled={loading}
        className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/[0.06] hover:text-white disabled:opacity-50"
        title="Re-detect hardware"
        aria-label="Re-detect hardware"
      >
        <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
      </button>
    </div>
  );
}
