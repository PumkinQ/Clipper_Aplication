"""Auto-caption endpoints: transcription jobs and caption editing."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from services.jobs import jobs
from services.projects import load_project, mutate_project, now_iso
from services.transcriber import (
    TranscribeRequest,
    normalize_edited_segments,
    transcribe_project_clips,
)

router = APIRouter(prefix="/api/projects/{project_id}", tags=["captions"])


class CaptionSegmentInput(BaseModel):
    id: str | None = None
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    text: str = ""
    words: list[dict[str, Any]] | None = None


class CaptionUpdate(BaseModel):
    segments: list[CaptionSegmentInput]
    language: str | None = Field(default=None, max_length=16)


def _require(project_id: str) -> dict[str, Any]:
    project = load_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def _sanitize_bounds(segments: list[dict[str, Any]], duration: float) -> list[dict[str, Any]]:
    """Clamp caption segments to the project bounds and resolve tiny overlaps."""
    if duration <= 0:
        return segments
    cleaned: list[dict[str, Any]] = []
    prev_end = 0.0
    for seg in segments:
        start = max(0.0, min(float(seg["start"]), duration))
        end = max(0.0, min(float(seg["end"]), duration))
        if start < prev_end:
            if prev_end - start <= 0.06:
                start = prev_end
            else:
                raise HTTPException(status_code=400, detail="Caption segments cannot overlap.")
        if end - start < 0.05:
            continue
        shifted = dict(seg)
        shifted["start"] = round(start, 3)
        shifted["end"] = round(end, 3)
        if seg.get("words"):
            words = []
            for word in seg["words"]:
                w_start = max(start, min(float(word["start"]), end))
                w_end = max(w_start + 0.01, min(float(word["end"]), end))
                words.append({**word, "start": round(w_start, 3), "end": round(min(w_end, end), 3)})
            shifted["words"] = words
        cleaned.append(shifted)
        prev_end = end
    return cleaned


@router.post("/transcribe")
def start_transcription(project_id: str, request: TranscribeRequest) -> dict[str, Any]:
    """Start a background job that transcribes the selected clips with faster-whisper."""
    project = _require(project_id)
    if project.get("status") != "ready":
        raise HTTPException(status_code=400, detail="Project is not ready yet.")
    if not (project.get("clips") or []):
        raise HTTPException(status_code=400, detail="No clips available. Detect or add clips first.")
    job = jobs.submit(
        "transcribe_clips",
        project_id,
        lambda j: transcribe_project_clips(project_id, request, j),
        message="Queued caption transcription",
    )
    return {"project_id": project_id, "job": job.to_dict()}


@router.get("/captions")
def get_captions(project_id: str) -> dict[str, Any]:
    project = _require(project_id)
    return project.get("captions") or {}


@router.put("/clips/{clip_id}/captions")
def update_clip_captions(project_id: str, clip_id: str, payload: CaptionUpdate) -> dict[str, Any]:
    """Save manually edited caption segments for a clip."""
    project = _require(project_id)
    clip = next((c for c in (project.get("clips") or []) if c["id"] == clip_id), None)
    if clip is None:
        raise HTTPException(status_code=404, detail="Clip not found")
    existing = (project.get("captions") or {}).get(clip_id) or {}
    try:
        segments = normalize_edited_segments(
            [segment.model_dump() for segment in payload.segments],
            existing.get("segments"),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    segments = _sanitize_bounds(segments, float(project.get("duration") or 0))

    existing_created = existing.get("created_at") or now_iso()
    doc: dict[str, Any] = {
        "clip_id": clip_id,
        "language": (payload.language or existing.get("language") or "unknown"),
        "language_probability": existing.get("language_probability", 0.0),
        "segments": segments,
        "model": existing.get("model") or "manual",
        "device": existing.get("device") or "n/a",
        "compute_type": existing.get("compute_type") or "n/a",
        "clip_start": clip["start"],
        "clip_end": clip["end"],
        "created_at": existing_created,
        "updated_at": now_iso(),
        "edited": True,
    }

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        captions = dict(p.get("captions") or {})
        captions[clip_id] = doc
        p["captions"] = captions
        return p

    mutate_project(project_id, _apply)
    return {"clip_id": clip_id, "caption": doc}


@router.delete("/clips/{clip_id}/captions")
def delete_clip_captions(project_id: str, clip_id: str) -> dict[str, Any]:
    project = _require(project_id)
    existing = project.get("captions") or {}
    if clip_id not in existing:
        return {"removed": False, "clip_id": clip_id}

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        captions = dict(p.get("captions") or {})
        captions.pop(clip_id, None)
        p["captions"] = captions
        return p

    mutate_project(project_id, _apply)
    return {"removed": True, "clip_id": clip_id}
