"""On-demand HTML5 preview streaming for analyze-first YouTube projects.

Two layers keep the editor preview fast without downloading multi-hour VODs:

* ``/preview-stream`` resolves a direct progressive MP4 URL with yt-dlp
  (cached in memory for 30 minutes) and proxies it with HTTP Range support so
  ``<video>`` seeking is instant and bandwidth-cheap.
* ``/clips/{clip_id}/preview.mp4`` downloads only a ``±15 s`` buffered section
  around a clip at <=480p into ``workspace/<project_id>/previews/`` as a
  fallback when YouTube exposes no progressive MP4 stream.
"""
from __future__ import annotations

import re
import threading
import time
from pathlib import Path
from typing import Any, Iterator

import requests

from services.downloader import DownloadError, download_section, resolve_progressive_mp4
from services.projects import existing_project_dir, project_dir

PREVIEW_CACHE_TTL_SECONDS = 30 * 60
PREVIEW_BUFFER_SECONDS = 15.0
PREVIEW_CLIP_MAX_HEIGHT = 480

# Prefer direct HTTPS DASH streams for section downloads: yt-dlp can fetch only
# the requested time fragments, and the <=480p cap keeps the fallback quick.
PREVIEW_CLIP_FORMAT = (
    f"bv*[height<={PREVIEW_CLIP_MAX_HEIGHT}][protocol=https][ext=mp4]+ba[protocol=https][ext=m4a]/"
    f"bv*[height<={PREVIEW_CLIP_MAX_HEIGHT}][protocol=https]+ba[protocol=https]/"
    f"b[height<={PREVIEW_CLIP_MAX_HEIGHT}][ext=mp4]/b[height<={PREVIEW_CLIP_MAX_HEIGHT}]/b"
)

_SPECIAL_UPSTREAM_HEADERS = {"range", "accept-encoding", "host", "connection", "content-length"}
_RESPONSE_HEADER_NAMES = {
    "content-type": "Content-Type",
    "content-length": "Content-Length",
    "content-range": "Content-Range",
    "accept-ranges": "Accept-Ranges",
    "last-modified": "Last-Modified",
    "etag": "ETag",
    "cache-control": "Cache-Control",
    "content-disposition": "Content-Disposition",
}

_stream_lock = threading.RLock()
_stream_cache: dict[str, dict[str, Any]] = {}

_download_locks_guard = threading.Lock()
_download_locks: dict[str, threading.Lock] = {}

_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_-]+")


class PreviewError(RuntimeError):
    """User-presentable preview streaming error."""


# --------------------------------------------------------------------- stream resolve
def _source_url(project: dict[str, Any]) -> str | None:
    for key in ("source_url", "original_url"):
        value = project.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def invalidate_preview_stream(project_id: str | None = None) -> None:
    """Drop a cached direct stream URL (or the whole cache)."""
    with _stream_lock:
        if project_id is None:
            _stream_cache.clear()
        else:
            _stream_cache.pop(str(project_id), None)


def resolve_preview_stream(project: dict[str, Any], *, force_refresh: bool = False) -> dict[str, Any]:
    """Return the cached direct progressive MP4 URL + upstream headers for a project."""
    project_id = str(project.get("id") or "")
    source_url = _source_url(project)
    if not source_url:
        raise PreviewError("This project has no YouTube source URL.")
    now = time.monotonic()
    if not force_refresh:
        with _stream_lock:
            cached = _stream_cache.get(project_id)
            if cached and cached.get("source_url") == source_url and float(cached.get("expires_at", 0)) > now:
                return cached
            if cached is not None:
                _stream_cache.pop(project_id, None)
    try:
        resolved = resolve_progressive_mp4(source_url)
    except DownloadError as exc:
        raise PreviewError(str(exc)) from exc
    entry = {
        **resolved,
        "source_url": source_url,
        "expires_at": time.monotonic() + PREVIEW_CACHE_TTL_SECONDS,
    }
    with _stream_lock:
        _stream_cache[project_id] = entry
    return entry


# --------------------------------------------------------------------- range proxy
def _upstream_headers(stream_headers: dict[str, Any] | None, range_header: str | None) -> dict[str, str]:
    headers: dict[str, str] = {}
    for key, value in (stream_headers or {}).items():
        if str(key).lower() in _SPECIAL_UPSTREAM_HEADERS:
            continue
        headers[str(key)] = str(value)
    # Ask for an identity body so Content-Length matches the forwarded bytes.
    headers["Accept-Encoding"] = "identity"
    # googlevideo rejects some requests without a Range header; bytes=0- returns
    # the full body as a valid 206 that every browser <video> accepts.
    headers["Range"] = range_header.strip() if range_header and range_header.strip() else "bytes=0-"
    return headers


def _iter_upstream(response: requests.Response) -> Iterator[bytes]:
    try:
        for chunk in response.iter_content(chunk_size=256 * 1024):
            if chunk:
                yield chunk
    except requests.RequestException:
        # The browser frequently aborts range requests while seeking; just stop.
        pass
    finally:
        response.close()


def proxy_preview_stream(
    project: dict[str, Any],
    range_header: str | None = None,
    *,
    head: bool = False,
) -> tuple[int, dict[str, str], Iterator[bytes] | None]:
    """Open the upstream YouTube stream and return ``(status, headers, body)``.

    Expired direct URLs (HTTP 403/410) are refreshed once and retried.
    """
    project_id = str(project.get("id") or "")
    upstream: requests.Response | None = None
    for attempt in range(2):
        stream = resolve_preview_stream(project, force_refresh=attempt > 0)
        try:
            upstream = requests.get(
                stream["url"],
                headers=_upstream_headers(stream.get("headers"), range_header),
                stream=True,
                timeout=(15, 60),
                allow_redirects=True,
            )
        except requests.RequestException as exc:
            if attempt == 0:
                invalidate_preview_stream(project_id)
                continue
            raise PreviewError(f"Could not reach the YouTube preview stream: {exc}") from exc
        if upstream.status_code in {403, 410} and attempt == 0:
            upstream.close()
            invalidate_preview_stream(project_id)
            continue
        break
    if upstream is None:
        raise PreviewError("Could not open the YouTube preview stream.")
    if upstream.status_code >= 400 and upstream.status_code != 416:
        status = upstream.status_code
        upstream.close()
        raise PreviewError(f"YouTube preview stream returned HTTP {status}.")

    headers: dict[str, str] = {}
    for raw_key, value in upstream.headers.items():
        canonical = _RESPONSE_HEADER_NAMES.get(raw_key.lower())
        if canonical and value is not None and canonical not in headers:
            headers[canonical] = value
    headers.setdefault("Content-Type", "video/mp4")
    headers.setdefault("Accept-Ranges", "bytes")
    headers.setdefault("Cache-Control", "no-store")

    status = upstream.status_code
    if head:
        upstream.close()
        return status, headers, None
    return status, headers, _iter_upstream(upstream)


# --------------------------------------------------------------------- clip fallback
def _safe_clip_id(value: str) -> str:
    cleaned = _SAFE_ID_RE.sub("_", (value or "").strip()).strip("_")
    return (cleaned or "clip")[:80]


def _download_lock(key: str) -> threading.Lock:
    with _download_locks_guard:
        lock = _download_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _download_locks[key] = lock
        return lock


def _cached_section(cache_dir: Path, key: str) -> Path | None:
    if not cache_dir.is_dir():
        return None
    candidates = [
        path
        for path in cache_dir.glob(f"{key}.*")
        if path.is_file()
        and path.suffix.lower() not in {".part", ".ytdl", ".json", ".tmp"}
        and path.stat().st_size > 0
    ]
    if not candidates:
        return None
    candidates.sort(key=lambda path: -path.stat().st_mtime)
    return candidates[0]


def clip_preview_range(project: dict[str, Any], clip: dict[str, Any]) -> tuple[float, float]:
    """Return the ``(start, end)`` source-time range downloaded for a clip preview."""
    try:
        clip_start = float(clip.get("start", 0.0))
        clip_end = float(clip.get("end", clip_start))
        duration = float(project.get("duration") or 0.0)
    except (TypeError, ValueError) as exc:
        raise PreviewError("Clip has an invalid time range.") from exc
    if clip_end <= clip_start:
        raise PreviewError("Clip has an invalid time range.")
    range_start = max(0.0, clip_start - PREVIEW_BUFFER_SECONDS)
    range_end = clip_end + PREVIEW_BUFFER_SECONDS
    if duration > 0:
        range_end = min(duration, range_end)
    if range_end <= range_start:
        raise PreviewError("Clip has an invalid time range.")
    return range_start, range_end


def _clip_preview_key(clip_id: str, range_start: float, range_end: float) -> str:
    return f"{_safe_clip_id(clip_id)}_{int(round(range_start * 1000))}_{int(round(range_end * 1000))}"


def cached_clip_preview(project: dict[str, Any], clip: dict[str, Any]) -> tuple[Path, float] | None:
    """Return ``(path, range_start)`` for an already-downloaded clip preview, if any."""
    project_id = str(project.get("id") or "")
    clip_id = str(clip.get("id") or "")
    if not project_id or not clip_id:
        return None
    directory = existing_project_dir(project_id)
    if directory is None:
        return None
    try:
        range_start, range_end = clip_preview_range(project, clip)
    except PreviewError:
        return None
    key = _clip_preview_key(clip_id, range_start, range_end)
    cached = _cached_section(directory / "previews", key)
    if cached is None:
        return None
    return cached, range_start


def ensure_clip_preview(project: dict[str, Any], clip: dict[str, Any]) -> Path:
    """Return a local <=480p MP4 covering ``clip ± 15 s``, downloading on demand."""
    project_id = str(project.get("id") or "")
    clip_id = str(clip.get("id") or "")
    if not project_id or not clip_id:
        raise PreviewError("Invalid project or clip id.")
    range_start, range_end = clip_preview_range(project, clip)

    cache_dir = project_dir(project_id) / "previews"
    cache_dir.mkdir(parents=True, exist_ok=True)
    key = _clip_preview_key(clip_id, range_start, range_end)

    with _download_lock(f"{project_id}:{key}"):
        cached = _cached_section(cache_dir, key)
        if cached is not None:
            return cached
        source_url = _source_url(project)
        if not source_url:
            raise PreviewError("This project has no YouTube source URL.")
        for stale in cache_dir.glob(f"{key}.*"):
            if stale.suffix.lower() not in {".json"}:
                try:
                    stale.unlink()
                except OSError:
                    pass
        try:
            return download_section(
                source_url,
                cache_dir,
                range_start,
                range_end,
                filename=key,
                max_height=PREVIEW_CLIP_MAX_HEIGHT,
                format_selector=PREVIEW_CLIP_FORMAT,
            )
        except DownloadError as exc:
            raise PreviewError(f"Clip preview download failed: {exc}") from exc
