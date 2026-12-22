"""Export endpoints: render jobs, downloads, export listing, subtitles and folder opening."""
from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from services.jobs import jobs
from services.projects import (
    clip_media_path,
    export_dir,
    load_project,
    music_path_for,
    mutate_project,
    project_dir,
    video_path_for,
)
from services.renderer import ExportRequest, TransitionName, _merged_offsets, render_project_export
from services.subtitle_ass import (
    CaptionStyle,
    clip_and_shift_segments,
    write_ass,
    write_srt,
)
from services.thumbnail import list_project_thumbnails, thumbnails_output_dir

router = APIRouter(tags=["exports"])

SUBTITLE_MEDIA_TYPES = {
    ".srt": "application/x-subrip; charset=utf-8",
    ".ass": "text/x-ass; charset=utf-8",
    ".vtt": "text/vtt; charset=utf-8",
}


def _require(project_id: str) -> dict[str, Any]:
    project = load_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def _safe_export_file(project_id: str, filename: str) -> Path:
    """Resolve an export file, refusing path traversal."""
    if not filename or filename != Path(filename).name or "/" in filename or "\\" in filename or ".." in filename:
        raise HTTPException(status_code=400, detail="Invalid export filename")
    path = export_dir(project_id) / filename
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Export file not found")
    return path


def _serialize_exports(project: dict[str, Any]) -> list[dict[str, Any]]:
    directory = export_dir(project["id"])
    items: list[dict[str, Any]] = []
    for entry in project.get("exports") or []:
        filename = entry.get("filename", "")
        path = directory / filename
        item = dict(entry)
        item["exists"] = path.is_file()
        item["url"] = f"/api/exports/{project['id']}/{quote(filename)}"
        if path.is_file():
            item["size"] = path.stat().st_size
        subtitles: list[dict[str, Any]] = []
        for sub in entry.get("subtitles") or []:
            sub_filename = str(sub.get("filename") or "")
            sub_path = directory / sub_filename
            sub_item = dict(sub)
            sub_item["filename"] = sub_filename
            sub_item["exists"] = bool(sub_filename) and sub_path.is_file()
            sub_item["url"] = (
                f"/api/exports/{project['id']}/{quote(sub_filename)}" if sub_filename else ""
            )
            if sub_path.is_file():
                sub_item["size"] = sub_path.stat().st_size
            subtitles.append(sub_item)
        item["subtitles"] = subtitles
        items.append(item)
    return items


@router.post("/api/projects/{project_id}/export")
def start_export(project_id: str, request: ExportRequest) -> dict[str, Any]:
    """Start a background render job (individual clips or merged compilation)."""
    project = _require(project_id)
    if project.get("status") != "ready":
        raise HTTPException(status_code=400, detail="Project is not ready yet.")
    if not (project.get("clips") or []):
        raise HTTPException(status_code=400, detail="No clips available. Detect or add clips first.")
    if request.beat_sync:
        if not request.music_enabled:
            raise HTTPException(
                status_code=400,
                detail="Enable background music before using beat-synced cuts.",
            )
        if request.mode != "merged":
            raise HTTPException(
                status_code=400,
                detail="Beat-synced cuts require merged compilation mode.",
            )
    if request.music_enabled or request.beat_sync:
        has_music = bool(request.music_path) or music_path_for(project) is not None
        if not has_music:
            raise HTTPException(
                status_code=400,
                detail="Background music is enabled but no music file is set. Upload or pick a local .mp3/.wav/.m4a first.",
            )
    full_source = video_path_for(project)
    if full_source is None:
        clips = project.get("clips") or []
        by_id = {c["id"]: c for c in clips}
        requested = request.clip_ids
        selected = [by_id[cid] for cid in requested if cid in by_id] if requested else [
            c for c in clips if c.get("selected", True)
        ]
        if not selected:
            raise HTTPException(status_code=400, detail="No clips selected for export.")
        missing = [c for c in selected if clip_media_path(project, c) is None]
        if missing:
            labels = ", ".join(str(c.get("label") or c.get("id")) for c in missing[:3])
            raise HTTPException(
                status_code=400,
                detail=(
                    "Clip sections have not been downloaded yet"
                    + (f" ({labels})" if labels else "")
                    + ". Download the selected clips before exporting."
                ),
            )
    job = jobs.submit(
        "render_export",
        project_id,
        lambda j: render_project_export(project_id, request, j),
        message="Queued export",
    )
    return {"project_id": project_id, "job": job.to_dict()}


@router.get("/api/projects/{project_id}/exports")
def list_exports(project_id: str) -> dict[str, Any]:
    project = _require(project_id)
    directory = export_dir(project_id)
    return {
        "project_id": project_id,
        "output_dir": str(directory.resolve()),
        "exports": _serialize_exports(project),
        "thumbnails": list_project_thumbnails(project_id, project),
        "thumbnails_dir": str(thumbnails_output_dir(project_id).resolve()),
    }


@router.get("/api/exports/{project_id}/{filename}")
def download_export(project_id: str, filename: str) -> FileResponse:
    _require(project_id)
    path = _safe_export_file(project_id, filename)
    suffix = path.suffix.lower()
    media_type = SUBTITLE_MEDIA_TYPES.get(suffix, "video/mp4")
    return FileResponse(path, media_type=media_type, filename=filename)


@router.delete("/api/exports/{project_id}/{filename}")
def delete_export(project_id: str, filename: str) -> dict[str, Any]:
    project = _require(project_id)
    directory = export_dir(project_id)
    path = directory / filename
    if filename != Path(filename).name or not path.is_file():
        raise HTTPException(status_code=404, detail="Export file not found")

    entry = next((e for e in (project.get("exports") or []) if e.get("filename") == filename), None)
    removed_sidecars: list[str] = []
    try:
        if entry:
            for sub in entry.get("subtitles") or []:
                sub_name = str(sub.get("filename") or "")
                if not sub_name or sub_name != Path(sub_name).name:
                    continue
                sidecar = directory / sub_name
                if sidecar.is_file():
                    try:
                        sidecar.unlink()
                        removed_sidecars.append(sub_name)
                    except OSError:
                        pass
        path.unlink()
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Could not delete file: {exc}") from exc

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["exports"] = [e for e in (p.get("exports") or []) if e.get("filename") != filename]
        return p

    project = mutate_project(project_id, _apply)
    return {
        "deleted": True,
        "filename": filename,
        "removed_sidecars": removed_sidecars,
        "exports": _serialize_exports(project),
    }


@router.post("/api/projects/{project_id}/exports/open")
def open_export_folder(project_id: str) -> dict[str, Any]:
    """Open the project's export folder in the OS file manager (local app convenience)."""
    _require(project_id)
    directory = export_dir(project_id).resolve()
    try:
        if sys.platform.startswith("win"):
            os.startfile(str(directory))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(directory)])
        else:
            subprocess.Popen(["xdg-open", str(directory)])
        return {"opened": True, "path": str(directory)}
    except Exception as exc:  # noqa: BLE001
        return {"opened": False, "path": str(directory), "message": f"Could not open folder automatically: {exc}"}


# --------------------------------------------------------------------- standalone subtitles
class SubtitleRequest(BaseModel):
    format: Literal["srt", "ass"] = "srt"
    clip_id: str | None = None
    clip_ids: list[str] | None = None
    style: CaptionStyle = Field(default_factory=CaptionStyle)
    aspect: Literal["original", "vertical"] = "original"
    transition: TransitionName = "none"
    transition_duration: float = Field(default=0.8, ge=0.1, le=3.0)


def _safe_slug(text: str, max_len: int = 36, fallback: str = "clip") -> str:
    slug = re.sub(r"[^A-Za-z0-9_-]+", "_", (text or "").strip()).strip("_-")
    slug = re.sub(r"_+", "_", slug)
    if not slug:
        slug = fallback
    return slug[:max_len].rstrip("_-") or fallback


@router.post("/api/projects/{project_id}/subtitles")
def create_subtitle_file(project_id: str, payload: SubtitleRequest) -> dict[str, Any]:
    """Generate a downloadable ``.srt``/``.ass`` file for one clip or a merged compilation."""
    project = _require(project_id)
    if project.get("status") != "ready":
        raise HTTPException(status_code=400, detail="Project is not ready yet.")
    clips = project.get("clips") or []
    if not clips:
        raise HTTPException(status_code=400, detail="No clips available.")
    captions_map = project.get("captions") or {}

    title_slug = _safe_slug(str(project.get("title") or "project"), 32, "project")
    ext = payload.format
    out_w, out_h = (
        (1080, 1920)
        if payload.aspect == "vertical"
        else (
            int(project.get("width") or 1920),
            int(project.get("height") or 1080),
        )
    )
    out_w = out_w - (out_w % 2) if out_w >= 2 else 1920
    out_h = out_h - (out_h % 2) if out_h >= 2 else 1080

    subtitles_dir = project_dir(project_id) / "subtitles"
    subtitles_dir.mkdir(parents=True, exist_ok=True)

    if payload.clip_id:
        clip = next((c for c in clips if c["id"] == payload.clip_id), None)
        if clip is None:
            raise HTTPException(status_code=404, detail="Clip not found")
        caption = captions_map.get(clip["id"])
        segments = (caption or {}).get("segments") if caption else None
        if not segments:
            raise HTTPException(status_code=400, detail="This clip has no captions yet.")
        duration = max(0.05, float(clip["end"]) - float(clip["start"]))
        filename = f"{title_slug}_{_safe_slug(str(clip.get('label') or clip['id']), 28, 'clip')}.{ext}"
        target = subtitles_dir / filename
        if ext == "srt":
            count = write_srt(
                target, segments, duration, payload.style, clip_start=float(clip["start"])
            )
        else:
            count = write_ass(
                target,
                segments,
                duration,
                payload.style,
                out_w,
                out_h,
                clip_start=float(clip["start"]),
            )
        clip_ids = [clip["id"]]
        total_duration = duration
    else:
        by_id = {c["id"]: c for c in clips}
        if payload.clip_ids:
            missing = [cid for cid in payload.clip_ids if cid not in by_id]
            if missing:
                raise HTTPException(status_code=400, detail=f"Unknown clip id(s): {', '.join(missing)}")
            selected = [by_id[cid] for cid in payload.clip_ids]
        else:
            selected = [c for c in clips if c.get("selected", True)]
        if not selected:
            raise HTTPException(status_code=400, detail="No clips selected for merged subtitles.")
        # Keep the requested / project compilation order instead of sorting
        # chronologically so subtitles match the reordered compilation.
        durations = [max(0.05, float(c["end"]) - float(c["start"])) for c in selected]
        if len(selected) == 1:
            offsets, total_duration = [0.0], durations[0]
        else:
            offsets, total_duration = _merged_offsets(
                durations, payload.transition, payload.transition_duration
            )
        combined: list[dict[str, Any]] = []
        for clip, duration, offset in zip(selected, durations, offsets):
            caption = captions_map.get(clip["id"])
            segments = (caption or {}).get("segments") if caption else None
            if not segments:
                continue
            combined.extend(
                clip_and_shift_segments(
                    segments, float(clip["start"]), duration, offset=offset
                )
            )
        combined.sort(key=lambda s: s["start"])
        if not combined:
            raise HTTPException(
                status_code=400,
                detail="The selected clips have no captions yet. Run transcription first.",
            )
        filename = f"{title_slug}_merged.{ext}"
        target = subtitles_dir / filename
        if ext == "srt":
            count = write_srt(target, combined, total_duration, payload.style, clip_start=0.0)
        else:
            count = write_ass(
                target,
                combined,
                total_duration,
                payload.style,
                out_w,
                out_h,
                clip_start=0.0,
            )
        clip_ids = [c["id"] for c in selected]

    if count <= 0:
        target.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="No caption text falls inside the requested range.")

    return {
        "project_id": project_id,
        "filename": filename,
        "format": ext,
        "cues": count,
        "clip_ids": clip_ids,
        "duration": round(total_duration, 3),
        "size": target.stat().st_size,
        "url": f"/api/projects/{project_id}/subtitles/{quote(filename)}",
    }


@router.get("/api/projects/{project_id}/subtitles/{filename}")
def download_subtitle_file(project_id: str, filename: str) -> FileResponse:
    _require(project_id)
    if not filename or filename != Path(filename).name or "/" in filename or "\\" in filename or ".." in filename:
        raise HTTPException(status_code=400, detail="Invalid subtitle filename")
    directory = project_dir(project_id) / "subtitles"
    path = directory / filename
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Subtitle file not found")
    suffix = path.suffix.lower()
    return FileResponse(
        path,
        media_type=SUBTITLE_MEDIA_TYPES.get(suffix, "text/plain; charset=utf-8"),
        filename=filename,
    )
