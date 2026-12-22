"""Export endpoints: render jobs, downloads, export listing and folder opening."""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from services.jobs import jobs
from services.projects import export_dir, load_project, mutate_project, video_path_for
from services.renderer import ExportRequest, render_project_export

router = APIRouter(tags=["exports"])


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
        items.append(item)
    return items


@router.post("/api/projects/{project_id}/export")
def start_export(project_id: str, request: ExportRequest) -> dict[str, Any]:
    """Start a background render job (individual clips or merged compilation)."""
    project = _require(project_id)
    if project.get("status") != "ready":
        raise HTTPException(status_code=400, detail="Project is not ready yet.")
    if video_path_for(project) is None:
        raise HTTPException(status_code=400, detail="Source video file is missing.")
    if not (project.get("clips") or []):
        raise HTTPException(status_code=400, detail="No clips available. Detect or add clips first.")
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
    }


@router.get("/api/exports/{project_id}/{filename}")
def download_export(project_id: str, filename: str) -> FileResponse:
    _require(project_id)
    path = _safe_export_file(project_id, filename)
    return FileResponse(path, media_type="video/mp4", filename=filename)


@router.delete("/api/exports/{project_id}/{filename}")
def delete_export(project_id: str, filename: str) -> dict[str, Any]:
    project = _require(project_id)
    path = export_dir(project_id) / filename
    if filename != Path(filename).name or not path.is_file():
        raise HTTPException(status_code=404, detail="Export file not found")
    try:
        path.unlink()
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Could not delete file: {exc}") from exc

    def _apply(p: dict[str, Any]) -> dict[str, Any]:
        p["exports"] = [e for e in (p.get("exports") or []) if e.get("filename") != filename]
        return p

    project = mutate_project(project_id, _apply)
    return {"deleted": True, "filename": filename, "exports": _serialize_exports(project)}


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
