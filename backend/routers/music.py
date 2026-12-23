"""Background music endpoints: upload/local/YouTube URLs, streaming, analysis and beat plans."""
from __future__ import annotations

import re
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field

from services.beat_sync import DEFAULT_TOLERANCE, analyze_music, plan_beat_sync
from services.downloader import (
    DownloadError,
    download_music_track,
    normalize_music_url,
    youtube_video_id,
)
from services.projects import (
    AUDIO_ONLY_SUFFIXES,
    clip_source_bounds,
    load_project,
    mutate_project,
    music_path_for,
    now_iso,
    project_dir,
)

router = APIRouter(prefix="/api/projects/{project_id}/music", tags=["music"])

CHUNK_SIZE = 1024 * 1024
MUSIC_MEDIA_TYPES = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
}


def _require(project_id: str) -> dict[str, Any]:
    project = load_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def _safe_music_name(name: str) -> str:
    base = Path(name or "music").name
    stem = re.sub(r"[^A-Za-z0-9_.-]+", "_", Path(base).stem).strip("._") or "music"
    suffix = Path(base).suffix.lower()
    if suffix not in AUDIO_ONLY_SUFFIXES:
        suffix = ".mp3"
    return f"{stem[:60]}{suffix}"


def serialize_music(project: dict[str, Any]) -> dict[str, Any] | None:
    meta = project.get("music")
    if not isinstance(meta, dict):
        return None
    path = music_path_for(project)
    item = dict(meta)
    item["exists"] = path is not None
    stream_url = f"/api/projects/{project['id']}/music/stream" if path is not None else ""
    item["url"] = stream_url
    filename = str(item.get("filename") or (path.name if path is not None else ""))
    if filename:
        item["preview_url"] = (
            f"/api/projects/{project['id']}/music/{quote(filename)}"
            if path is not None
            else ""
        )
    else:
        item["preview_url"] = stream_url
    if path is not None:
        item["file_path"] = str(path)
    if not item.get("title"):
        fallback = str(item.get("original_name") or filename or "Background music")
        item["title"] = Path(fallback).stem or fallback
    if item.get("duration") is None:
        analysis = item.get("analysis")
        if isinstance(analysis, dict) and analysis.get("duration"):
            item["duration"] = analysis.get("duration")
    if not item.get("artist"):
        item["artist"] = ""
    if not item.get("channel"):
        item["channel"] = item.get("artist") or ""
    return item


class LocalMusicRequest(BaseModel):
    path: str


class MusicFromUrlRequest(BaseModel):
    url: str


class MusicAnalyzeRequest(BaseModel):
    path: str | None = None


@router.get("")
def get_music(project_id: str) -> dict[str, Any]:
    project = _require(project_id)
    return {"project_id": project_id, "music": serialize_music(project)}


@router.post("/upload")
async def upload_music(project_id: str, file: UploadFile = File(...)) -> dict[str, Any]:
    project = _require(project_id)
    original_name = Path(file.filename or "music.mp3").name
    suffix = Path(original_name).suffix.lower()
    if suffix not in AUDIO_ONLY_SUFFIXES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unsupported music format '{suffix or '?'}'. "
                f"Supported: {', '.join(sorted(AUDIO_ONLY_SUFFIXES))}"
            ),
        )
    music_dir = project_dir(project_id) / "music"
    music_dir.mkdir(parents=True, exist_ok=True)
    stored_name = f"{uuid.uuid4().hex[:8]}_{_safe_music_name(original_name)}"
    destination = music_dir / stored_name
    try:
        with destination.open("wb") as out:
            while True:
                chunk = await file.read(CHUNK_SIZE)
                if not chunk:
                    break
                out.write(chunk)
    except Exception as exc:  # noqa: BLE001
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=f"Could not save music upload: {exc}") from exc
    finally:
        await file.close()
    if not destination.exists() or destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The uploaded music file is empty.")

    meta = {
        "source": "upload",
        "filename": destination.name,
        "original_name": original_name,
        "file": f"music/{destination.name}",
        "size": destination.stat().st_size,
        "uploaded_at": now_iso(),
        "analysis": None,
    }

    old_file: str | None = None

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        nonlocal old_file
        previous = p.get("music")
        if isinstance(previous, dict) and previous.get("source") == "upload":
            old_file = previous.get("file")
        p["music"] = meta
        return p

    project = mutate_project(project_id, _apply)
    if old_file and old_file != meta["file"]:
        try:
            stale = (project_dir(project_id) / old_file).resolve()
            stale.relative_to(project_dir(project_id).resolve())
            stale.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass
    return {"project_id": project_id, "music": serialize_music(project)}


@router.post("/local")
def pick_local_music(project_id: str, payload: LocalMusicRequest) -> dict[str, Any]:
    _require(project_id)
    raw = (payload.path or "").strip().strip('"')
    if not raw:
        raise HTTPException(status_code=400, detail="Please provide a path to a local audio file.")
    source = Path(raw).expanduser()
    try:
        source = source.resolve()
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f"Invalid path: {exc}") from exc
    if not source.exists() or not source.is_file():
        raise HTTPException(status_code=400, detail=f"Music file not found: {source}")
    suffix = source.suffix.lower()
    if suffix not in AUDIO_ONLY_SUFFIXES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unsupported music format '{suffix or '?'}'. "
                f"Supported: {', '.join(sorted(AUDIO_ONLY_SUFFIXES))}"
            ),
        )
    if source.stat().st_size == 0:
        raise HTTPException(status_code=400, detail="The selected music file is empty.")

    meta = {
        "source": "local",
        "filename": source.name,
        "original_name": source.name,
        "path": str(source),
        "size": source.stat().st_size,
        "uploaded_at": now_iso(),
        "analysis": None,
    }

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["music"] = meta
        return p

    project = mutate_project(project_id, _apply)
    return {"project_id": project_id, "music": serialize_music(project)}


@router.post("/from-url")
def load_music_from_url(project_id: str, payload: MusicFromUrlRequest) -> dict[str, Any]:
    """Download a single YouTube / YouTube Music track into the project's music cache."""
    _require(project_id)
    raw_url = (payload.url or "").strip()
    if not raw_url:
        raise HTTPException(status_code=400, detail="Paste a YouTube or YouTube Music URL.")
    try:
        canonical = normalize_music_url(raw_url)
        video_id = youtube_video_id(canonical)
        if not video_id:
            raise DownloadError("Could not determine the YouTube track id from this URL.")
        music_dir = project_dir(project_id) / "music"
        path, track = download_music_track(canonical, music_dir, video_id=video_id)
    except DownloadError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(
            status_code=500, detail=f"Could not save background music: {exc}"
        ) from exc
    if not path.is_file() or path.stat().st_size == 0:
        raise HTTPException(
            status_code=500, detail="Background music download produced an empty file."
        )

    meta = {
        "source": "youtube",
        "filename": path.name,
        "original_name": path.name,
        "file": f"music/{path.name}",
        "video_id": video_id,
        "title": track.get("title") or video_id,
        "artist": track.get("artist") or track.get("channel") or "",
        "channel": track.get("channel") or track.get("artist") or "",
        "duration": track.get("duration"),
        "thumbnail": track.get("thumbnail"),
        "source_url": canonical,
        "web_url": track.get("webpage_url") or canonical,
        "size": path.stat().st_size,
        "uploaded_at": now_iso(),
        "analysis": None,
    }

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["music"] = meta
        return p

    project = mutate_project(project_id, _apply)
    serialized = serialize_music(project) or {}
    track_payload = {
        "video_id": video_id,
        "title": serialized.get("title"),
        "artist": serialized.get("artist"),
        "channel": serialized.get("channel"),
        "duration": serialized.get("duration"),
        "thumbnail": serialized.get("thumbnail"),
        "file_path": serialized.get("file_path"),
        "preview_url": serialized.get("preview_url"),
        "url": serialized.get("preview_url") or serialized.get("url"),
        "webpage_url": serialized.get("web_url"),
    }
    return {"project_id": project_id, "music": serialized, "track": track_payload}


@router.delete("")
def remove_music(project_id: str) -> dict[str, Any]:
    project = _require(project_id)
    previous = project.get("music")
    uploaded_file: str | None = None
    if isinstance(previous, dict) and previous.get("source") == "upload":
        uploaded_file = previous.get("file")

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["music"] = None
        return p

    project = mutate_project(project_id, _apply)
    if uploaded_file:
        try:
            stale = (project_dir(project_id) / uploaded_file).resolve()
            stale.relative_to(project_dir(project_id).resolve())
            stale.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass
    return {"project_id": project_id, "removed": True, "music": None}


@router.api_route("/stream", methods=["GET", "HEAD"])
def stream_music(project_id: str, request: Request) -> Response:
    project = _require(project_id)
    path = music_path_for(project)
    if path is None:
        raise HTTPException(status_code=404, detail="No background music is set for this project.")
    # Local import avoids a circular import at module load time.
    from routers.projects import stream_file_with_ranges

    suffix = path.suffix.lower()
    return stream_file_with_ranges(
        request, path, MUSIC_MEDIA_TYPES.get(suffix, "application/octet-stream")
    )


def _resolve_analysis_target(project: dict[str, Any], override_path: str | None) -> Path:
    if override_path and override_path.strip():
        raw = override_path.strip().strip('"')
        candidate = Path(raw).expanduser()
        try:
            candidate = candidate.resolve()
        except OSError as exc:
            raise HTTPException(status_code=400, detail=f"Invalid path: {exc}") from exc
        if not candidate.is_file():
            raise HTTPException(status_code=400, detail=f"Music file not found: {candidate}")
        if candidate.suffix.lower() not in AUDIO_ONLY_SUFFIXES:
            raise HTTPException(status_code=400, detail="Unsupported music format.")
        return candidate
    path = music_path_for(project)
    if path is None:
        raise HTTPException(
            status_code=400,
            detail="No background music is set for this project. Upload or pick a file first.",
        )
    return path


@router.post("/analyze")
def analyze_project_music(
    project_id: str, payload: MusicAnalyzeRequest | None = None
) -> dict[str, Any]:
    """Detect BPM + beat timestamps, caching the analysis on the project music entry."""
    project = _require(project_id)
    path = _resolve_analysis_target(project, payload.path if payload else None)
    try:
        analysis = analyze_music(path)
    except (ValueError, RuntimeError, FileNotFoundError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not (payload and payload.path):
        def _apply(p: dict[str, Any]) -> dict[str, Any]:
            meta = p.get("music")
            if isinstance(meta, dict):
                meta = dict(meta)
                meta["analysis"] = analysis
                p["music"] = meta
            return p

        project = mutate_project(project_id, _apply)

    return {
        "project_id": project_id,
        "analysis": analysis,
        "music": serialize_music(project),
    }


class BeatPlanRequest(BaseModel):
    clip_ids: list[str] | None = None
    transition: str = "fade"
    transition_duration: float = Field(default=0.8, ge=0.0, le=3.0)
    tolerance: float = Field(default=DEFAULT_TOLERANCE, ge=0.0, le=5.0)
    music_start: float = Field(default=0.0, ge=0.0)


@router.post("/beat-plan")
def preview_beat_plan(project_id: str, payload: BeatPlanRequest) -> dict[str, Any]:
    """Analyze the project music and preview beat-snapped cuts for the selected clips."""
    project = _require(project_id)
    if project.get("status") != "ready":
        raise HTTPException(status_code=400, detail="Project is not ready yet.")
    clips = project.get("clips") or []
    if not clips:
        raise HTTPException(status_code=400, detail="No clips available.")
    by_id = {c["id"]: c for c in clips}
    if payload.clip_ids:
        missing = [cid for cid in payload.clip_ids if cid not in by_id]
        if missing:
            raise HTTPException(status_code=400, detail=f"Unknown clip id(s): {', '.join(missing)}")
        selected = [by_id[cid] for cid in payload.clip_ids]
    else:
        selected = [c for c in clips if c.get("selected", True)]
    if not selected:
        raise HTTPException(status_code=400, detail="No clips selected for beat-sync.")
    path = music_path_for(project)
    if path is None:
        raise HTTPException(
            status_code=400,
            detail="No background music is set for this project. Upload or pick a file first.",
        )
    try:
        analysis = analyze_music(path)
    except (ValueError, RuntimeError, FileNotFoundError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    plan_clips: list[dict[str, Any]] = []
    for clip in selected:
        min_start, max_end = clip_source_bounds(project, clip)
        plan_clips.append(
            {
                "id": clip["id"],
                "label": clip.get("label") or "Clip",
                "start": float(clip["start"]),
                "end": float(clip["end"]),
                "min_start": min_start,
                "max_end": max_end,
            }
        )
    try:
        plan = plan_beat_sync(
            plan_clips,
            analysis,
            transition=payload.transition,
            transition_duration=payload.transition_duration,
            tolerance=payload.tolerance,
            music_start=payload.music_start,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        meta = p.get("music")
        if isinstance(meta, dict):
            meta = dict(meta)
            meta["analysis"] = analysis
            p["music"] = meta
        return p

    project = mutate_project(project_id, _apply)
    return {
        "project_id": project_id,
        "analysis": analysis,
        "plan": plan,
        "music": serialize_music(project),
    }


@router.api_route("/{filename}", methods=["GET", "HEAD"])
def stream_music_file(project_id: str, filename: str, request: Request) -> Response:
    """Serve a cached/downloaded music file from ``workspace/<id>/music/<filename>``."""
    _require(project_id)
    name = (filename or "").strip()
    if not name or Path(name).name != name or name in {".", ".."}:
        raise HTTPException(status_code=400, detail="Invalid music filename.")
    root = (project_dir(project_id) / "music").resolve()
    try:
        candidate = (root / name).resolve()
        candidate.relative_to(root)
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid music filename.") from exc
    if not candidate.is_file():
        raise HTTPException(status_code=404, detail="Music file not found.")
    suffix = candidate.suffix.lower()
    if suffix not in AUDIO_ONLY_SUFFIXES:
        raise HTTPException(status_code=400, detail="Unsupported music format.")
    from routers.projects import stream_file_with_ranges

    return stream_file_with_ranges(
        request, candidate, MUSIC_MEDIA_TYPES.get(suffix, "application/octet-stream")
    )
