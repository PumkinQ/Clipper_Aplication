"""FFmpeg / FFprobe helpers shared by every media service."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

from config import load_config


class MediaToolError(RuntimeError):
    """Raised when a media tool is missing or exits with a non-zero code."""


def _candidate_paths(name: str) -> list[str]:
    """Well-known install locations (mostly useful on Windows)."""
    exe = f"{name}.exe" if os.name == "nt" else name
    candidates: list[str] = []

    env_value = os.environ.get(f"{name.upper()}_PATH")
    if env_value:
        candidates.append(env_value)

    config = load_config()
    configured = getattr(config, f"{name}_path", "")
    if configured:
        candidates.append(configured)

    local_app_data = os.environ.get("LOCALAPPDATA", "")
    home = str(Path.home())
    candidates.extend(
        [
            os.path.join(local_app_data, "Microsoft", "WinGet", "Links", exe),
            os.path.join(home, "scoop", "shims", exe),
            os.path.join(local_app_data, "Programs", "ffmpeg", "bin", exe),
            rf"C:\ffmpeg\bin\{exe}",
            rf"C:\Program Files\ffmpeg\bin\{exe}",
            f"/usr/bin/{name}",
            f"/usr/local/bin/{name}",
            f"/opt/homebrew/bin/{name}",
        ]
    )
    return [c for c in candidates if c]


def find_binary(name: str) -> str | None:
    """Locate ffmpeg/ffprobe from env, config, PATH or common install dirs."""
    which = shutil.which(name)
    if which:
        return which
    for candidate in _candidate_paths(name):
        path = Path(candidate).expanduser()
        if path.is_file():
            return str(path)
    return None


def require_binary(name: str) -> str:
    path = find_binary(name)
    if not path:
        raise MediaToolError(
            f"{name} was not found. Install FFmpeg and make sure '{name}' is on PATH, "
            f"or set the {name.upper()}_PATH environment variable / backend settings."
        )
    return path


def get_ffmpeg() -> str:
    return require_binary("ffmpeg")


def get_ffprobe() -> str:
    return require_binary("ffprobe")


def run_command(
    cmd: Sequence[str],
    *,
    cwd: str | Path | None = None,
    timeout: float | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run a command without showing a console window on Windows."""
    creationflags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
    try:
        return subprocess.run(
            list(cmd),
            cwd=str(cwd) if cwd else None,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=creationflags,
            check=False,
        )
    except FileNotFoundError as exc:
        raise MediaToolError(f"Executable not found: {cmd[0]}") from exc
    except subprocess.TimeoutExpired as exc:
        raise MediaToolError(f"Command timed out after {timeout}s: {cmd[0]}") from exc


def _tail(text: str, limit: int = 1200) -> str:
    text = (text or "").strip()
    return text[-limit:]


def ffprobe_json(path: str | Path) -> dict[str, Any]:
    """Return raw ffprobe JSON for a media file."""
    ffprobe = get_ffprobe()
    proc = run_command(
        [
            ffprobe,
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ],
        timeout=120,
    )
    if proc.returncode != 0:
        raise MediaToolError(f"ffprobe failed for {path}: {_tail(proc.stderr)}")
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise MediaToolError(f"ffprobe returned invalid JSON for {path}") from exc


def _parse_fps(value: str | None) -> float:
    if not value or value in {"0/0", "N/A"}:
        return 0.0
    if "/" in value:
        num, den = value.split("/", 1)
        try:
            den_f = float(den)
            return round(float(num) / den_f, 3) if den_f else 0.0
        except ValueError:
            return 0.0
    try:
        return round(float(value), 3)
    except ValueError:
        return 0.0


def probe_media(path: str | Path) -> dict[str, Any]:
    """Normalized media information used across the backend."""
    raw = ffprobe_json(path)
    fmt = raw.get("format") or {}
    streams = raw.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)

    duration = 0.0
    for candidate in (fmt.get("duration"), (video or {}).get("duration"), (audio or {}).get("duration")):
        try:
            if candidate is not None and float(candidate) > 0:
                duration = float(candidate)
                break
        except (TypeError, ValueError):
            continue

    width = int(video.get("width") or 0) if video else 0
    height = int(video.get("height") or 0) if video else 0
    # Respect rotation metadata for phone recordings.
    if video:
        rotation = 0
        try:
            rotation = int(float((video.get("tags") or {}).get("rotate", 0)))
        except (TypeError, ValueError):
            rotation = 0
        for side_data in video.get("side_data_list") or []:
            if "rotation" in side_data:
                try:
                    rotation = int(float(side_data["rotation"]))
                except (TypeError, ValueError):
                    pass
        if abs(rotation) % 180 == 90:
            width, height = height, width

    size = 0
    try:
        size = int(fmt.get("size") or os.path.getsize(path))
    except (TypeError, ValueError, OSError):
        size = 0

    return {
        "duration": round(duration, 3),
        "width": width,
        "height": height,
        "fps": _parse_fps((video or {}).get("avg_frame_rate") or (video or {}).get("r_frame_rate")),
        "has_video": video is not None,
        "has_audio": audio is not None,
        "video_codec": (video or {}).get("codec_name"),
        "audio_codec": (audio or {}).get("codec_name"),
        "bit_rate": int(fmt.get("bit_rate") or 0) if str(fmt.get("bit_rate") or "0").isdigit() else 0,
        "size": size,
        "format": fmt.get("format_name"),
    }


def run_ffmpeg_with_progress(
    args: Sequence[str],
    *,
    total_duration: float | None = None,
    on_progress: Callable[[float, str], None] | None = None,
    cwd: str | Path | None = None,
    timeout: float | None = None,
) -> None:
    """Run FFmpeg with ``-progress pipe:1`` and report fractional progress (0..1).

    ``args`` are the FFmpeg arguments *without* the leading executable. The
    function inserts ``-progress pipe:1 -nostats`` before the output arguments
    only when the caller did not already pass them.
    """
    ffmpeg = get_ffmpeg()
    cmd = [ffmpeg, "-hide_banner", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats", *args]
    creationflags = 0x08000000 if os.name == "nt" else 0
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd) if cwd else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=creationflags,
    )
    stderr_lines: list[str] = []

    def _read_stderr() -> None:
        assert proc.stderr is not None
        for line in proc.stderr:
            stderr_lines.append(line)
            if len(stderr_lines) > 80:
                del stderr_lines[:20]

    import threading

    reader = threading.Thread(target=_read_stderr, daemon=True)
    reader.start()

    assert proc.stdout is not None
    out_time_us = 0
    for raw_line in proc.stdout:
        line = raw_line.strip()
        if line.startswith("out_time_us=") or line.startswith("out_time_ms="):
            try:
                # Both keys are microseconds in FFmpeg's progress protocol.
                out_time_us = max(out_time_us, int(line.split("=", 1)[1]))
            except ValueError:
                pass
        elif line.startswith("progress="):
            if on_progress and total_duration and total_duration > 0:
                fraction = min(1.0, max(0.0, (out_time_us / 1_000_000) / total_duration))
                on_progress(fraction, "")

    try:
        returncode = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise MediaToolError("FFmpeg command timed out")
    finally:
        reader.join(timeout=2)

    if returncode != 0:
        raise MediaToolError(f"FFmpeg failed: {_tail(''.join(stderr_lines))}")
    if on_progress:
        on_progress(1.0, "")


def extract_analysis_audio(
    source: str | Path,
    destination: str | Path,
    *,
    sample_rate: int = 16000,
    on_progress: Callable[[float, str], None] | None = None,
    duration: float | None = None,
    start: float | None = None,
    clip_duration: float | None = None,
) -> Path:
    """Decode any media file (or a time slice of it) to mono 16-bit PCM WAV for analysis."""
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp = destination.with_suffix(".tmp.wav")
    args: list[str] = []
    if start is not None and start > 0:
        args += ["-ss", f"{float(start):.3f}"]
    args += ["-i", str(source)]
    if clip_duration is not None and clip_duration > 0:
        args += ["-t", f"{float(clip_duration):.3f}"]
    args += [
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "-c:a",
        "pcm_s16le",
        str(tmp),
    ]
    try:
        run_ffmpeg_with_progress(
            args,
            total_duration=clip_duration if clip_duration else duration,
            on_progress=on_progress,
            timeout=1800,
        )
        os.replace(tmp, destination)
    except Exception:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        raise
    return destination


def generate_thumbnail(source: str | Path, destination: str | Path, at: float = 1.0) -> bool:
    """Grab a JPEG poster frame. Returns False on failure (non fatal)."""
    destination = Path(destination)
    try:
        duration = probe_media(source).get("duration") or 0
        seek = min(max(at, 0), max(duration - 0.5, 0))
        args = [
            "-ss",
            f"{seek:.3f}",
            "-i",
            str(source),
            "-frames:v",
            "1",
            "-vf",
            "scale=640:-2",
            "-q:v",
            "4",
            str(destination),
        ]
        proc = run_command([get_ffmpeg(), "-hide_banner", "-y", "-loglevel", "error", *args], timeout=120)
        return proc.returncode == 0 and destination.exists()
    except Exception:
        return False


def parse_ffmpeg_time(value: str) -> float:
    """Parse ``HH:MM:SS.mmm`` used by ffmpeg progress/status output."""
    match = re.match(r"(\d+):(\d+):(\d+(?:\.\d+)?)", value.strip())
    if not match:
        return 0.0
    hours, minutes, seconds = match.groups()
    return int(hours) * 3600 + int(minutes) * 60 + float(seconds)


def escape_filter_path(path: str | Path) -> str:
    """Escape a path for use inside an FFmpeg filter graph argument."""
    text = str(path).replace("\\", "/")
    return text.replace(":", "\\:").replace("'", "\\'")


def which_all(names: Iterable[str]) -> dict[str, str | None]:
    return {name: shutil.which(name) for name in names}


def python_module_available(module: str) -> bool:
    import importlib.util

    return importlib.util.find_spec(module) is not None


def ytdlp_version() -> str | None:
    """Return the installed yt-dlp version (binary or Python module)."""
    try:
        from importlib.metadata import version

        return version("yt-dlp")
    except Exception:
        pass
    binary = find_binary("yt-dlp")
    if binary:
        proc = run_command([binary, "--version"], timeout=30)
        if proc.returncode == 0:
            return proc.stdout.strip()
    return None


def ytdlp_command_prefix() -> list[str]:
    """Command prefix for invoking yt-dlp (binary first, then python module)."""
    binary = find_binary("yt-dlp")
    if binary:
        return [binary]
    return [sys.executable, "-m", "yt_dlp"]
