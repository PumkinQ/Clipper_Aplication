"""yt-dlp wrapper: metadata, heatmap extraction and media downloads."""
from __future__ import annotations

import json
import os
import re
import shutil
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

from services.media import MediaToolError, ffmpeg_location_dir, require_ffmpeg_dir

ProgressCallback = Callable[[float, str], None]

_YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
}
_YOUTU_BE_HOSTS = {"youtu.be", "www.youtu.be"}
_MUSIC_URL_HOSTS = {
    "music.youtube.com",
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "youtu.be",
    "www.youtu.be",
}
_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,}$")


class DownloadError(RuntimeError):
    """User-presentable download error."""


def validate_url(url: str) -> str:
    url = (url or "").strip()
    if not re.match(r"^https?://", url, re.IGNORECASE):
        raise DownloadError("Please enter a valid http(s) URL.")
    return url


def normalize_video_url(url: str) -> str:
    """Normalize YouTube share/live URLs to a canonical watch URL.

    ``youtube.com/live/<id>``, ``youtube.com/shorts/<id>``, ``youtu.be/<id>``
    and ``/embed/<id>`` all point at the same video, but yt-dlp and YouTube
    behave more consistently when they are expressed as
    ``https://www.youtube.com/watch?v=<id>`` (especially for finished
    livestream replays, which YouTube can otherwise try to treat as live).
    Non-YouTube URLs are returned unchanged.
    """
    url = validate_url(url)
    try:
        parsed = urlsplit(url)
    except ValueError:
        return url
    host = (parsed.hostname or "").lower()
    parts = [part for part in parsed.path.split("/") if part]
    video_id: str | None = None
    if host in _YOUTU_BE_HOSTS and parts:
        video_id = parts[0]
    elif host in _YOUTUBE_HOSTS:
        if len(parts) >= 2 and parts[0].lower() in {"live", "shorts", "embed", "v"}:
            video_id = parts[1]
        elif len(parts) == 1 and parts[0].lower() == "live":
            video_id = None
    if not video_id or not _VIDEO_ID_RE.match(video_id):
        return url
    query = parse_qs(parsed.query)
    time_value = (query.get("t") or query.get("start") or [""])[0]
    canonical = f"https://www.youtube.com/watch?v={video_id}"
    if time_value and re.match(r"^\d+(\.\d+)?s?$", time_value):
        canonical += f"&t={time_value}"
    return canonical


def youtube_video_id(url: str) -> str | None:
    """Return the YouTube video id from watch / youtu.be / shorts / live URLs."""
    try:
        parsed = urlsplit((url or "").strip())
    except ValueError:
        return None
    host = (parsed.hostname or "").lower()
    parts = [part for part in parsed.path.split("/") if part]
    video_id: str | None = None
    if host in _YOUTU_BE_HOSTS and parts:
        video_id = parts[0]
    elif host in _YOUTUBE_HOSTS:
        if len(parts) >= 2 and parts[0].lower() in {"live", "shorts", "embed", "v"}:
            video_id = parts[1]
        else:
            query = parse_qs(parsed.query)
            video_id = (query.get("v") or [None])[0]
    if video_id and _VIDEO_ID_RE.match(video_id):
        return video_id
    return None


def normalize_music_url(url: str) -> str:
    """Normalize a YouTube / YouTube Music track URL to a single-video watch URL.

    Accepts ``music.youtube.com/watch?v=...``, ``youtube.com/watch?v=...`` and
    ``youtu.be/<id>`` (with or without scheme). All playlist / radio query
    parameters (``list``, ``index``, ``start_radio``, ...) are dropped so
    yt-dlp (``--no-playlist``) downloads only the one track, never a playlist.
    """
    raw = (url or "").strip().strip('"').strip("'")
    if not raw:
        raise DownloadError("Paste a YouTube or YouTube Music URL.")
    if not re.match(r"^https?://", raw, re.IGNORECASE):
        if re.match(
            r"^(?:music\.youtube\.com|(?:www\.|m\.)?youtube\.com|(?:www\.)?youtu\.be)/",
            raw,
            re.IGNORECASE,
        ):
            raw = f"https://{raw}"
    raw = validate_url(raw)
    try:
        parsed = urlsplit(raw)
    except ValueError as exc:
        raise DownloadError("Please enter a valid YouTube or YouTube Music URL.") from exc
    host = (parsed.hostname or "").lower()
    if host not in _MUSIC_URL_HOSTS:
        raise DownloadError(
            "Please paste a YouTube or YouTube Music URL "
            "(music.youtube.com, youtube.com or youtu.be)."
        )
    video_id = youtube_video_id(raw)
    if not video_id:
        if "list=" in parsed.query.lower() or "/playlist" in parsed.path.lower():
            raise DownloadError(
                "Playlist-only links are not supported. Open the song and paste its "
                "single-track YouTube / YouTube Music URL."
            )
        raise DownloadError("That URL does not point to a single YouTube / YouTube Music track.")
    return f"https://www.youtube.com/watch?v={video_id}"


def _ydl_base_options(*, require_ffmpeg: bool = True) -> dict[str, Any]:
    """Base yt-dlp options with an explicit ``ffmpeg_location``.

    Every download command needs FFmpeg (merging streams, cutting sections and
    forcing keyframes at section boundaries), so a resolved FFmpeg directory is
    passed explicitly instead of relying on yt-dlp's PATH lookup.
    """
    try:
        ffmpeg_dir = require_ffmpeg_dir() if require_ffmpeg else ffmpeg_location_dir()
    except MediaToolError as exc:
        raise DownloadError(str(exc)) from exc
    options: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "retries": 5,
        "fragment_retries": 5,
        "socket_timeout": 30,
        "consoletitle": False,
        "color": "no_color",
    }
    if ffmpeg_dir:
        options["ffmpeg_location"] = ffmpeg_dir
    return options


def _ffmpeg_location() -> str:
    """Resolved FFmpeg folder, raising a user-facing DownloadError when missing."""
    try:
        return require_ffmpeg_dir()
    except MediaToolError as exc:
        raise DownloadError(str(exc)) from exc


class _SilentLogger:
    def debug(self, msg: str) -> None:  # noqa: D401
        pass

    def info(self, msg: str) -> None:
        pass

    def warning(self, msg: str) -> None:
        pass

    def error(self, msg: str) -> None:
        pass


def _import_ytdlp():
    try:
        import yt_dlp  # type: ignore

        return yt_dlp
    except ImportError as exc:  # pragma: no cover - dependency guard
        raise DownloadError(
            "yt-dlp is not installed. Run 'pip install -r backend/requirements.txt'."
        ) from exc


@contextmanager
def _ffmpeg_api_context(ffmpeg_dir: str | None):
    """Expose the resolved FFmpeg folder to yt-dlp's Python API.

    ``ffmpeg_location`` in ``YoutubeDL`` options covers post-processors, but
    yt-dlp's partial-download check calls ``FFmpegFD.available()``, which reads
    the CLI context variable (set by ``parse_options`` only).  Without this,
    ``download_ranges`` fails with "ffmpeg is not installed" even when FFmpeg
    is resolved explicitly.
    """
    if not ffmpeg_dir:
        yield
        return
    try:
        from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor  # type: ignore
    except Exception:  # pragma: no cover - depends on yt-dlp internals
        yield
        return
    token = FFmpegPostProcessor._ffmpeg_location.set(ffmpeg_dir)
    try:
        yield
    finally:
        FFmpegPostProcessor._ffmpeg_location.reset(token)


def normalize_heatmap(raw: Any) -> list[dict[str, float]]:
    """Normalize yt-dlp's heatmap entries to ``{start_time, end_time, value}`` (value 0..1)."""
    if not isinstance(raw, list):
        return []
    cells: list[dict[str, float]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        try:
            start = float(entry.get("start_time"))
            end = float(entry.get("end_time", start))
            value = float(entry.get("value", 0.0))
        except (TypeError, ValueError):
            continue
        if end < start:
            start, end = end, start
        if end == start:
            end = start + 0.001
        cells.append(
            {
                "start_time": round(start, 3),
                "end_time": round(end, 3),
                "value": round(min(1.0, max(0.0, value)), 4),
            }
        )
    cells.sort(key=lambda c: c["start_time"])
    return cells


def _first_entry(info: dict[str, Any]) -> dict[str, Any]:
    """If yt-dlp returned a playlist, pick its first playable entry."""
    if info.get("entries"):
        for entry in info["entries"]:
            if entry:
                return _first_entry(entry)
    return info


def fetch_youtube_info(url: str) -> dict[str, Any]:
    """Fetch metadata + heatmap without downloading (safe for preview)."""
    url = normalize_video_url(url)
    yt_dlp = _import_ytdlp()
    options = _ydl_base_options()
    # Previews should fail quickly instead of retrying for minutes.
    options.update(
        {
            "skip_download": True,
            "logger": _SilentLogger(),
            "retries": 1,
            "fragment_retries": 1,
            "extractor_retries": 1,
            "socket_timeout": 15,
            "noplaylist": True,
        }
    )
    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            raw = ydl.extract_info(url, download=False)
    except Exception as exc:  # yt-dlp raises many exception types
        raise DownloadError(f"Could not read video info: {_short_error(exc)}") from exc
    if not raw:
        raise DownloadError("No video information returned for this URL.")
    info = _first_entry(raw)
    live_status = info.get("live_status")
    if info.get("is_live") or live_status in {"is_live", "is_upcoming"}:
        if live_status == "is_upcoming" or info.get("live_status") == "is_upcoming":
            raise DownloadError("This stream has not started yet. Preview works on finished videos or livestream replays.")
        raise DownloadError(
            "This URL is an active live stream. Stop the stream and use the finished replay/VOD URL instead."
        )
    duration = _safe_float(info.get("duration"))
    if duration <= 0:
        raise DownloadError(
            "Could not determine the video duration. Make sure this is a finished VOD or regular video."
        )
    return {
        "id": info.get("id"),
        "title": (info.get("title") or "YouTube video").strip(),
        "duration": duration,
        "thumbnail": info.get("thumbnail"),
        "uploader": info.get("uploader") or info.get("channel"),
        "webpage_url": info.get("webpage_url") or url,
        "extractor": info.get("extractor_key") or info.get("extractor"),
        "heatmap": normalize_heatmap(info.get("heatmap")),
        "view_count": info.get("view_count"),
        "upload_date": info.get("upload_date"),
    }


def _safe_float(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _short_error(exc: Exception) -> str:
    message = str(exc).replace("\n", " ").strip()
    message = re.sub(r"\x1b\[[0-9;]*m", "", message)
    message = re.sub(r"^ERROR:\s*", "", message, flags=re.IGNORECASE)
    lowered = message.lower()
    if "sign in to confirm" in lowered or "not a bot" in lowered:
        return "YouTube asked for sign-in verification (bot check). Try again later or use a local file."
    if "video unavailable" in lowered:
        return "Video unavailable (private, removed or region locked)."
    if "live event will begin" in lowered or "premieres in" in lowered:
        return "This stream has not started yet. Use a finished video or livestream replay."
    if "this live event" in lowered or "is live" in lowered or "live stream" in lowered:
        return "This is an active live stream. Use the finished replay/VOD URL instead."
    if "unsupported url" in lowered:
        return "Unsupported URL. Paste a YouTube video, Shorts or livestream replay link."
    return message[:400] or exc.__class__.__name__


def _progress_hook(callback: ProgressCallback | None) -> Callable[[dict[str, Any]], None]:
    def hook(data: dict[str, Any]) -> None:
        if not callback:
            return
        status = data.get("status")
        if status == "downloading":
            total = _safe_float(data.get("total_bytes") or data.get("total_bytes_estimate"))
            downloaded = _safe_float(data.get("downloaded_bytes"))
            speed = _safe_float(data.get("speed"))
            eta = _safe_float(data.get("eta"))
            if total > 0:
                fraction = min(1.0, downloaded / total)
            else:
                # Unknown totals: creep towards 0.95 based on downloaded size.
                fraction = min(0.95, 1.0 - 1.0 / (1.0 + downloaded / (50 * 1024 * 1024)))
            parts = ["Downloading"]
            if speed > 0:
                parts.append(f"{speed / (1024 * 1024):.1f} MB/s")
            if eta > 0:
                parts.append(f"ETA {int(eta // 60)}:{int(eta % 60):02d}")
            callback(fraction, " • ".join(parts))
        elif status == "finished":
            callback(1.0, "Download finished, processing media…")

    return hook


def _pick_downloaded_file(directory: Path, stem: str = "source") -> Path | None:
    candidates = [
        p
        for p in directory.glob(f"{stem}.*")
        if p.is_file() and p.suffix.lower() not in {".part", ".ytdl", ".json", ".tmp"}
    ]
    if not candidates:
        return None
    # Prefer mp4 (the merged container), then newest.
    candidates.sort(key=lambda p: (0 if p.suffix.lower() == ".mp4" else 1, -p.stat().st_mtime))
    return candidates[0]


def download_youtube_video(
    url: str,
    output_dir: str | Path,
    *,
    max_height: int = 1080,
    on_progress: ProgressCallback | None = None,
) -> Path:
    """Download a YouTube/livestream VOD as an mp4 (video + audio) into ``output_dir``."""
    url = normalize_video_url(url)
    yt_dlp = _import_ytdlp()
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    for stale in directory.glob("source.*"):
        if stale.suffix.lower() not in {".json"}:
            try:
                stale.unlink()
            except OSError:
                pass

    selector = (
        f"bv*[height<={max_height}][ext=mp4]+ba[ext=m4a]/"
        f"bv*[height<={max_height}]+ba/"
        f"b[height<={max_height}][ext=mp4]/b[height<={max_height}]/b"
    )
    options = _ydl_base_options()
    options.update(
        {
            "format": selector,
            "outtmpl": {"default": str(directory / "source.%(ext)s")},
            "merge_output_format": "mp4",
            "progress_hooks": [_progress_hook(on_progress)],
            "logger": _SilentLogger(),
            "overwrites": True,
            "concurrent_fragment_downloads": 4,
            "postprocessors": [
                {"key": "FFmpegVideoRemuxer", "preferedformat": "mp4"},
            ],
        }
    )
    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            ydl.download([url])
    except Exception as exc:
        raise DownloadError(f"Download failed: {_short_error(exc)}") from exc

    final = _pick_downloaded_file(directory)
    if not final or final.stat().st_size == 0:
        raise DownloadError("Download finished but no media file was produced.")
    return final


PREVIEW_FORMAT_SELECTOR = "18/best[ext=mp4][height<=480]/best[ext=mp4]"


def resolve_progressive_mp4(url: str) -> dict[str, Any]:
    """Resolve a direct, progressive MP4 URL suitable for HTML5 ``<video>`` proxying.

    Raises :class:`DownloadError` when YouTube exposes no progressive MP4
    stream so the caller can fall back to per-clip section downloads.
    """
    normalized = normalize_video_url(url)
    yt_dlp = _import_ytdlp()
    options = _ydl_base_options(require_ffmpeg=False)
    options.update(
        {
            "skip_download": True,
            "noplaylist": True,
            "logger": _SilentLogger(),
            "retries": 2,
            "fragment_retries": 2,
            "extractor_retries": 2,
            "socket_timeout": 20,
            "format": PREVIEW_FORMAT_SELECTOR,
        }
    )
    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            raw = ydl.extract_info(normalized, download=False)
    except Exception as exc:  # yt-dlp raises many exception types
        raise DownloadError(f"Preview stream unavailable: {_short_error(exc)}") from exc
    if not raw:
        raise DownloadError("Preview stream unavailable: no video information returned.")
    info = _first_entry(raw)
    direct = info.get("url")
    if not direct:
        requested = info.get("requested_downloads") or []
        if requested and isinstance(requested[0], dict):
            direct = requested[0].get("url")
    protocol = str(info.get("protocol") or "").lower()
    if (
        not isinstance(direct, str)
        or not direct.startswith(("http://", "https://"))
        or "m3u8" in protocol
        or "dash" in protocol
    ):
        raise DownloadError("Preview stream unavailable: no progressive MP4 format is offered for this video.")
    headers = {
        str(key): str(value)
        for key, value in (info.get("http_headers") or {}).items()
        if isinstance(value, (str, int, float))
    }
    return {
        "url": direct,
        "headers": headers,
        "format_id": info.get("format_id"),
        "ext": info.get("ext") or "mp4",
        "duration": _safe_float(info.get("duration")),
    }


def download_audio_only(
    url: str,
    output_dir: str | Path,
    *,
    on_progress: ProgressCallback | None = None,
    filename: str = "audio_only",
) -> Path:
    """Download only the best audio stream (fast path when only analysis is needed)."""
    url = normalize_video_url(url)
    yt_dlp = _import_ytdlp()
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    options = _ydl_base_options()
    options.update(
        {
            "format": "bestaudio[abr<=128]/bestaudio/best",
            "outtmpl": {"default": str(directory / f"{filename}.%(ext)s")},
            "progress_hooks": [_progress_hook(on_progress)],
            "logger": _SilentLogger(),
            "overwrites": True,
        }
    )
    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            ydl.download([url])
    except Exception as exc:
        raise DownloadError(f"Audio download failed: {_short_error(exc)}") from exc
    final = _pick_downloaded_file(directory, filename)
    if not final:
        raise DownloadError("Audio download produced no file.")
    return final


def _normalize_music_metadata(
    info: dict[str, Any], *, video_id: str, url: str
) -> dict[str, Any]:
    """Pick the user-facing metadata for a single downloaded/looked-up track."""
    title = str(info.get("title") or info.get("track") or video_id).strip() or video_id
    artist = (
        info.get("artist")
        or info.get("creator")
        or info.get("album_artist")
        or info.get("uploader")
        or info.get("channel")
        or ""
    )
    channel = info.get("channel") or info.get("uploader") or artist
    thumbnail = info.get("thumbnail")
    if not thumbnail:
        thumbnails = info.get("thumbnails")
        if isinstance(thumbnails, list):
            for entry in reversed(thumbnails):
                if isinstance(entry, dict) and isinstance(entry.get("url"), str):
                    thumbnail = entry["url"]
                    break
    duration = _safe_float(info.get("duration"))
    webpage = info.get("webpage_url") or url
    return {
        "video_id": video_id,
        "title": title[:200],
        "artist": str(artist).strip()[:160],
        "channel": str(channel).strip()[:160],
        "duration": round(duration, 3) if duration > 0 else None,
        "thumbnail": thumbnail if isinstance(thumbnail, str) else None,
        "webpage_url": webpage if isinstance(webpage, str) else url,
    }


def _read_music_meta(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _write_music_meta(path: Path, meta: dict[str, Any]) -> None:
    tmp = path.with_name(f"{path.name}.{uuid.uuid4().hex[:6]}.tmp")
    try:
        tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def fetch_music_metadata(url: str) -> dict[str, Any]:
    """Fetch metadata for one YouTube / YouTube Music track (no playlist, no download)."""
    canonical = normalize_music_url(url)
    video_id = youtube_video_id(canonical)
    if not video_id:
        raise DownloadError("Could not determine the YouTube track id from this URL.")
    yt_dlp = _import_ytdlp()
    options = _ydl_base_options()
    options.update(
        {
            "skip_download": True,
            "logger": _SilentLogger(),
            "retries": 2,
            "fragment_retries": 2,
            "extractor_retries": 2,
            "socket_timeout": 20,
            "noplaylist": True,
            "playlist_items": "1",
        }
    )
    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            raw = ydl.extract_info(canonical, download=False)
    except Exception as exc:  # yt-dlp raises many exception types
        raise DownloadError(f"Could not load track info: {_short_error(exc)}") from exc
    if not isinstance(raw, dict):
        raise DownloadError("No track information returned for this URL.")
    info = _first_entry(raw)
    return _normalize_music_metadata(info, video_id=video_id, url=canonical)


def download_music_track(
    url: str,
    output_dir: str | Path,
    *,
    video_id: str | None = None,
    on_progress: ProgressCallback | None = None,
) -> tuple[Path, dict[str, Any]]:
    """Download one YouTube / YouTube Music track to ``<video_id>.mp3`` (192 kbps).

    The canonical single-video URL is always used (playlist params stripped) and
    yt-dlp runs with ``noplaylist``. Files are cached by video id: an existing
    non-empty ``<video_id>.mp3`` is returned immediately with its sidecar
    ``<video_id>.json`` metadata (re-using the same URL is instant).
    """
    canonical = normalize_music_url(url)
    resolved_id = video_id or youtube_video_id(canonical)
    if not resolved_id or not _VIDEO_ID_RE.match(resolved_id):
        raise DownloadError("Could not determine the YouTube track id from this URL.")
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / f"{resolved_id}.mp3"
    meta_path = directory / f"{resolved_id}.json"

    if destination.is_file() and destination.stat().st_size > 0:
        meta = _read_music_meta(meta_path)
        if not meta or not meta.get("title") or not meta.get("duration"):
            try:
                meta = fetch_music_metadata(canonical)
            except DownloadError:
                meta = _normalize_music_metadata({}, video_id=resolved_id, url=canonical)
            _write_music_meta(meta_path, meta)
        return destination, meta

    yt_dlp = _import_ytdlp()
    staging = directory / f".tmp_music_{resolved_id}_{uuid.uuid4().hex[:8]}"
    staging.mkdir(parents=True, exist_ok=True)
    options = _ydl_base_options()
    options.update(
        {
            "format": "bestaudio/best",
            "outtmpl": {"default": str(staging / f"{resolved_id}.%(ext)s")},
            "logger": _SilentLogger(),
            "progress_hooks": [_progress_hook(on_progress)],
            "overwrites": True,
            "noplaylist": True,
            "playlist_items": "1",
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                }
            ],
        }
    )
    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            raw = ydl.extract_info(canonical, download=True)
        if not isinstance(raw, dict):
            raise DownloadError("No track information returned for this URL.")
        info = _first_entry(raw)
        produced = staging / f"{resolved_id}.mp3"
        if not produced.is_file():
            candidates = sorted(staging.glob("*.mp3"))
            produced = candidates[0] if candidates else produced
        if not produced.is_file() or produced.stat().st_size <= 0:
            raise DownloadError("Audio download finished but no MP3 file was produced.")
        os.replace(produced, destination)
        meta = _normalize_music_metadata(info, video_id=resolved_id, url=canonical)
        _write_music_meta(meta_path, meta)
        return destination, meta
    except DownloadError:
        raise
    except Exception as exc:  # yt-dlp raises many exception types
        raise DownloadError(f"Audio download failed: {_short_error(exc)}") from exc
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def download_section(
    url: str,
    output_dir: str | Path,
    start: float,
    end: float,
    *,
    on_progress: ProgressCallback | None = None,
    filename: str = "section",
    max_height: int = 1080,
    format_selector: str | None = None,
) -> Path:
    """Download only a ``[start, end]`` section of a video (yt-dlp download_ranges)."""
    url = normalize_video_url(url)
    if end <= start or start < 0:
        raise DownloadError("Invalid section range.")
    yt_dlp = _import_ytdlp()
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    selector = format_selector or (
        f"bv*[height<={max_height}][ext=mp4]+ba[ext=m4a]/"
        f"bv*[height<={max_height}]+ba/"
        f"b[height<={max_height}][ext=mp4]/b[height<={max_height}]/b"
    )
    options = _ydl_base_options()
    options.update(
        {
            "format": selector,
            "outtmpl": {"default": str(directory / f"{filename}.%(ext)s")},
            "merge_output_format": "mp4",
            "download_ranges": yt_dlp.utils.download_range_func(None, [(float(start), float(end))]),
            "force_keyframes_at_cuts": True,
            "progress_hooks": [_progress_hook(on_progress)],
            "logger": _SilentLogger(),
            "overwrites": True,
        }
    )
    try:
        with _ffmpeg_api_context(options.get("ffmpeg_location")):
            with yt_dlp.YoutubeDL(options) as ydl:
                ydl.download([url])
    except Exception as exc:
        raise DownloadError(f"Section download failed: {_short_error(exc)}") from exc
    final = _pick_downloaded_file(directory, filename)
    if not final:
        raise DownloadError("Section download produced no file.")
    return final
