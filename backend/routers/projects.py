"""Project ingestion, metadata, video streaming (HTTP Range) and waveform endpoints."""
from __future__ import annotations

import asyncio
import mimetypes
import re
import shutil
from pathlib import Path
from typing import Any, Iterator

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

from config import EXPORTS_DIR
from services.downloader import DownloadError, fetch_youtube_info
from services.preview import (
    PreviewError,
    ensure_clip_preview,
    prefetch_clip_preview,
    prefetch_next_clip,
    proxy_preview_stream,
)
from services.ingest import (
    cleanup_failed_upload,
    run_download_sections,
    run_local_ingest,
    run_upload_ingest,
    run_youtube_analyze,
    run_youtube_ingest,
)
from services.jobs import jobs
from services.projects import (
    VIDEO_SUFFIXES,
    analysis_audio_path,
    delete_project,
    export_dir,
    list_projects,
    load_project,
    new_project_id,
    project_dir,
    thumbnail_path,
    video_path_for,
)
from services.waveform import get_waveform

router = APIRouter(prefix="/api/projects", tags=["projects"])

VIDEO_MEDIA_TYPES = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".mov": "video/quicktime",
    ".avi": "video/x-msvideo",
    ".ts": "video/mp2t",
}
CHUNK_SIZE = 1024 * 1024  # 1 MiB


class YouTubeRequest(BaseModel):
    url: str


class DownloadSectionsRequest(BaseModel):
    clip_ids: list[str] | None = None


class LocalPathRequest(BaseModel):
    path: str


# --------------------------------------------------------------------- helpers
def require_project(project_id: str) -> dict[str, Any]:
    project = load_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def _media_type_for(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix in VIDEO_MEDIA_TYPES:
        return VIDEO_MEDIA_TYPES[suffix]
    guessed, _ = mimetypes.guess_type(path.name)
    return guessed or "application/octet-stream"


_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def _parse_range(header: str, size: int) -> tuple[int, int] | None:
    """Parse a single-range ``Range`` header. Returns (start, end) or None if unsatisfiable."""
    if size <= 0:
        return None
    spec = header.strip()
    if "," in spec:  # take the first range only
        spec = spec.split(",", 1)[0].strip()
    match = _RANGE_RE.match(spec)
    if not match:
        return None
    start_s, end_s = match.groups()
    if start_s == "" and end_s == "":
        return None
    if start_s == "":
        try:
            suffix = int(end_s)
        except ValueError:
            return None
        if suffix <= 0:
            return None
        start = max(0, size - suffix)
        end = size - 1
    else:
        try:
            start = int(start_s)
            end = int(end_s) if end_s else size - 1
        except ValueError:
            return None
        if start >= size or end < start:
            return None
        end = min(end, size - 1)
    return start, end


def _file_iterator(path: Path, start: int, end: int) -> Iterator[bytes]:
    remaining = end - start + 1
    with path.open("rb") as handle:
        handle.seek(start)
        while remaining > 0:
            data = handle.read(min(CHUNK_SIZE, remaining))
            if not data:
                break
            remaining -= len(data)
            yield data


def stream_file_with_ranges(request: Request, path: Path, media_type: str | None = None) -> Response:
    """Serve a file with HTTP Range support (206 Partial Content) for instant seeking."""
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Media file not found")
    size = path.stat().st_size
    etag = f'"{size:x}-{int(path.stat().st_mtime)}"'
    content_type = media_type or _media_type_for(path)
    range_header = request.headers.get("range")

    if_range = request.headers.get("if-range")
    if range_header and if_range and if_range.strip() != etag:
        range_header = None  # file changed, send the full representation

    base_headers = {
        "Accept-Ranges": "bytes",
        "ETag": etag,
        "Cache-Control": "no-cache",
        "Content-Disposition": "inline",
    }

    if not range_header:
        headers = {**base_headers, "Content-Length": str(size)}
        if request.method == "HEAD":
            return Response(status_code=200, headers=headers, media_type=content_type)
        return StreamingResponse(_file_iterator(path, 0, size - 1), status_code=200, headers=headers, media_type=content_type)

    parsed = _parse_range(range_header, size)
    if parsed is None:
        return Response(
            status_code=416,
            headers={"Content-Range": f"bytes */{size}", "Accept-Ranges": "bytes"},
        )
    start, end = parsed
    length = end - start + 1
    headers = {
        **base_headers,
        "Content-Range": f"bytes {start}-{end}/{size}",
        "Content-Length": str(length),
    }
    if request.method == "HEAD":
        return Response(status_code=206, headers=headers, media_type=content_type)
    return StreamingResponse(_file_iterator(path, start, end), status_code=206, headers=headers, media_type=content_type)


# --------------------------------------------------------------------- collection
@router.get("")
def get_projects() -> list[dict[str, Any]]:
    return list_projects()


@router.get("/{project_id}")
def get_project(project_id: str) -> dict[str, Any]:
    project = require_project(project_id)
    # Attach non-persistent helpful info.
    project["has_source_video"] = video_path_for(project) is not None
    return project


@router.delete("/{project_id}")
def remove_project(project_id: str) -> dict[str, Any]:
    project = require_project(project_id)
    # Never delete original files for local-path projects; only workspace + exports.
    delete_project(project_id)
    shutil.rmtree(EXPORTS_DIR / project["id"], ignore_errors=True)
    return {"deleted": True, "id": project["id"]}


# --------------------------------------------------------------------- YouTube
# yt-dlp metadata extraction is network-bound and can take a while (especially
# for long livestream VODs), so it runs in a worker thread with a hard timeout
# instead of blocking the event loop.
YOUTUBE_INFO_TIMEOUT = 55.0


@router.post("/youtube/info")
async def youtube_info(payload: YouTubeRequest) -> dict[str, Any]:
    """Fetch metadata + heatmap without starting a download (non-blocking)."""
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(fetch_youtube_info, payload.url),
            timeout=YOUTUBE_INFO_TIMEOUT,
        )
    except asyncio.TimeoutError as exc:
        raise HTTPException(
            status_code=504,
            detail=(
                f"Preview timed out after {int(YOUTUBE_INFO_TIMEOUT)} seconds while reading video info. "
                "This usually happens on active live streams or when YouTube is slow — "
                "try a finished video/replay URL, or try again in a moment."
            ),
        ) from exc
    except DownloadError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - always return a JSON error, never drop the connection
        raise HTTPException(status_code=502, detail=f"Could not read video info: {exc}") from exc


@router.post("/youtube")
async def create_from_youtube(payload: YouTubeRequest) -> dict[str, Any]:
    """Start an analyze-first job: metadata + heatmap + audio only (no full video download)."""
    url = (payload.url or "").strip()
    if not re.match(r"^https?://", url, re.IGNORECASE):
        raise HTTPException(status_code=400, detail="Please enter a valid http(s) YouTube URL.")
    project_id = new_project_id()
    job = jobs.submit(
        "youtube_analyze",
        project_id,
        lambda j: run_youtube_analyze(project_id, url, j),
        message="Queued analyze & map moments",
    )
    return {"project_id": project_id, "job": job.to_dict()}


@router.post("/{project_id}/download-clips")
async def download_clip_sections(project_id: str, payload: DownloadSectionsRequest) -> dict[str, Any]:
    """Download only the selected clip ranges from YouTube (section download)."""
    project = require_project(project_id)
    if project.get("source_type") != "youtube":
        raise HTTPException(status_code=400, detail="Clip section downloads are only available for YouTube projects.")
    if project.get("status") != "ready":
        raise HTTPException(status_code=400, detail="Project is not ready yet.")
    if not (project.get("clips") or []):
        raise HTTPException(status_code=400, detail="No clips available. Detect or add clips first.")
    job = jobs.submit(
        "download_sections",
        project_id,
        lambda j: run_download_sections(project_id, payload.clip_ids, j),
        message="Queued clip section download",
    )
    return {"project_id": project_id, "job": job.to_dict()}


# --------------------------------------------------------------------- local path
@router.post("/local")
def create_from_local_path(payload: LocalPathRequest) -> dict[str, Any]:
    """Reference a local video file in place (no copy) and analyze it in the background."""
    raw = (payload.path or "").strip().strip('"')
    if not raw:
        raise HTTPException(status_code=400, detail="Please provide a path to a local video file.")
    source = Path(raw).expanduser()
    try:
        source = source.resolve()
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid path: {exc}") from exc
    if not source.exists():
        raise HTTPException(status_code=400, detail=f"File not found: {source}")
    if not source.is_file():
        raise HTTPException(status_code=400, detail="The provided path is not a file.")
    if source.suffix.lower() not in VIDEO_SUFFIXES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported video format '{source.suffix or '?'}'. Supported: {', '.join(sorted(VIDEO_SUFFIXES))}",
        )
    if source.stat().st_size == 0:
        raise HTTPException(status_code=400, detail="The selected file is empty.")

    project_id = new_project_id()
    job = jobs.submit(
        "local_ingest",
        project_id,
        lambda j: run_local_ingest(project_id, str(source), j),
        message="Queued media analysis",
    )
    return {"project_id": project_id, "job": job.to_dict()}


# --------------------------------------------------------------------- upload
@router.post("/upload")
async def create_from_upload(
    file: UploadFile = File(...),
    title: str | None = Form(default=None),
) -> dict[str, Any]:
    """Upload a video file into the workspace and analyze it in the background."""
    original_name = Path(file.filename or "upload.mp4").name
    suffix = Path(original_name).suffix.lower()
    if suffix not in VIDEO_SUFFIXES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported video format '{suffix or '?'}'. Supported: {', '.join(sorted(VIDEO_SUFFIXES))}",
        )
    project_id = new_project_id()
    directory = project_dir(project_id)
    destination = directory / f"source{suffix}"
    try:
        with destination.open("wb") as out:
            while True:
                chunk = await file.read(CHUNK_SIZE)
                if not chunk:
                    break
                out.write(chunk)
    except Exception as exc:
        cleanup_failed_upload(project_id)
        raise HTTPException(status_code=500, detail=f"Could not save upload: {exc}") from exc
    finally:
        await file.close()

    if not destination.exists() or destination.stat().st_size == 0:
        cleanup_failed_upload(project_id)
        raise HTTPException(status_code=400, detail="The uploaded file is empty.")

    clean_title = (title or "").strip() or Path(original_name).stem or "Uploaded video"
    job = jobs.submit(
        "upload_ingest",
        project_id,
        lambda j: run_upload_ingest(project_id, str(destination), clean_title, j),
        message="Queued media analysis",
    )
    return {"project_id": project_id, "job": job.to_dict()}


# --------------------------------------------------------------------- media
@router.api_route("/{project_id}/video", methods=["GET", "HEAD"])
def stream_project_video(project_id: str, request: Request) -> Response:
    project = require_project(project_id)
    path = video_path_for(project)
    if path is None:
        raise HTTPException(status_code=404, detail="Source video file is missing")
    return stream_file_with_ranges(request, path)


@router.api_route("/{project_id}/preview-stream", methods=["GET", "HEAD"])
def stream_project_preview(project_id: str, request: Request) -> Response:
    """Proxy a direct progressive YouTube MP4 with HTTP Range support for HTML5 <video>."""
    project = require_project(project_id)
    local = video_path_for(project)
    if local is not None:
        return stream_file_with_ranges(request, local)
    if project.get("source_type") != "youtube":
        raise HTTPException(status_code=404, detail="Source video file is missing")
    try:
        status, headers, body = proxy_preview_stream(
            project,
            request.headers.get("range"),
            head=request.method == "HEAD",
        )
    except PreviewError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    if request.method == "HEAD" or body is None:
        return Response(status_code=status, headers=headers)
    return StreamingResponse(body, status_code=status, headers=headers)


@router.api_route("/{project_id}/clips/{clip_id}/preview.mp4", methods=["GET", "HEAD"])
def stream_clip_preview(project_id: str, clip_id: str, request: Request) -> Response:
    """Serve a cached 360p H.264/AAC section (±10 s buffer) for one clip.

    Cache hits are returned immediately with HTTP Range support. On a miss the
    section is downloaded/normalized in this worker thread while the next clip
    is prefetched in the background.
    """
    project = require_project(project_id)
    clip = next((c for c in (project.get("clips") or []) if str(c.get("id")) == clip_id), None)
    if clip is None:
        raise HTTPException(status_code=404, detail="Clip not found")
    local = video_path_for(project)
    if local is not None:
        return stream_file_with_ranges(request, local)
    if project.get("source_type") != "youtube":
        raise HTTPException(status_code=404, detail="Clip preview is only available for YouTube projects.")
    try:
        path = ensure_clip_preview(project, clip)
    except PreviewError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    # Kick off Clip N+1 as soon as Clip N is ready so the next click is instant.
    prefetch_next_clip(project, clip)
    return stream_file_with_ranges(request, path, media_type=_media_type_for(path))


@router.post("/{project_id}/clips/{clip_id}/prefetch-preview")
def prefetch_clip_preview_endpoint(project_id: str, clip_id: str) -> dict[str, Any]:
    """Queue a background 360p preview cache fill for one clip (non-blocking)."""
    project = require_project(project_id)
    clip = next((c for c in (project.get("clips") or []) if str(c.get("id")) == clip_id), None)
    if clip is None:
        raise HTTPException(status_code=404, detail="Clip not found")
    if video_path_for(project) is not None or project.get("source_type") != "youtube":
        return {"queued": False, "cached": False}
    queued = prefetch_clip_preview(project, clip)
    return {"queued": queued, "cached": not queued}


@router.get("/{project_id}/audio")
def get_project_audio(project_id: str) -> FileResponse:
    project = require_project(project_id)
    path = analysis_audio_path(project)
    if path is None:
        raise HTTPException(status_code=404, detail="Analysis audio is not available")
    return FileResponse(path, media_type="audio/wav", filename=f"{project_id}_analysis.wav")


@router.get("/{project_id}/thumbnail")
def get_project_thumbnail(project_id: str) -> FileResponse:
    project = require_project(project_id)
    path = thumbnail_path(project)
    if path is None:
        raise HTTPException(status_code=404, detail="Thumbnail not available")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})


@router.get("/{project_id}/waveform")
def get_project_waveform(project_id: str, points: int | None = Query(default=None, ge=200, le=40000)) -> dict[str, Any]:
    project = require_project(project_id)
    try:
        return get_waveform(project, points=points)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/{project_id}/export-dir")
def get_export_dir(project_id: str) -> dict[str, Any]:
    require_project(project_id)
    directory = export_dir(project_id)
    return {"project_id": project_id, "path": str(directory.resolve()), "files": sorted(p.name for p in directory.glob("*") if p.is_file())}
