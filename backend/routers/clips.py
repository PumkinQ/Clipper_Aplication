"""Clip list CRUD + highlight detection job endpoints."""
from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, model_validator

from services.detector import DetectionParams, detect_from_project
from services.jobs import jobs
from services.projects import load_project, mutate_project, save_project

router = APIRouter(prefix="/api/projects/{project_id}/clips", tags=["clips"])

MIN_CLIP_LENGTH = 0.5


class ClipModel(BaseModel):
    id: str | None = None
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    score: float = Field(default=0.5, ge=0, le=1)
    selected: bool = True
    label: str = Field(default="Custom clip", max_length=80)

    @model_validator(mode="after")
    def _check_range(self) -> "ClipModel":
        if self.end - self.start < MIN_CLIP_LENGTH:
            raise ValueError(f"Clip must be at least {MIN_CLIP_LENGTH} seconds long")
        return self


class ClipListUpdate(BaseModel):
    clips: list[ClipModel]


class ClipCreate(BaseModel):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    label: str | None = Field(default=None, max_length=80)
    score: float | None = Field(default=None, ge=0, le=1)
    selected: bool = True


class ClipPatch(BaseModel):
    start: float | None = Field(default=None, ge=0)
    end: float | None = Field(default=None, gt=0)
    selected: bool | None = None
    label: str | None = Field(default=None, max_length=80)
    score: float | None = Field(default=None, ge=0, le=1)


class ClipReorder(BaseModel):
    clip_ids: list[str]


def _require(project_id: str) -> dict[str, Any]:
    project = load_project(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def detect_job(project_id: str, params: DetectionParams, job) -> dict[str, Any]:
    """Worker that runs highlight detection and stores the resulting clips."""
    try:
        job.update(progress=8, message="Loading analysis audio…")
        project = _require(project_id)
        job.update(progress=25, message="Analyzing audio energy peaks…")
        result = detect_from_project(project, params)
        job.update(progress=85, message="Saving candidate clips…")
        clips = result["clips"]

        def _apply(p: dict[str, Any]) -> dict[str, Any]:
            p["clips"] = clips
            keep_ids = {c["id"] for c in clips}
            p["captions"] = {k: v for k, v in (p.get("captions") or {}).items() if k in keep_ids}
            p["detection"] = {"params": params.model_dump(), "audio_peaks": result["audio_peaks"], "heatmap_used": result["heatmap_used"]}
            return p

        mutate_project(project_id, _apply)
        job.update(progress=100, message=f"Detected {len(clips)} clip(s)")
        return result
    except ValueError as exc:
        raise exc


@router.get("")
def list_clips(project_id: str) -> list[dict[str, Any]]:
    project = _require(project_id)
    return project.get("clips") or []


def _queue_detection(project_id: str, params: DetectionParams, message: str) -> dict[str, Any]:
    _require(project_id)
    job = jobs.submit(
        "detect_highlights",
        project_id,
        lambda j: detect_job(project_id, params, j),
        message=message,
    )
    return {"project_id": project_id, "job": job.to_dict()}


@router.post("/detect")
def start_detection(project_id: str, params: DetectionParams) -> dict[str, Any]:
    return _queue_detection(project_id, params, "Queued highlight detection")


@router.post("/re-detect")
def redetect_highlights(project_id: str, params: DetectionParams) -> dict[str, Any]:
    """Re-run highlight detection with updated params, replacing existing clips."""
    return _queue_detection(project_id, params, "Queued highlight re-detection")


def _normalize_clips(raw_clips: list[ClipModel], duration: float) -> list[dict[str, Any]]:
    """Validate bounds, reject overlaps and preserve the submitted order.

    The list order is the compilation/export order chosen by the user, so it is
    intentionally NOT sorted chronologically here; overlap validation runs over
    a chronologically sorted copy.
    """
    normalized: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for clip in raw_clips:
        if duration > 0 and clip.end > duration + 0.05:
            raise HTTPException(status_code=400, detail="Clip end time is beyond the end of the video")
        if duration > 0 and clip.start > duration:
            raise HTTPException(status_code=400, detail="Clip start time is beyond the end of the video")
        clip_id = clip.id or f"clip_{uuid.uuid4().hex[:8]}"
        if clip_id in seen_ids:
            clip_id = f"clip_{uuid.uuid4().hex[:8]}"
        seen_ids.add(clip_id)
        end = min(clip.end, duration) if duration > 0 else clip.end
        normalized.append(
            {
                "id": clip_id,
                "start": round(float(clip.start), 3),
                "end": round(float(end), 3),
                "score": round(float(clip.score), 3),
                "selected": bool(clip.selected),
                "label": (clip.label or "Custom clip").strip()[:80] or "Custom clip",
            }
        )
    chronological = sorted(normalized, key=lambda c: (c["start"], c["end"]))
    for previous, current in zip(chronological, chronological[1:]):
        if current["start"] < previous["end"] - 0.011:
            raise HTTPException(
                status_code=400,
                detail=f"Clips overlap: '{previous['label']}' ends at {previous['end']:.2f}s but '{current['label']}' starts at {current['start']:.2f}s",
            )
    return normalized


@router.put("")
def replace_clips(project_id: str, payload: ClipListUpdate) -> dict[str, Any]:
    project = _require(project_id)
    if len(payload.clips) > 200:
        raise HTTPException(status_code=400, detail="Too many clips (max 200)")
    clips = _normalize_clips(payload.clips, float(project.get("duration") or 0))

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["clips"] = clips
        keep_ids = {c["id"] for c in clips}
        p["captions"] = {k: v for k, v in (p.get("captions") or {}).items() if k in keep_ids}
        return p

    project = mutate_project(project_id, _apply)
    return {"clips": project["clips"], "captions": project.get("captions") or {}}


@router.post("/reorder")
def reorder_clips(project_id: str, payload: ClipReorder) -> dict[str, Any]:
    """Persist the user's compilation order for clips."""
    project = _require(project_id)
    existing = project.get("clips") or []
    by_id = {c["id"]: c for c in existing}
    if len(payload.clip_ids) != len(existing) or set(payload.clip_ids) != set(by_id):
        raise HTTPException(
            status_code=400,
            detail="clip_ids must contain every existing clip id exactly once.",
        )
    ordered = [by_id[cid] for cid in payload.clip_ids]

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["clips"] = ordered
        return p

    project = mutate_project(project_id, _apply)
    return {"clips": project["clips"]}


@router.post("")
def add_clip(project_id: str, payload: ClipCreate) -> dict[str, Any]:
    project = _require(project_id)
    duration = float(project.get("duration") or 0)
    if duration > 0 and payload.end > duration + 0.05:
        raise HTTPException(status_code=400, detail="Clip end time is beyond the end of the video")
    existing = project.get("clips") or []
    label = (payload.label or f"Custom clip {len(existing) + 1}").strip()[:80]
    new_clip = {
        "id": f"clip_{uuid.uuid4().hex[:8]}",
        "start": round(float(payload.start), 3),
        "end": round(min(float(payload.end), duration) if duration > 0 else float(payload.end), 3),
        "score": round(float(payload.score if payload.score is not None else 0.5), 3),
        "selected": bool(payload.selected),
        "label": label,
    }
    combined = [ClipModel(**c) for c in existing] + [ClipModel(**new_clip)]
    clips = _normalize_clips(combined, duration)
    created = next(c for c in clips if c["id"] == new_clip["id"])

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["clips"] = clips
        return p

    project = mutate_project(project_id, _apply)
    return {"clip": created, "clips": project["clips"]}


@router.patch("/{clip_id}")
def update_clip(project_id: str, clip_id: str, patch: ClipPatch) -> dict[str, Any]:
    project = _require(project_id)
    duration = float(project.get("duration") or 0)
    existing = project.get("clips") or []
    if not any(c["id"] == clip_id for c in existing):
        raise HTTPException(status_code=404, detail="Clip not found")
    updated_models: list[ClipModel] = []
    for clip in existing:
        data = {k: clip[k] for k in ("id", "start", "end", "score", "selected", "label") if k in clip}
        if clip["id"] == clip_id:
            for field in ("start", "end", "selected", "label", "score"):
                value = getattr(patch, field)
                if value is not None:
                    data[field] = value
        updated_models.append(ClipModel(**data))
    clips = _normalize_clips(updated_models, duration)
    updated = next(c for c in clips if c["id"] == clip_id)

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["clips"] = clips
        return p

    project = mutate_project(project_id, _apply)
    return {"clip": updated, "clips": project["clips"]}


@router.delete("/{clip_id}")
def delete_clip(project_id: str, clip_id: str) -> dict[str, Any]:
    project = _require(project_id)
    existing = project.get("clips") or []
    remaining = [c for c in existing if c["id"] != clip_id]
    if len(remaining) == len(existing):
        raise HTTPException(status_code=404, detail="Clip not found")

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["clips"] = remaining
        (p.get("captions") or {}).pop(clip_id, None)
        return p

    project = mutate_project(project_id, _apply)
    return {"clips": project["clips"], "clips_removed": [clip_id]}
