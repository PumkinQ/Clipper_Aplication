"""FFmpeg / FFprobe helpers shared by every media service."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

from config import BACKEND_DIR, CONFIG_PATH, load_config


class MediaToolError(RuntimeError):
    """Raised when a media tool is missing or exits with a non-zero code."""


_PATH_CACHE_LOCK = threading.Lock()
_PATH_CACHE: dict[str, Any] = {"at": 0.0, "dirs": []}
_PATH_CACHE_TTL = 10.0
_IMAGEIO_LOCK = threading.Lock()

_TOOL_KEYS = {
    "ffmpeg": ("FFMPEG_PATH", "ffmpeg_path"),
    "ffprobe": ("FFPROBE_PATH", "ffprobe_path"),
    "yt-dlp": ("YTDLP_PATH", "ytdlp_path"),
    "ytdlp": ("YTDLP_PATH", "ytdlp_path"),
}


def _expand(path_value: str) -> str:
    """Expand ~ and Windows %VAR% references in a user-supplied path."""
    text = (path_value or "").strip().strip('"')
    if not text:
        return ""
    text = os.path.expandvars(text)
    try:
        return str(Path(text).expanduser())
    except (OSError, ValueError):
        return text


def _windows_registry_path_entries() -> list[str]:
    """Read the Machine + User Path values directly from the Windows registry.

    Electron/VBS launchers (and some schedulers) can start with a reduced
    ``process.env.PATH``; reading both registry hives guarantees that ordinary
    FFmpeg/ffprobe installs are still discoverable by the Python backend.
    """
    if os.name != "nt":
        return []
    try:
        import winreg  # type: ignore
    except Exception:
        return []
    entries: list[str] = []
    try:
        hklm = winreg.HKEY_LOCAL_MACHINE
        hkcu = winreg.HKEY_CURRENT_USER
    except Exception:
        return []
    locations = [
        (hklm, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
        (hkcu, r"Environment"),
    ]
    for root, subkey in locations:
        try:
            with winreg.OpenKey(root, subkey) as key:
                value, _kind = winreg.QueryValueEx(key, "Path")
                if isinstance(value, str) and value.strip():
                    for part in value.split(";"):
                        part = _expand(part)
                        if part and os.path.isdir(part):
                            entries.append(part)
        except Exception:
            continue
    return entries


def _search_path_dirs() -> list[str]:
    """Directory list used for binary lookup (process PATH + Windows registry)."""
    now = time.time()
    with _PATH_CACHE_LOCK:
        if now - float(_PATH_CACHE["at"]) < _PATH_CACHE_TTL and _PATH_CACHE["dirs"]:
            return list(_PATH_CACHE["dirs"])
    raw_parts: list[str] = []
    env_path = os.environ.get("PATH") or os.environ.get("Path") or ""
    raw_parts.extend(env_path.split(os.pathsep))
    raw_parts.extend(_windows_registry_path_entries())
    dirs: list[str] = []
    seen: set[str] = set()
    for part in raw_parts:
        part = _expand(part)
        if not part:
            continue
        key = part.lower() if os.name == "nt" else part
        if key in seen:
            continue
        seen.add(key)
        dirs.append(part)
    with _PATH_CACHE_LOCK:
        _PATH_CACHE["at"] = now
        _PATH_CACHE["dirs"] = dirs
    return dirs


def _which_in_dirs(name: str, exe: str) -> str | None:
    """Search explicit directories (case-insensitive on Windows)."""
    for directory in _search_path_dirs():
        try:
            candidate = Path(directory) / exe
        except (OSError, ValueError):
            continue
        if os.name == "nt":
            try:
                if candidate.is_file():
                    return str(candidate)
            except OSError:
                continue
        else:
            if candidate.is_file():
                return str(candidate)
    # Fallback: shutil.which with the merged PATH for PATHEXT handling on Windows.
    merged = os.pathsep.join(_search_path_dirs())
    try:
        found = shutil.which(name, path=merged)
    except Exception:
        found = None
    if found:
        return found
    return None


def _imageio_ffmpeg_binary() -> str | None:
    """Return the FFmpeg executable bundled with ``imageio-ffmpeg`` if installed."""
    try:
        import imageio_ffmpeg  # type: ignore

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe and Path(exe).is_file():
            return str(Path(exe))
    except Exception:
        return None
    return None


def _stable_imageio_ffmpeg(binary: str, exe: str) -> str | None:
    """Expose imageio's versioned FFmpeg as a standard ``ffmpeg(.exe)`` name.

    ``imageio-ffmpeg`` ships binaries such as ``ffmpeg-win-x86_64-v7.1.exe``.
    yt-dlp looks for a file literally named ``ffmpeg``/``ffmpeg.exe`` inside a
    ``ffmpeg_location`` directory, so hard-link (or copy) it once into the
    writable data ``bin`` folder and return that stable path.
    """
    source = Path(binary)
    if source.name.lower() == exe.lower():
        return str(source)
    bin_dir = CONFIG_PATH.parent / "bin"
    target = bin_dir / exe
    if not target.is_file():
        with _IMAGEIO_LOCK:
            try:
                if not target.is_file():
                    bin_dir.mkdir(parents=True, exist_ok=True)
                    tmp = bin_dir / f"{exe}.tmp"
                    if tmp.exists():
                        try:
                            tmp.unlink()
                        except OSError:
                            pass
                    try:
                        os.link(source, tmp)
                    except OSError:
                        shutil.copy2(source, tmp)
                    os.replace(tmp, target)
            except OSError:
                # Keep using imageio's versioned path when hard-link/copy fails.
                return str(source)
    try:
        if target.is_file() and target.stat().st_size == source.stat().st_size:
            return str(target)
    except OSError:
        pass
    return str(target) if target.is_file() else str(source)


def _resolve_supplied_path(candidate: str, exe: str) -> str | None:
    """Resolve an env/config value that may point to an executable or a directory."""
    expanded = _expand(candidate)
    if not expanded:
        return None
    path = Path(expanded)
    try:
        if path.is_dir():
            for name in (exe, exe.replace(".exe", "")):
                nested = path / name
                if nested.is_file():
                    return str(nested)
            return None
        if path.is_file():
            return str(path)
    except OSError:
        return None
    return None


def _candidate_paths(name: str, exe: str) -> list[str]:
    """Well-known install locations (mostly useful on Windows)."""
    candidates: list[str] = []

    env_key, config_key = _TOOL_KEYS.get(name, (f"{name.upper().replace('-', '')}_PATH", f"{name.replace('-', '')}_path"))
    env_value = os.environ.get(env_key) or os.environ.get(env_key.lower())
    if env_value:
        resolved = _resolve_supplied_path(env_value, exe)
        if resolved:
            candidates.append(resolved)

    config = load_config()
    configured = getattr(config, config_key, "") if config_key else ""
    if configured:
        resolved = _resolve_supplied_path(configured, exe)
        if resolved:
            candidates.append(resolved)

    local_app_data = os.environ.get("LOCALAPPDATA", "")
    home = str(Path.home())
    program_data = os.environ.get("ProgramData", r"C:\ProgramData")
    winget_packages = os.path.join(local_app_data, "Microsoft", "WinGet", "Packages")
    candidates.extend(
        [
            os.path.join(BACKEND_DIR, "bin", exe),
            os.path.join(BACKEND_DIR, "bin", name),
            os.path.join(str(CONFIG_PATH.parent), "bin", exe),
            os.path.join(str(CONFIG_PATH.parent), "bin", name),
            os.path.join(local_app_data, "Microsoft", "WinGet", "Links", exe),
            os.path.join(home, "scoop", "shims", exe),
            os.path.join(local_app_data, "Programs", "ffmpeg", "bin", exe),
            os.path.join(program_data, "chocolatey", "bin", exe),
            rf"C:\ffmpeg\bin\{exe}",
            rf"C:\Program Files\ffmpeg\bin\{exe}",
            f"/usr/bin/{name}",
            f"/usr/local/bin/{name}",
            f"/opt/homebrew/bin/{name}",
        ]
    )
    # Winget Gyan.FFmpeg stores binaries under Packages\<id>\...\bin.
    try:
        if winget_packages and os.path.isdir(winget_packages):
            for root, dirs, files in os.walk(winget_packages):
                depth = root[len(winget_packages) :].count(os.sep)
                if depth > 5:
                    dirs[:] = []
                    continue
                if exe in files:
                    candidates.append(os.path.join(root, exe))
                    break
    except OSError:
        pass
    return [c for c in candidates if c]


def find_binary(name: str) -> str | None:
    """Locate ffmpeg/ffprobe/yt-dlp from explicit paths, PATH or common installs.

    Search order:
    1. ``<TOOL>_PATH`` environment variable / ``config.json`` override
    2. bundled & common install folders (``backend/bin``, WinGet, Scoop, Chocolatey, ``C:\\ffmpeg\\bin``, ...)
    3. merged PATH (process PATH + Windows Machine/User registry PATH)
    4. ``imageio-ffmpeg`` fallback (plus a sibling ffprobe when present)
    """
    exe = f"{name}.exe" if os.name == "nt" else name
    for candidate in _candidate_paths(name, exe):
        path = Path(candidate)
        try:
            if path.is_file():
                return str(path)
        except OSError:
            continue

    found = _which_in_dirs(name, exe)
    if found:
        return found

    # If ffmpeg was found through an env/config directory that also contains
    # ffprobe, our candidate/which pass already covered it. For ffprobe, also
    # check next to a resolved ffmpeg (covers custom installs / imageio dirs).
    if name == "ffprobe":
        ffmpeg = find_binary("ffmpeg")
        if ffmpeg:
            sibling = Path(ffmpeg).with_name(exe)
            try:
                if sibling.is_file():
                    return str(sibling)
            except OSError:
                pass

    if name == "ffmpeg":
        bundled = _imageio_ffmpeg_binary()
        if bundled:
            return _stable_imageio_ffmpeg(bundled, exe)

    return None


def ffmpeg_location_dir() -> str | None:
    """Directory containing the resolved ffmpeg (or ffprobe) executable."""
    for name in ("ffmpeg", "ffprobe"):
        path = find_binary(name)
        if path:
            return str(Path(path).parent)
    return None


def require_ffmpeg_dir() -> str:
    """Return the directory passed to yt-dlp's ``ffmpeg_location`` option."""
    directory = ffmpeg_location_dir()
    if not directory:
        raise MediaToolError(
            "ffmpeg was not found. Install FFmpeg and make sure 'ffmpeg' is on PATH, "
            "or set FFMPEG_PATH / backend settings. You can also drop ffmpeg.exe and "
            "ffprobe.exe into backend/bin or install the imageio-ffmpeg Python package."
        )
    return directory


def require_binary(name: str) -> str:
    path = find_binary(name)
    if not path:
        raise MediaToolError(
            f"{name} was not found. Install FFmpeg and make sure '{name}' is on PATH, "
            f"or set the {name.upper().replace('-', '')}_PATH environment variable / backend settings. "
            "Common folders (WinGet, Scoop, Chocolatey, C:\\ffmpeg\\bin, backend/bin) "
            "and the imageio-ffmpeg fallback are checked automatically."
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


def _ffmpeg_probe_json(path: str | Path) -> dict[str, Any]:
    """Best-effort ffprobe-compatible JSON built from ``ffmpeg -i`` output.

    Used when ``imageio-ffmpeg`` supplies FFmpeg but no ``ffprobe`` binary is
    installed.  FFmpeg prints duration, codec, resolution and frame rate on
    stderr while probing an input, which is enough for ``probe_media``.
    """
    ffmpeg = get_ffmpeg()
    proc = run_command([ffmpeg, "-hide_banner", "-i", str(path)], timeout=120)
    text = f"{proc.stderr}\n{proc.stdout}"
    if "Input #" not in text:
        raise MediaToolError(f"FFmpeg could not probe {path}: {_tail(text)}")

    fmt: dict[str, Any] = {"format_name": None, "duration": None, "bit_rate": None}
    streams: list[dict[str, Any]] = []

    input_match = re.search(r"Input #\d+,\s*(.+?),\s*from\s+'", text)
    if input_match:
        fmt["format_name"] = input_match.group(1).strip()
    duration_match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
    if duration_match:
        hours, minutes, seconds = duration_match.groups()
        fmt["duration"] = str(int(hours) * 3600 + int(minutes) * 60 + float(seconds))
    bitrate_match = re.search(r"Duration:[^\n]*?bitrate:\s*(\d+)\s*kb/s", text)
    if bitrate_match:
        fmt["bit_rate"] = str(int(bitrate_match.group(1)) * 1000)
    try:
        fmt["size"] = str(os.path.getsize(path))
    except OSError:
        fmt["size"] = None

    rotation_match = re.search(r"\brotate\s*:\s*(-?\d+)", text)
    if not rotation_match:
        rotation_match = re.search(r"rotation of\s+(-?\d+(?:\.\d+)?)\s+degrees", text)

    stream_re = re.compile(
        r"Stream #\d+:(\d+)(?:\[[0-9a-fx]+\])?(?:\([a-z0-9_]+\))?:\s*"
        r"(Video|Audio|Subtitle|Data|Attachment):\s*([^\n]+)",
        re.IGNORECASE,
    )
    for match in stream_re.finditer(text):
        kind = match.group(2).lower()
        rest = match.group(3)
        codec_match = re.match(r"([A-Za-z0-9_]+)", rest.strip())
        stream: dict[str, Any] = {
            "index": int(match.group(1)),
            "codec_type": kind,
            "codec_name": codec_match.group(1) if codec_match else None,
        }
        if kind == "video":
            size_match = re.search(r"(?<![0-9A-Za-z])(\d{2,})x(\d{2,})(?![0-9A-Za-z])", rest)
            if size_match:
                stream["width"] = int(size_match.group(1))
                stream["height"] = int(size_match.group(2))
            fps_match = re.search(r"(\d+(?:\.\d+)?)\s*fps", rest) or re.search(
                r"(\d+(?:\.\d+)?)\s*tbr", rest
            )
            if fps_match:
                fps = fps_match.group(1)
                stream["avg_frame_rate"] = fps
                stream["r_frame_rate"] = fps
            if rotation_match:
                stream["tags"] = {"rotate": rotation_match.group(1)}
        streams.append(stream)

    return {"format": fmt, "streams": streams}


def ffprobe_json(path: str | Path) -> dict[str, Any]:
    """Return raw ffprobe JSON for a media file (FFmpeg fallback when needed)."""
    ffprobe = find_binary("ffprobe")
    if not ffprobe:
        return _ffmpeg_probe_json(path)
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
    audio_filters: str | None = None,
) -> Path:
    """Decode any media file (or a time slice of it) to mono 16-bit PCM WAV for analysis.

    ``audio_filters`` is an optional FFmpeg audio filter graph (for example
    ``highpass=f=80,lowpass=f=8000,loudnorm``) applied while decoding speech.
    """
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    tmp = destination.with_suffix(".tmp.wav")
    args: list[str] = []
    if start is not None and start > 0:
        args += ["-ss", f"{float(start):.3f}"]
    args += ["-i", str(source)]
    if clip_duration is not None and clip_duration > 0:
        args += ["-t", f"{float(clip_duration):.3f}"]
    if audio_filters:
        args += ["-af", audio_filters]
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
