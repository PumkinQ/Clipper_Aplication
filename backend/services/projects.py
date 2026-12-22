"""Project workspace persistence.

Every project lives in ``backend/workspace/<project_id>/`` and is described by a
small ``project.json`` document.  Source videos for "local path" projects are
never copied into the workspace; only derived artifacts (analysis WAV, waveform,
thumbnail) are stored there.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from config import EXPORTS_DIR, MODELS_DIR, WORKSPACE_DIR

PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{3,64}$")
VIDEO_SUFFIXES = {".mp4", ".mkv", ".mov", ".webm", ".m4v", ".avi", ".ts"}
AUDIO_ONLY_SUFFIXES = {".mp3", ".m4a", ".wav", ".flac", ".ogg", ".opus"}

_store_lock = threading.RLock()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def new_project_id() -> str:
    return uuid.uuid4().hex[:12]


def validate_project_id(project_id: str) -> str:
    if not PROJECT_ID_RE.match(project_id or ""):
        raise ValueError("Invalid project id")
    return project_id


def project_dir(project_id: str) -> Path:
    validate_project_id(project_id)
    directory = WORKSPACE_DIR / project_id
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def existing_project_dir(project_id: str) -> Path | None:
    try:
        validate_project_id(project_id)
    except ValueError:
        return None
    directory = WORKSPACE_DIR / project_id
    return directory if directory.is_dir() else None


def project_json_path(project_id: str) -> Path:
    return project_dir(project_id) / "project.json"


def export_dir(project_id: str) -> Path:
    validate_project_id(project_id)
    directory = EXPORTS_DIR / project_id
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def ensure_workspace_root() -> None:
    WORKSPACE_DIR.mkdir(parents=True, exist_ok=True)
    EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
    MODELS_DIR.mkdir(parents=True, exist_ok=True)


def load_project(project_id: str) -> dict[str, Any] | None:
    """Load a project document or return None when it does not exist."""
    with _store_lock:
        path = existing_project_dir(project_id)
        if not path:
            return None
        json_path = path / "project.json"
        if not json_path.is_file():
            return None
        try:
            data = json.loads(json_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(data, dict):
            return None
        data.setdefault("id", project_id)
        data.setdefault("clips", [])
        data.setdefault("captions", {})
        data.setdefault("exports", [])
        data.setdefault("heatmap", [])
        return data


def save_project(project: dict[str, Any]) -> dict[str, Any]:
    """Persist a project document atomically."""
    project_id = validate_project_id(str(project.get("id", "")))
    with _store_lock:
        directory = project_dir(project_id)
        project["updated_at"] = now_iso()
        target = directory / "project.json"
        tmp = directory / "project.json.tmp"
        tmp.write_text(json.dumps(project, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, target)
        return project


def mutate_project(project_id: str, mutator: Callable[[dict[str, Any]], Any]) -> dict[str, Any]:
    """Thread-safe read-modify-write helper for project documents."""
    with _store_lock:
        project = load_project(project_id)
        if project is None:
            raise FileNotFoundError(f"Project {project_id} not found")
        result = mutator(project)
        if isinstance(result, dict):
            project = result
        save_project(project)
        return project


def create_project(doc: dict[str, Any]) -> dict[str, Any]:
    project_id = validate_project_id(str(doc.get("id") or new_project_id()))
    directory = project_dir(project_id)
    doc["id"] = project_id
    doc.setdefault("title", "Untitled project")
    doc.setdefault("status", "processing")
    doc.setdefault("clips", [])
    doc.setdefault("captions", {})
    doc.setdefault("exports", [])
    doc.setdefault("heatmap", [])
    doc.setdefault("error", None)
    doc.setdefault("created_at", now_iso())
    doc["updated_at"] = doc["created_at"]
    (directory / "project.json").write_text(json.dumps(doc, indent=2, ensure_ascii=False), encoding="utf-8")
    return doc


def list_projects() -> list[dict[str, Any]]:
    """Return lightweight project summaries, newest first."""
    ensure_workspace_root()
    summaries: list[dict[str, Any]] = []
    for directory in WORKSPACE_DIR.iterdir():
        if not directory.is_dir() or not PROJECT_ID_RE.match(directory.name):
            continue
        json_path = directory / "project.json"
        if not json_path.is_file():
            continue
        try:
            project = json.loads(json_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        summaries.append(
            {
                "id": project.get("id", directory.name),
                "title": project.get("title", "Untitled project"),
                "source_type": project.get("source_type"),
                "status": project.get("status", "ready"),
                "duration": project.get("duration", 0),
                "thumbnail": project.get("thumbnail"),
                "created_at": project.get("created_at"),
                "updated_at": project.get("updated_at"),
                "clip_count": len(project.get("clips") or []),
                "export_count": len(project.get("exports") or []),
            }
        )
    summaries.sort(key=lambda p: p.get("updated_at") or "", reverse=True)
    return summaries


def delete_project(project_id: str) -> bool:
    with _store_lock:
        directory = existing_project_dir(project_id)
        if not directory:
            return False
        shutil.rmtree(directory, ignore_errors=True)
        return True


# --------------------------------------------------------------------- media paths
def video_path_for(project: dict[str, Any]) -> Path | None:
    """Resolve the playable source video (workspace file or original local path)."""
    directory = existing_project_dir(project["id"])
    if not directory:
        return None
    video_file = project.get("video_file")
    if video_file:
        candidate = (directory / video_file).resolve()
        if candidate.is_file():
            return candidate
    source_path = project.get("source_path")
    if source_path:
        candidate = Path(source_path)
        if candidate.is_file():
            return candidate
    return None


def clip_media_path(project: dict[str, Any], clip: dict[str, Any]) -> dict[str, Any] | None:
    """Resolve a downloaded section file for a clip, if it covers the clip range.

    Analyze-first YouTube projects don't keep the full video around; instead
    only the selected clip ranges are downloaded into ``workspace/<id>/sections``
    with yt-dlp.  Returned ``offset`` is the seek position inside that section
    file corresponding to the clip's start time.
    """
    directory = existing_project_dir(project.get("id", ""))
    if not directory:
        return None
    media_map = project.get("clip_media") or {}
    if not isinstance(media_map, dict):
        return None
    entry = media_map.get(clip.get("id"))
    if not isinstance(entry, dict):
        return None
    rel = entry.get("file")
    if not rel or not isinstance(rel, str):
        return None
    try:
        root = directory.resolve()
        candidate = (root / rel).resolve()
        candidate.relative_to(root)
    except (OSError, ValueError):
        return None
    if not candidate.is_file():
        return None
    try:
        source_start = float(entry.get("source_start", 0.0))
        source_end = float(entry.get("source_end", source_start))
        clip_start = float(clip.get("start", 0.0))
        clip_end = float(clip.get("end", clip_start))
    except (TypeError, ValueError):
        return None
    if source_end <= source_start or clip_end <= clip_start:
        return None
    tolerance = 0.08
    if clip_start < source_start - tolerance or clip_end > source_end + tolerance:
        return None
    return {
        "path": candidate,
        "offset": max(0.0, clip_start - source_start),
        "source_start": source_start,
        "source_end": source_end,
    }


def clip_source_bounds(project: dict[str, Any], clip: dict[str, Any]) -> tuple[float, float]:
    """Available source-timeline range a clip may be extended into."""
    clip_start = float(clip.get("start", 0.0))
    clip_end = float(clip.get("end", clip_start))
    duration = float(project.get("duration") or 0)
    if video_path_for(project) is not None:
        return 0.0, duration if duration > 0 else clip_end
    section = clip_media_path(project, clip)
    if section is not None:
        return float(section.get("source_start", 0.0)), float(section.get("source_end", clip_end))
    return clip_start, clip_end


def analysis_audio_path(project: dict[str, Any]) -> Path | None:
    directory = existing_project_dir(project["id"])
    if not directory:
        return None
    name = project.get("analysis_audio") or "audio.wav"
    candidate = directory / name
    return candidate if candidate.is_file() else None


def music_path_for(project: dict[str, Any]) -> Path | None:
    """Resolve the project's background music (uploaded workspace copy or local path)."""
    meta = project.get("music")
    if not isinstance(meta, dict):
        return None
    directory = existing_project_dir(project.get("id", ""))
    rel = meta.get("file")
    if directory is not None and rel and isinstance(rel, str):
        try:
            root = directory.resolve()
            candidate = (root / rel).resolve()
            candidate.relative_to(root)
            if candidate.is_file():
                return candidate
        except (OSError, ValueError):
            pass
    raw_path = meta.get("path")
    if raw_path and isinstance(raw_path, str):
        candidate = Path(raw_path)
        if candidate.is_file():
            return candidate
    return None


def thumbnail_path(project: dict[str, Any]) -> Path | None:
    directory = existing_project_dir(project["id"])
    if not directory:
        return None
    candidate = directory / "thumbnail.jpg"
    return candidate if candidate.is_file() else None


def waveform_path(project_id: str) -> Path:
    return existing_project_dir(project_id) / "waveform.json"  # type: ignore[operator]
