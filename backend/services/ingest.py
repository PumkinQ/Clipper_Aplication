"""Project ingestion pipelines: YouTube VOD, local path and uploaded files."""
from __future__ import annotations

import shutil
import urllib.request
from pathlib import Path
from typing import Any

from services.downloader import DownloadError, fetch_youtube_info, download_youtube_video
from services.jobs import Job, jobs
from services.media import extract_analysis_audio, generate_thumbnail, probe_media
from services.projects import (
    create_project,
    load_project,
    mutate_project,
    project_dir,
    save_project,
    validate_project_id,
    video_path_for,
)
from services.waveform import build_and_store_waveform


def mark_project_error(project_id: str, error: Exception | str) -> None:
    try:
        project = load_project(project_id)
        if project is not None:
            project["status"] = "error"
            project["error"] = str(error)
            save_project(project)
    except Exception:
        pass


def _download_thumbnail(url: str | None, destination: Path) -> bool:
    if not url:
        return False
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 ClipperAplication"})
        with urllib.request.urlopen(request, timeout=20) as response:
            data = response.read(5 * 1024 * 1024)
            content_type = response.headers.get("Content-Type", "")
        if not data:
            return False
        if content_type and not content_type.startswith("image/"):
            return False
        destination.write_bytes(data)
        return True
    except Exception:
        return False


def finalize_project_media(
    project_id: str,
    job: Job,
    *,
    start_pct: float = 0.0,
    end_pct: float = 100.0,
) -> dict[str, Any]:
    """Probe source video, extract analysis audio, waveform and thumbnail."""
    validate_project_id(project_id)
    project = load_project(project_id)
    if project is None:
        raise FileNotFoundError("Project record was not created")
    source = video_path_for(project)
    if source is None:
        raise FileNotFoundError("Source video file is missing")

    span = max(1.0, end_pct - start_pct)

    def pct(fraction: float) -> float:
        return start_pct + span * max(0.0, min(1.0, fraction))

    job.update(progress=pct(0.02), message="Reading media information…")
    info = probe_media(source)
    if not info.get("has_video"):
        raise ValueError("The selected file has no video stream.")
    duration = float(info.get("duration") or 0)
    if duration <= 0:
        raise ValueError("Could not determine the media duration.")

    project = mutate_project(
        project_id,
        lambda p: {
            **p,
            "duration": round(duration, 3),
            "width": info.get("width") or 0,
            "height": info.get("height") or 0,
            "fps": info.get("fps") or 0,
            "has_audio": bool(info.get("has_audio")),
            "video_codec": info.get("video_codec"),
            "audio_codec": info.get("audio_codec"),
            "file_size": info.get("size") or 0,
            "source_format": info.get("format"),
            "analysis_audio": "audio.wav",
            "status": "processing",
            "error": None,
        },
    )

    directory = project_dir(project_id)
    audio_path = directory / "audio.wav"
    if not info.get("has_audio"):
        raise ValueError("The video has no audio track, so highlights and captions cannot be generated.")

    job.update(progress=pct(0.05), message="Extracting audio for analysis…")
    extract_analysis_audio(
        source,
        audio_path,
        duration=duration,
        on_progress=jobs.progress_callback(job.id, pct(0.06), pct(0.68), "Extracting audio for analysis…"),
    )

    job.update(progress=pct(0.72), message="Building waveform overview…")
    wf = build_and_store_waveform(project_id, audio_path, duration)

    job.update(progress=pct(0.82), message="Generating preview thumbnail…")
    thumb_path = directory / "thumbnail.jpg"
    if not thumb_path.is_file():
        if generate_thumbnail(source, thumb_path, at=min(2.0, max(0.0, duration * 0.1))):
            project = mutate_project(
                project_id,
                lambda p: {**p, "thumbnail": f"/api/projects/{project_id}/thumbnail?t={int(thumb_path.stat().st_mtime)}"},
            )
    elif not project.get("thumbnail"):
        project = mutate_project(
            project_id,
            lambda p: {**p, "thumbnail": f"/api/projects/{project_id}/thumbnail?t={int(thumb_path.stat().st_mtime)}"},
        )

    job.update(progress=pct(0.95), message="Finalizing project…")
    project = mutate_project(
        project_id,
        lambda p: {
            **p,
            "status": "ready",
            "error": None,
            "waveform_points": wf.get("points"),
            "waveform_duration": wf.get("duration"),
            "inputs": {
                "duration": round(duration, 3),
                "width": info.get("width") or 0,
                "height": info.get("height") or 0,
                "fps": info.get("fps") or 0,
            },
        },
    )
    return project


def run_youtube_ingest(project_id: str, url: str, job: Job) -> dict[str, Any]:
    """Worker: fetch metadata, download video with yt-dlp and finalize the project."""
    try:
        job.update(progress=2, message="Fetching video information…")
        info = fetch_youtube_info(url)
        directory = project_dir(project_id)
        create_project(
            {
                "id": project_id,
                "title": info["title"],
                "status": "downloading",
                "source_type": "youtube",
                "source_url": info["webpage_url"],
                "original_url": url,
                "uploader": info.get("uploader"),
                "youtube_id": info.get("id"),
                "source_path": None,
                "video_file": None,
                "duration": round(float(info["duration"]), 3),
                "width": 0,
                "height": 0,
                "fps": 0,
                "thumbnail": info.get("thumbnail"),
                "heatmap": info.get("heatmap") or [],
                "upload_date": info.get("upload_date"),
                "view_count": info.get("view_count"),
            }
        )

        job.update(progress=5, message="Downloading video…")
        source = download_youtube_video(
            info["webpage_url"],
            directory,
            on_progress=jobs.progress_callback(job.id, 5, 66, "Downloading video…"),
        )
        mutate_project(
            project_id,
            lambda p: {
                **p,
                "video_file": source.name,
                "file_size": source.stat().st_size,
                "status": "processing",
            },
        )
        thumb_path = directory / "thumbnail.jpg"
        if _download_thumbnail(info.get("thumbnail"), thumb_path):
            mutate_project(
                project_id,
                lambda p: {
                    **p,
                    "thumbnail": f"/api/projects/{project_id}/thumbnail?t={int(thumb_path.stat().st_mtime)}",
                },
            )

        project = finalize_project_media(project_id, job, start_pct=66, end_pct=100)
        job.update(progress=100, message="Ready")
        return {"project_id": project_id, "project": project}
    except Exception as exc:
        mark_project_error(project_id, exc)
        raise


def run_local_ingest(project_id: str, source_path: str, job: Job) -> dict[str, Any]:
    """Worker: reference an existing local file without copying it."""
    try:
        source = Path(source_path)
        create_project(
            {
                "id": project_id,
                "title": source.stem or "Local recording",
                "status": "processing",
                "source_type": "local_path",
                "source_path": str(source),
                "video_file": None,
                "source_url": None,
                "thumbnail": None,
                "heatmap": [],
                "duration": 0,
            }
        )
        project = finalize_project_media(project_id, job, start_pct=0, end_pct=100)
        job.update(progress=100, message="Ready")
        return {"project_id": project_id, "project": project}
    except Exception as exc:
        mark_project_error(project_id, exc)
        raise


def run_upload_ingest(project_id: str, saved_path: str, title: str, job: Job) -> dict[str, Any]:
    """Worker: finalize a video that was already uploaded into the workspace."""
    try:
        saved = Path(saved_path)
        create_project(
            {
                "id": project_id,
                "title": title or saved.stem or "Uploaded video",
                "status": "processing",
                "source_type": "upload",
                "source_path": None,
                "video_file": saved.name,
                "source_url": None,
                "thumbnail": None,
                "heatmap": [],
                "duration": 0,
            }
        )
        project = finalize_project_media(project_id, job, start_pct=0, end_pct=100)
        job.update(progress=100, message="Ready")
        return {"project_id": project_id, "project": project}
    except Exception as exc:
        mark_project_error(project_id, exc)
        raise


def cleanup_failed_upload(project_id: str) -> None:
    try:
        shutil.rmtree(project_dir(project_id), ignore_errors=True)
    except Exception:
        pass


__all__ = [
    "DownloadError",
    "finalize_project_media",
    "mark_project_error",
    "run_youtube_ingest",
    "run_local_ingest",
    "run_upload_ingest",
    "cleanup_failed_upload",
]
