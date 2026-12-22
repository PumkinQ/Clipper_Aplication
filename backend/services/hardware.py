"""Hardware capability detection: FFmpeg, yt-dlp, CUDA/NVENC and effective mode."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
import time
from typing import Any

from config import AppConfig, load_config
from services.media import find_binary, run_command, ytdlp_version

_CACHE_TTL = 15.0
_cache_lock = threading.Lock()
_cache: dict[str, Any] = {"at": 0.0, "value": None}

_X264_PRESET_MAP = {
    "ultrafast": "p1",
    "veryfast": "p2",
    "fast": "p3",
    "medium": "p4",
    "slow": "p6",
    "slower": "p7",
}


def clear_hardware_cache() -> None:
    with _cache_lock:
        _cache["at"] = 0.0
        _cache["value"] = None


def _creationflags() -> int:
    return 0x08000000 if os.name == "nt" else 0


def _detect_gpu() -> dict[str, Any]:
    """Detect an NVIDIA GPU via nvidia-smi (and optionally torch)."""
    result: dict[str, Any] = {
        "available": False,
        "name": None,
        "driver_version": None,
        "nvidia_smi": False,
        "torch_cuda": False,
        "source": None,
    }

    smi = shutil.which("nvidia-smi")
    if not smi and os.name == "nt":
        candidate = os.path.join(
            os.environ.get("SystemRoot", r"C:\Windows"), "System32", "nvidia-smi.exe"
        )
        if os.path.isfile(candidate):
            smi = candidate

    if smi:
        try:
            proc = subprocess.run(
                [smi, "--query-gpu=name,driver_version", "--format=csv,noheader"],
                capture_output=True,
                text=True,
                timeout=10,
                creationflags=_creationflags(),
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                first = proc.stdout.strip().splitlines()[0]
                parts = [p.strip() for p in first.split(",")]
                result.update(
                    {
                        "available": True,
                        "name": parts[0] if parts else "NVIDIA GPU",
                        "driver_version": parts[1] if len(parts) > 1 else None,
                        "nvidia_smi": True,
                        "source": "nvidia-smi",
                    }
                )
        except Exception:
            pass

    # Fall back to torch when nvidia-smi is unavailable (e.g. some containers).
    if not result["available"]:
        try:
            import torch  # type: ignore

            if torch.cuda.is_available():
                result.update(
                    {
                        "available": True,
                        "name": torch.cuda.get_device_name(0),
                        "driver_version": None,
                        "torch_cuda": True,
                        "source": "torch",
                    }
                )
        except Exception:
            pass

    return result


def _detect_ffmpeg(binary: str | None) -> dict[str, Any]:
    info: dict[str, Any] = {
        "available": False,
        "path": binary,
        "version": None,
        "encoders": {"h264_nvenc": False, "libx264": False},
        "filters": {"ass": False, "xfade": False},
    }
    if not binary:
        return info
    try:
        proc = run_command([binary, "-hide_banner", "-version"], timeout=15)
        if proc.returncode == 0:
            info["available"] = True
            first = proc.stdout.splitlines()[0] if proc.stdout else ""
            match = re.search(r"ffmpeg version (\S+)", first)
            info["version"] = match.group(1) if match else first.strip()
        enc = run_command([binary, "-hide_banner", "-encoders"], timeout=15)
        if enc.returncode == 0:
            info["encoders"]["h264_nvenc"] = "h264_nvenc" in enc.stdout
            info["encoders"]["libx264"] = "libx264" in enc.stdout
        filt = run_command([binary, "-hide_banner", "-filters"], timeout=15)
        if filt.returncode == 0:
            info["filters"]["ass"] = bool(re.search(r"\bass\b", filt.stdout))
            info["filters"]["xfade"] = "xfade" in filt.stdout
    except Exception:
        pass
    return info


def _detect_ffprobe(binary: str | None, ffmpeg: dict[str, Any] | None = None) -> dict[str, Any]:
    if not binary:
        # With imageio-ffmpeg only, probe_media falls back to `ffmpeg -i`.
        if ffmpeg and ffmpeg.get("available") and ffmpeg.get("version"):
            return {
                "available": True,
                "path": ffmpeg.get("path"),
                "version": f"via FFmpeg ({ffmpeg['version']})",
                "fallback": True,
            }
        return {"available": False, "path": None, "version": None}
    try:
        proc = run_command([binary, "-hide_banner", "-version"], timeout=15)
        if proc.returncode == 0:
            first = proc.stdout.splitlines()[0] if proc.stdout else ""
            match = re.search(r"ffprobe version (\S+)", first)
            return {
                "available": True,
                "path": binary,
                "version": match.group(1) if match else first.strip(),
            }
    except Exception:
        pass
    return {"available": False, "path": binary, "version": None}


def _detect_ytdlp(binary: str | None) -> dict[str, Any]:
    version = ytdlp_version()
    return {
        "available": version is not None,
        "path": binary,
        "version": version,
        "runner": binary or "python -m yt_dlp",
    }


def resolve_effective(hardware: dict[str, Any], config: AppConfig) -> dict[str, Any]:
    """Translate hardware + config into concrete runtime choices."""
    gpu_available = bool(hardware["cuda"]["available"])
    nvenc_available = bool(hardware["ffmpeg"]["encoders"].get("h264_nvenc")) and gpu_available
    mode = config.hardware_mode

    if mode == "cpu":
        use_gpu = False
    elif mode == "cuda":
        use_gpu = gpu_available
    else:  # auto
        use_gpu = gpu_available

    whisper_device = "cuda" if use_gpu else "cpu"
    whisper_compute = "float16" if use_gpu else "int8"
    video_encoder = "h264_nvenc" if (use_gpu and nvenc_available) else "libx264"
    if video_encoder == "h264_nvenc":
        preset = _X264_PRESET_MAP.get(config.encoder_preset, "p4")
    else:
        preset = config.encoder_preset

    return {
        "mode": mode,
        "use_gpu": use_gpu,
        "gpu_requested": mode == "cuda",
        "gpu_unavailable": mode == "cuda" and not gpu_available,
        "nvenc_unavailable": mode == "cuda" and gpu_available and not nvenc_available,
        "whisper_device": whisper_device,
        "whisper_compute_type": whisper_compute,
        "video_encoder": video_encoder,
        "encoder_preset": preset,
        "encoder_quality": config.encoder_quality,
    }


def _collect(config: AppConfig) -> dict[str, Any]:
    ffmpeg_bin = find_binary("ffmpeg")
    ffprobe_bin = find_binary("ffprobe")
    ytdlp_bin = find_binary("yt-dlp")

    ffmpeg = _detect_ffmpeg(ffmpeg_bin)
    ffprobe = _detect_ffprobe(ffprobe_bin, ffmpeg)
    ytdlp = _detect_ytdlp(ytdlp_bin)
    cuda = _detect_gpu()
    cuda["nvenc_available"] = bool(cuda["available"] and ffmpeg["encoders"].get("h264_nvenc"))

    hardware: dict[str, Any] = {
        "ffmpeg": ffmpeg,
        "ffprobe": ffprobe,
        "ytdlp": ytdlp,
        "cuda": cuda,
        "platform": {
            "os": os.name,
            "system": os.uname().sysname if hasattr(os, "uname") else "Windows",
        },
    }
    hardware["effective"] = resolve_effective(hardware, config)
    return hardware


def detect_hardware(force: bool = False) -> dict[str, Any]:
    """Return cached hardware status merged with the *current* config."""
    config = load_config()
    now = time.time()
    with _cache_lock:
        if force or _cache["value"] is None or now - _cache["at"] > _CACHE_TTL:
            _cache["value"] = _collect(config)
            _cache["at"] = now
        value = _cache["value"]
    # Re-resolve effective settings every call so config changes apply instantly.
    result = dict(value)
    result["effective"] = resolve_effective(result, config)
    return result


def hardware_payload() -> dict[str, Any]:
    """Payload for ``GET /api/system/hardware``."""
    config = load_config()
    hardware = detect_hardware()
    return {
        "hardware": hardware,
        "config": config.model_dump(),
        "ready": bool(hardware["ffmpeg"]["available"] and hardware["ffmpeg"]["encoders"].get("libx264")),
    }
