"""Project ingestion pipelines: YouTube analysis-first flow, local path and uploads."""
from __future__ import annotations

import shutil
import urllib.request
from pathlib import Path
from typing import Any

from services.detector import DetectionParams, detect_highlights
from services.downloader import (
    DownloadError,
    download_audio_only,
    download_section,
    fetch_youtube_info,
)
from services.jobs import Job, jobs
from services.media import extract_analysis_audio, generate_thumbnail, probe_media
from services.projects import (
    create_project,
    load_project,
    mutate_project,
    now_iso,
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

    job.update(progress=pct(0.02), message="Reading media information...")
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

    job.update(progress=pct(0.05), message="Extracting audio for analysis...")
    extract_analysis_audio(
        source,
        audio_path,
        duration=duration,
        on_progress=jobs.progress_callback(job.id, pct(0.06), pct(0.68), "Extracting audio for analysis..."),
    )

    job.update(progress=pct(0.72), message="Building waveform overview...")
    wf = build_and_store_waveform(project_id, audio_path, duration)

    job.update(progress=pct(0.82), message="Generating preview thumbnail...")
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

    job.update(progress=pct(0.95), message="Finalizing project...")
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


def run_youtube_analyze(
    project_id: str,
    url: str,
    job: Job,
    params: DetectionParams | None = None,
) -> dict[str, Any]:
    """Worker: analyze a YouTube video without downloading the full video.

    Fetches metadata + the Most Replayed heatmap, downloads only the audio
    stream (low bitrate) for energy analysis, builds the analysis WAV +
    waveform, maps highlight moments, and immediately marks the project ready
    so the Timeline Editor opens with an embedded YouTube preview.
    """
    try:
        job.update(progress=2, message="Fetching video information...")
        info = fetch_youtube_info(url)
        directory = project_dir(project_id)
        create_project(
            {
                "id": project_id,
                "title": info["title"],
                "status": "processing",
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
                "analysis_only": True,
                "clip_media": {},
            }
        )

        job.update(progress=5, message="Downloading audio only (full video is not downloaded)...")
        audio_file = download_audio_only(
            info["webpage_url"],
            directory,
            filename="audio_only",
            on_progress=jobs.progress_callback(
                job.id, 5, 32, "Downloading audio only (full video is not downloaded)..."
            ),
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

        duration = float(info["duration"])
        audio_path = directory / "audio.wav"
        job.update(progress=34, message="Extracting analysis audio...")
        extract_analysis_audio(
            audio_file,
            audio_path,
            duration=duration,
            on_progress=jobs.progress_callback(job.id, 34, 56, "Extracting analysis audio..."),
        )
        # The low-bitrate audio stream is no longer needed once the mono
        # analysis WAV exists.
        try:
            audio_file.unlink(missing_ok=True)
        except OSError:
            pass

        job.update(progress=60, message="Building waveform overview...")
        wf = build_and_store_waveform(project_id, audio_path, duration)

        job.update(progress=72, message="Mapping highlight moments from audio spikes + heatmap...")
        detection = detect_highlights(
            str(audio_path),
            duration,
            params or DetectionParams(),
            info.get("heatmap") or [],
        )
        clips = detection["clips"]

        def _ready(p: dict[str, Any]) -> dict[str, Any]:
            return {
                **p,
                "status": "ready",
                "error": None,
                "duration": round(float(detection.get("duration") or duration), 3),
                "has_audio": True,
                "analysis_audio": "audio.wav",
                "waveform_points": wf.get("points"),
                "waveform_duration": wf.get("duration"),
                "clips": clips,
                "captions": {},
                "detection": {
                    "params": detection.get("params"),
                    "audio_peaks": detection.get("audio_peaks", 0),
                    "heatmap_used": detection.get("heatmap_used", False),
                },
                "analysis_only": True,
                "inputs": {
                    "duration": round(float(detection.get("duration") or duration), 3),
                    "width": 0,
                    "height": 0,
                    "fps": 0,
                },
            }

        project = mutate_project(project_id, _ready)
        job.update(
            progress=100,
            message=f"Moments mapped ({len(clips)} candidate clips) - open the Timeline Editor",
        )
        return {"project_id": project_id, "project": project, "clips": clips}
    except Exception as exc:
        mark_project_error(project_id, exc)
        raise


# Backwards-compatible name for any caller that still imports the old worker.
run_youtube_ingest = run_youtube_analyze


def _section_covers(entry: dict[str, Any], clip: dict[str, Any], directory: Path) -> bool:
    try:
        rel = entry.get("file")
        if not rel or not isinstance(rel, str):
            return False
        path = (directory / rel).resolve()
        if not path.is_file():
            return False
        start = float(entry.get("source_start", 0.0))
        end = float(entry.get("source_end", start))
        clip_start = float(clip["start"])
        clip_end = float(clip["end"])
        tolerance = 0.08
        return (
            end > start
            and clip_end > clip_start
            and clip_start >= start - tolerance
            and clip_end <= end + tolerance
        )
    except (TypeError, ValueError, OSError):
        return False


def run_download_sections(
    project_id: str,
    clip_ids: list[str] | None,
    job: Job,
) -> dict[str, Any]:
    """Worker: download only the selected clip ranges from YouTube.

    Uses yt-dlp's section download support (``--download-sections`` equivalent
    ``download_ranges`` + ``--force-keyframes-at-cuts`` + explicit
    ``--ffmpeg-location``) so multi-hour VODs are never downloaded in full.
    """
    project = load_project(project_id)
    if project is None:
        raise FileNotFoundError("Project not found")
    source_url = project.get("source_url") or project.get("original_url")
    if project.get("source_type") != "youtube" or not source_url:
        raise ValueError("Section downloading is only available for YouTube projects.")
    clips = project.get("clips") or []
    by_id = {c["id"]: c for c in clips}
    if clip_ids:
        missing = [cid for cid in clip_ids if cid not in by_id]
        if missing:
            raise ValueError(f"Unknown clip id(s): {', '.join(missing)}")
        selected = [by_id[cid] for cid in clip_ids]
    else:
        selected = [c for c in clips if c.get("selected", True)]
    if not selected:
        raise ValueError("No clips selected for download.")
    selected.sort(key=lambda c: (float(c["start"]), float(c["end"])))

    directory = project_dir(project_id)
    sections_dir = directory / "sections"
    sections_dir.mkdir(parents=True, exist_ok=True)
    media_map: dict[str, Any] = dict(project.get("clip_media") or {})
    total = len(selected)
    downloaded = 0
    skipped = 0

    for index, clip in enumerate(selected):
        job.check_cancelled()
        clip_id = str(clip["id"])
        label = clip.get("label") or "Clip"
        span = 100.0 / total
        base_pct = index * span
        existing = media_map.get(clip_id)
        if isinstance(existing, dict) and _section_covers(existing, clip, directory):
            skipped += 1
            job.update(
                progress=min(99.0, base_pct + span),
                message=f"[{index + 1}/{total}] Section already downloaded for '{label}'",
            )
            continue

        start = float(clip["start"])
        end = float(clip["end"])
        if end <= start:
            raise ValueError(f"Clip '{label}' has an invalid time range.")
        target_stem = clip_id
        for stale in sections_dir.glob(f"{target_stem}.*"):
            if stale.suffix.lower() not in {".json"}:
                try:
                    stale.unlink()
                except OSError:
                    pass

        job.update(
            progress=base_pct,
            message=f"[{index + 1}/{total}] Downloading section {start:.1f}s - {end:.1f}s for '{label}'...",
        )
        section_path = download_section(
            source_url,
            sections_dir,
            start,
            end,
            filename=target_stem,
            on_progress=jobs.progress_callback(
                job.id,
                base_pct,
                base_pct + span * 0.94,
                f"[{index + 1}/{total}] Downloading section for '{label}'...",
            ),
        )
        media_map[clip_id] = {
            "file": f"sections/{section_path.name}",
            "source_start": round(start, 3),
            "source_end": round(end, 3),
            "downloaded_at": now_iso(),
        }
        downloaded += 1

        patch: dict[str, Any] = {"clip_media": dict(media_map), "error": None}
        current = load_project(project_id) or project
        if not current.get("width") or not current.get("height"):
            try:
                info = probe_media(section_path)
                if info.get("has_video"):
                    patch.update(
                        {
                            "width": info.get("width") or current.get("width") or 0,
                            "height": info.get("height") or current.get("height") or 0,
                            "fps": info.get("fps") or current.get("fps") or 0,
                            "has_audio": bool(info.get("has_audio")),
                        }
                    )
            except Exception:
                pass
        mutate_project(project_id, lambda p, _patch=patch: {**p, **_patch})
        job.update(
            progress=min(99.0, base_pct + span),
            message=f"[{index + 1}/{total}] Downloaded section for '{label}'",
        )

    project = mutate_project(project_id, lambda p: {**p, "clip_media": dict(media_map), "error": None})
    message = f"Downloaded {downloaded} clip section(s)" + (f", {skipped} already saved" if skipped else "")
    job.update(progress=100, message=message)
    return {
        "project_id": project_id,
        "clip_ids": [c["id"] for c in selected],
        "clip_media": project.get("clip_media") or {},
        "downloaded": downloaded,
        "skipped": skipped,
    }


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
    "run_download_sections",
    "run_youtube_analyze",
    "run_youtube_ingest",
    "run_local_ingest",
    "run_upload_ingest",
    "cleanup_failed_upload",
]
