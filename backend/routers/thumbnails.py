"""Hybrid Thumbnail Generator endpoints.

Routes cover: 6-keyframe clip extraction, exact-time frame capture, project
asset uploads, style-reference library CRUD, AI Style Clone, offline Local
Compositor, subject cutouts, presets, canvas PNG/JPG export and saved
thumbnail downloads.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from services import thumbnail as service

router = APIRouter(tags=["thumbnails"])

_MEDIA_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
}


def _raise_http(exc: service.ThumbnailError) -> None:
    detail = str(exc)
    lowered = detail.lower()
    status = 404 if ("not found" in lowered or "does not exist" in lowered) else 400
    raise HTTPException(status_code=status, detail=detail)


# --------------------------------------------------------------------- models
class FramesRequest(BaseModel):
    count: int = Field(default=6, ge=1, le=12)


class CaptureFrameRequest(BaseModel):
    time: float = Field(ge=0)
    clip_id: str | None = None


class CutoutRequest(BaseModel):
    asset: str = Field(min_length=1, max_length=400)


class LocalComposeRequest(BaseModel):
    source_asset: str = Field(min_length=1, max_length=400)
    aspect: str = "youtube"
    settings: dict[str, Any] = Field(default_factory=dict)


class AICloneRequest(BaseModel):
    source_asset: str = Field(min_length=1, max_length=400)
    aspect: str = "youtube"
    reference_filenames: list[str] = Field(default_factory=list)
    face_asset: str | None = None
    prompt: str = Field(default="", max_length=600)


class PresetRequest(BaseModel):
    id: str | None = None
    name: str = Field(min_length=1, max_length=80)
    spec: dict[str, Any]


class ExportRequest(BaseModel):
    image_base64: str = Field(min_length=16)
    aspect: str = "youtube"
    title: str | None = Field(default=None, max_length=120)
    clip_id: str | None = None
    mode: str | None = None
    spec: dict[str, Any] | None = None


# ---------------------------------------------------------- style references
@router.get("/api/thumbnails/references")
def get_style_references() -> dict[str, Any]:
    return {"references": service.list_style_references()}


@router.post("/api/thumbnails/references")
def upload_style_reference(file: UploadFile = File(...)) -> dict[str, Any]:
    try:
        data = file.file.read()
        entry = service.add_style_reference(file.filename or "reference.png", data)
    except service.ThumbnailError as exc:
        _raise_http(exc)
    return {"reference": entry, "references": service.list_style_references()}


@router.get("/api/thumbnails/references/{filename}")
def download_style_reference(filename: str) -> FileResponse:
    try:
        path = service._reference_path(filename)
    except service.ThumbnailError as exc:
        _raise_http(exc)
    if not path.is_file() or path.suffix.lower() not in service.STYLE_REFERENCE_EXTENSIONS:
        raise HTTPException(status_code=404, detail="Style reference not found")
    return FileResponse(path, media_type=_MEDIA_TYPES.get(path.suffix.lower(), "image/jpeg"))


@router.delete("/api/thumbnails/references/{filename}")
def remove_style_reference(filename: str) -> dict[str, Any]:
    try:
        return service.delete_style_reference(filename)
    except service.ThumbnailError as exc:
        _raise_http(exc)


# -------------------------------------------------------------------- presets
@router.get("/api/thumbnails/presets")
def get_presets() -> dict[str, Any]:
    return {"presets": service.list_presets()}


@router.post("/api/thumbnails/presets")
def create_or_update_preset(request: PresetRequest) -> dict[str, Any]:
    try:
        saved = service.save_preset(request.name, request.spec, request.id)
    except service.ThumbnailError as exc:
        _raise_http(exc)
    return {"preset": saved, "presets": service.list_presets()}


@router.delete("/api/thumbnails/presets/{preset_id}")
def remove_preset(preset_id: str) -> dict[str, Any]:
    try:
        return service.delete_preset(preset_id)
    except service.ThumbnailError as exc:
        _raise_http(exc)


# ---------------------------------------------------------------------- fonts
@router.get("/api/thumbnails/font-file/{filename}")
def get_font_file(filename: str) -> FileResponse:
    try:
        path = service.font_file_path(filename)
    except service.ThumbnailError as exc:
        _raise_http(exc)
    media_type = "font/ttf" if path.suffix.lower() == ".ttf" else "font/otf"
    return FileResponse(path, media_type=media_type)


# ------------------------------------------------------------- saved outputs
@router.get("/api/thumbnails/{project_id}/{filename}")
def download_thumbnail(project_id: str, filename: str) -> FileResponse:
    try:
        path = service.resolve_thumbnail_file(project_id, filename)
    except service.ThumbnailError as exc:
        _raise_http(exc)
    media_type = _MEDIA_TYPES.get(path.suffix.lower(), "application/octet-stream")
    return FileResponse(path, media_type=media_type, filename=path.name)


@router.delete("/api/thumbnails/{project_id}/{filename}")
def delete_thumbnail(project_id: str, filename: str) -> dict[str, Any]:
    try:
        return service.delete_project_thumbnail(project_id, filename)
    except service.ThumbnailError as exc:
        _raise_http(exc)


# ----------------------------------------------------------- project routes
@router.get("/api/projects/{project_id}/thumbnail-assets/{asset:path}")
def get_project_thumbnail_asset(project_id: str, asset: str) -> FileResponse:
    try:
        path = service._safe_asset_path(project_id, asset)
    except service.ThumbnailError as exc:
        _raise_http(exc)
    media_type = _MEDIA_TYPES.get(path.suffix.lower(), "application/octet-stream")
    return FileResponse(path, media_type=media_type)


@router.post("/api/projects/{project_id}/clips/{clip_id}/frames")
def extract_frames(
    project_id: str,
    clip_id: str,
    request: FramesRequest | None = None,
    count: int | None = None,
) -> dict[str, Any]:
    wanted = request.count if request is not None else (count if count is not None else 6)
    try:
        return service.extract_clip_frames(project_id, clip_id, wanted)
    except service.ThumbnailError as exc:
        _raise_http(exc)


@router.post("/api/projects/{project_id}/thumbnails/capture-frame")
def capture_frame(project_id: str, request: CaptureFrameRequest) -> dict[str, Any]:
    try:
        return {"project_id": project_id, "frame": service.capture_frame(project_id, request.time, request.clip_id)}
    except service.ThumbnailError as exc:
        _raise_http(exc)


@router.post("/api/projects/{project_id}/thumbnails/upload")
def upload_thumbnail_asset(project_id: str, file: UploadFile = File(...)) -> dict[str, Any]:
    try:
        data = file.file.read()
        asset = service.upload_project_asset(project_id, file.filename or "photo.png", data)
    except service.ThumbnailError as exc:
        _raise_http(exc)
    return {"asset": asset}


@router.post("/api/projects/{project_id}/thumbnails/cutout")
def create_cutout(project_id: str, request: CutoutRequest) -> dict[str, Any]:
    try:
        return {"cutout": service.make_cutout(project_id, request.asset)}
    except service.ThumbnailError as exc:
        _raise_http(exc)


@router.post("/api/projects/{project_id}/thumbnails/local-compose")
def compose_local(project_id: str, request: LocalComposeRequest) -> dict[str, Any]:
    try:
        return service.local_compose(project_id, request.source_asset, request.aspect, request.settings)
    except service.ThumbnailError as exc:
        _raise_http(exc)


@router.post("/api/projects/{project_id}/thumbnails/ai-clone")
def clone_ai_style(project_id: str, request: AICloneRequest) -> dict[str, Any]:
    try:
        return service.ai_style_clone(
            project_id,
            request.source_asset,
            request.aspect,
            request.reference_filenames,
            request.face_asset,
            request.prompt,
        )
    except service.ThumbnailError as exc:
        _raise_http(exc)


@router.post("/api/projects/{project_id}/thumbnails/export")
def export_thumbnail(project_id: str, request: ExportRequest) -> dict[str, Any]:
    try:
        return service.export_thumbnail(
            project_id,
            request.image_base64,
            request.aspect,
            request.title,
            request.clip_id,
            request.mode,
            request.spec,
        )
    except service.ThumbnailError as exc:
        _raise_http(exc)


@router.get("/api/projects/{project_id}/thumbnails")
def list_thumbnails(project_id: str) -> dict[str, Any]:
    try:
        service._project_or_raise(project_id)
        directory = service.thumbnails_output_dir(project_id)
        items = service.list_project_thumbnails(project_id)
    except service.ThumbnailError as exc:
        _raise_http(exc)
    return {"project_id": project_id, "output_dir": str(directory.resolve()), "thumbnails": items}
