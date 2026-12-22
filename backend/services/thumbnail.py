"""Hybrid Thumbnail Generator backend service.

Two visual-base modes are supported:

* ``local`` - 100% offline compositor built on Pillow/OpenCV (+ optional
  ``rembg`` subject cutout) with background enhancement, vignette, blur and
  subject cutout helpers.
* ``ai``    - AI Style Clone using the user's Gemini API key (with optional
  OpenAI / Fal fallbacks) and 2-5 uploaded style reference thumbnails.  The
  prompt explicitly forbids rendering text so titles are always added in the
  interactive canvas editor.

Candidate keyframes are grabbed with FFmpeg and scored for sharpness, contrast
and brightness so the UI is offered the most usable frames first.  All assets,
style references, presets and exported PNG/JPG files stay local to the machine.
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

import numpy as np
import requests
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps

try:  # OpenCV gives us Laplacian sharpness and a reliable cutout fallback.
    import cv2  # type: ignore
except Exception:  # pragma: no cover - Pillow/numpy fallbacks cover this
    cv2 = None

from config import (
    FONTS_DIR,
    THUMBNAIL_PRESETS_PATH,
    THUMBNAIL_STYLES_DIR,
    ensure_directories,
    load_config,
)
from services.media import get_ffmpeg, run_command
from services.projects import (
    clip_media_path,
    export_dir,
    load_project,
    mutate_project,
    now_iso,
    video_path_for,
)

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
STYLE_REFERENCE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
THUMBNAIL_ASPECTS: dict[str, tuple[int, int]] = {
    "youtube": (1280, 720),
    "shorts": (1080, 1920),
}
MAX_JPG_BYTES = 2_000_000
MAX_IMAGE_UPLOAD_BYTES = 15 * 1024 * 1024
MAX_REFERENCE_BYTES = 12 * 1024 * 1024
MAX_PRESETS = 100

_ASSET_LOCK = threading.RLock()
_PRESET_LOCK = threading.RLock()
_REMBG_SESSION: Any = None
_REMBG_FAILED = False
_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_-]+")
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._ -]+")


class ThumbnailError(RuntimeError):
    """User-facing thumbnail generation error."""


# --------------------------------------------------------------------- helpers
def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _normalize_aspect(aspect: str | None) -> str:
    value = (aspect or "youtube").strip().lower()
    if value in {"youtube", "16:9", "landscape", "horizontal"}:
        return "youtube"
    if value in {"shorts", "reels", "tiktok", "9:16", "vertical"}:
        return "shorts"
    raise ThumbnailError("aspect must be 'youtube' (1280x720) or 'shorts' (1080x1920)")


def aspect_dimensions(aspect: str | None) -> tuple[int, int]:
    return THUMBNAIL_ASPECTS[_normalize_aspect(aspect)]


def _project_or_raise(project_id: str) -> dict[str, Any]:
    project = load_project(project_id)
    if project is None:
        raise ThumbnailError("Project not found")
    return project


def _find_clip(project: dict[str, Any], clip_id: str) -> dict[str, Any]:
    for clip in project.get("clips") or []:
        if str(clip.get("id")) == str(clip_id):
            return clip
    raise ThumbnailError("Clip not found")


def _safe_id(value: str, label: str = "id") -> str:
    cleaned = _SAFE_ID_RE.sub("_", (value or "").strip())
    if not cleaned:
        raise ThumbnailError(f"Invalid {label}")
    return cleaned[:80]


def assets_dir(project_id: str) -> Path:
    from services.projects import project_dir

    directory = project_dir(project_id) / "thumbnail_assets"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def _safe_asset_path(project_id: str, asset: str) -> Path:
    raw = (asset or "").replace("\\", "/").strip().lstrip("/")
    if not raw or ".." in raw.split("/") or raw.startswith("_tmp/"):
        raise ThumbnailError("Invalid thumbnail asset path")
    root = assets_dir(project_id).resolve()
    candidate = (root / raw).resolve()
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise ThumbnailError("Invalid thumbnail asset path") from exc
    if not candidate.is_file():
        raise ThumbnailError("Thumbnail asset not found")
    return candidate


def _rel_asset(project_id: str, path: Path) -> str:
    root = assets_dir(project_id).resolve()
    return path.resolve().relative_to(root).as_posix()


def asset_url(project_id: str, asset: str, version: str | int | None = None) -> str:
    url = f"/api/projects/{quote(project_id)}/thumbnail-assets/{quote(asset)}"
    if version is not None:
        url += f"?v={quote(str(version))}"
    return url


def _asset_info(project_id: str, path: Path, *, extra: dict[str, Any] | None = None, version: bool = False) -> dict[str, Any]:
    rel = _rel_asset(project_id, path)
    info: dict[str, Any] = {"asset": rel, "url": asset_url(project_id, rel, path.stat().st_mtime_ns if version else None)}
    try:
        with Image.open(path) as img:
            info["width"], info["height"] = img.size
    except Exception:
        info["width"], info["height"] = None, None
    if extra:
        info.update(extra)
    return info


def _sanitize_upload_name(filename: str, fallback: str = "image") -> tuple[str, str]:
    original = Path(filename or "").name
    suffix = Path(original).suffix.lower()
    stem = Path(original).stem
    stem = _SAFE_NAME_RE.sub("_", stem).strip(" ._-") or fallback
    stem = re.sub(r"\s+", "_", stem)[:60]
    return stem, suffix


def _cover_crop_resize(image: Image.Image, target_w: int, target_h: int) -> Image.Image:
    """Center-crop ``image`` to the target aspect then resize with Lanczos."""
    image = ImageOps.exif_transpose(image)
    if image.mode not in ("RGB", "RGBA"):
        image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
    if image.mode == "RGBA":
        background = Image.new("RGB", image.size, (0, 0, 0))
        background.paste(image, mask=image.split()[-1])
        image = background
    else:
        image = image.convert("RGB")
    src_w, src_h = image.size
    if src_w <= 0 or src_h <= 0:
        raise ThumbnailError("Image has invalid dimensions")
    target_ratio = target_w / target_h
    source_ratio = src_w / src_h
    if source_ratio > target_ratio:
        crop_w = int(round(src_h * target_ratio))
        left = max(0, (src_w - crop_w) // 2)
        image = image.crop((left, 0, left + crop_w, src_h))
    elif source_ratio < target_ratio:
        crop_h = int(round(src_w / target_ratio))
        top = max(0, (src_h - crop_h) // 2)
        image = image.crop((0, top, src_w, top + crop_h))
    if image.size != (target_w, target_h):
        image = image.resize((target_w, target_h), Image.Resampling.LANCZOS)
    return image


# ------------------------------------------------------------- asset playback
def _clip_source(project: dict[str, Any], clip: dict[str, Any]) -> tuple[Path, float]:
    """Return ``(media_path, base_time)``; source time -> media time = t - base_time."""
    full = video_path_for(project)
    if full is not None:
        return full, 0.0
    section = clip_media_path(project, clip)
    if section is not None:
        return Path(section["path"]), float(section.get("source_start", 0.0))
    raise ThumbnailError(
        "The source video for this clip is not available yet. Download the clip or use a local/uploaded video project."
    )


def _extract_single_source_frame(
    source: Path | str,
    media_time: float,
    dest: Path,
    max_width: int = 1280,
    input_args: list[str] | None = None,
) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    seek = max(0.0, media_time)
    tmp = dest.with_suffix(".raw.jpg")
    cmd = [
        get_ffmpeg(),
        "-hide_banner",
        "-y",
        "-loglevel",
        "error",
        *(input_args or []),
        "-ss",
        f"{seek:.3f}",
        "-i",
        str(source),
        "-frames:v",
        "1",
        "-q:v",
        "2",
        str(tmp),
    ]
    proc = run_command(cmd, timeout=120)
    if proc.returncode != 0 or not tmp.is_file():
        detail = (proc.stderr or proc.stdout or "").strip()[-300:]
        raise ThumbnailError(f"FFmpeg could not extract a frame at {seek:.3f}s: {detail}")
    try:
        with Image.open(tmp) as img:
            frame = ImageOps.exif_transpose(img).convert("RGB")
        if frame.width > max_width:
            ratio = max_width / frame.width
            frame = frame.resize((max_width, max(1, int(round(frame.height * ratio)))), Image.Resampling.LANCZOS)
        frame.save(dest, format="JPEG", quality=91, optimize=True)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _score_candidate(path: Path) -> dict[str, float]:
    with Image.open(path) as img:
        arr = np.asarray(img.convert("RGB").resize((192, 108)), dtype=np.float32) / 255.0
    gray = arr[..., 0] * 0.299 + arr[..., 1] * 0.587 + arr[..., 2] * 0.114
    if cv2 is not None:
        lap = cv2.Laplacian(gray, cv2.CV_32F)
        sharpness = float(lap.var())
    else:
        gx = np.diff(gray, axis=1)
        gy = np.diff(gray, axis=0)
        sharpness = float(gx.var() + gy.var())
    contrast = float(gray.std())
    saturation = float((arr.max(axis=2) - arr.min(axis=2)).mean())
    brightness = float(gray.mean())
    bright_term = max(0.0, 1.0 - abs(brightness - 0.5) * 2.1)
    if brightness < 0.1:
        bright_term *= 0.15
    elif brightness > 0.94:
        bright_term *= 0.25
    return {
        "sharpness": sharpness,
        "contrast": contrast,
        "saturation": saturation,
        "brightness": brightness,
        "bright_term": bright_term,
    }


def extract_clip_frames(project_id: str, clip_id: str, count: int = 6) -> dict[str, Any]:
    """Extract ``count`` (default 6) sharp, high-contrast candidate frames for a clip."""
    project = _project_or_raise(project_id)
    clip = _find_clip(project, clip_id)
    source, base_time = _clip_source(project, clip)
    clip_start = float(clip.get("start", 0.0))
    clip_end = float(clip.get("end", clip_start))
    if clip_end - clip_start < 0.25:
        raise ThumbnailError("Clip is too short to extract keyframes")
    count = max(1, min(12, int(count or 6)))
    safe_clip = _safe_id(clip_id, "clip id")
    media_start = max(0.0, clip_start - base_time)
    duration = max(0.25, clip_end - clip_start)
    assets_root = assets_dir(project_id)
    tmp_dir = assets_root / "_tmp" / f"frames_{safe_clip}_{uuid.uuid4().hex[:8]}"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    try:
        candidate_count = max(12, min(30, count * 4))
        fps = candidate_count / duration
        ffmpeg = get_ffmpeg()
        pattern = tmp_dir / "cand_%03d.jpg"
        cmd = [
            ffmpeg,
            "-hide_banner",
            "-y",
            "-loglevel",
            "error",
            "-ss",
            f"{media_start:.3f}",
            "-i",
            str(source),
            "-t",
            f"{duration:.3f}",
            "-vf",
            f"fps={fps:.6f},scale=480:-2",
            "-q:v",
            "3",
            str(pattern),
        ]
        proc = run_command(cmd, timeout=180)
        candidates: list[tuple[float, Path]] = []
        if proc.returncode == 0:
            files = sorted(tmp_dir.glob("cand_*.jpg"))
            for index, path in enumerate(files):
                t = media_start + (index + 0.5) / fps
                t = min(max(t, media_start), media_start + max(0.0, duration - 0.03))
                candidates.append((t, path))
        if len(candidates) < count:
            # Fallback: evenly spaced individual grabs.
            candidates = []
            for index in range(candidate_count):
                frac = (index + 0.5) / candidate_count
                media_t = media_start + duration * frac
                dest = tmp_dir / f"cand_{index + 1:03d}.jpg"
                try:
                    _extract_single_source_frame(source, media_t, dest, max_width=480)
                    candidates.append((media_t, dest))
                except ThumbnailError:
                    continue
        if not candidates:
            raise ThumbnailError("FFmpeg could not extract any candidate frames from this clip")

        scored: list[dict[str, Any]] = []
        for index, (media_t, path) in enumerate(candidates):
            try:
                metrics = _score_candidate(path)
            except Exception:
                continue
            scored.append({"index": index, "media_time": media_t, "path": path, **metrics})
        if not scored:
            raise ThumbnailError("Could not score extracted frames")
        max_sharp = max(item["sharpness"] for item in scored) or 1.0
        max_contrast = max(item["contrast"] for item in scored) or 1.0
        max_sat = max(item["saturation"] for item in scored) or 1.0
        for item in scored:
            score = (
                0.52 * (item["sharpness"] / max_sharp)
                + 0.24 * (item["contrast"] / max_contrast)
                + 0.09 * (item["saturation"] / max_sat)
                + 0.15 * item["bright_term"]
            )
            item["score"] = round(float(score), 4)
        scored.sort(key=lambda item: item["score"], reverse=True)

        min_gap = max(0.12, duration / (count * 2.6))
        chosen: list[dict[str, Any]] = []
        for item in scored:
            if len(chosen) >= count:
                break
            if all(abs(item["media_time"] - other["media_time"]) >= min_gap for other in chosen):
                chosen.append(item)
        if len(chosen) < count:
            for item in scored:
                if len(chosen) >= count:
                    break
                if item not in chosen:
                    chosen.append(item)
        chosen = chosen[:count]
        chosen.sort(key=lambda item: item["media_time"])

        frames_dir = assets_root / "frames"
        frames_dir.mkdir(parents=True, exist_ok=True)
        for old in frames_dir.glob(f"{safe_clip}_*"):
            try:
                old.unlink()
            except OSError:
                pass
        frames: list[dict[str, Any]] = []
        for rank, item in enumerate(chosen, start=1):
            source_time = base_time + item["media_time"]
            frame_name = f"{safe_clip}_{rank}_{int(round(source_time * 1000))}.jpg"
            dest = frames_dir / frame_name
            _extract_single_source_frame(source, item["media_time"], dest, max_width=1280)
            info = _asset_info(
                project_id,
                dest,
                extra={
                    "id": f"frame_{rank}_{int(round(source_time * 1000))}",
                    "time": round(source_time, 3),
                    "clip_time": round(max(0.0, source_time - clip_start), 3),
                    "score": item["score"],
                    "rank": rank,
                },
            )
            frames.append(info)
        frames.sort(key=lambda frame: frame["score"], reverse=True)
        for idx, frame in enumerate(frames, start=1):
            frame["best_rank"] = idx
        return {
            "project_id": project_id,
            "clip_id": clip_id,
            "clip_start": clip_start,
            "clip_end": clip_end,
            "count": len(frames),
            "frames": frames,
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def capture_frame(project_id: str, time: float, clip_id: str | None = None) -> dict[str, Any]:
    """Grab the exact paused frame (source timeline seconds) as a thumbnail asset."""
    project = _project_or_raise(project_id)
    clip = _find_clip(project, clip_id) if clip_id else None
    full = video_path_for(project)
    source: Path | str | None = None
    base_time = 0.0
    input_args: list[str] = []
    if clip is not None:
        if full is not None:
            source, base_time = full, 0.0
        else:
            section = clip_media_path(project, clip)
            if section is not None:
                source, base_time = Path(section["path"]), float(section.get("source_start", 0.0))
    elif full is not None:
        source, base_time = full, 0.0
    else:
        # Analysis-first YouTube project without a selected clip: use the first
        # downloaded clip section that covers the requested time.
        for candidate in project.get("clips") or []:
            section = clip_media_path(project, candidate)
            if section is None:
                continue
            start = float(section.get("source_start", 0.0))
            end = float(section.get("source_end", start))
            if start - 0.05 <= time <= end + 0.05:
                source, base_time = Path(section["path"]), start
                break
    remote_fallback_clip: dict[str, Any] | None = None
    if source is None and project.get("source_type") == "youtube":
        # Analyze-first projects don't keep the full video around. Reuse an
        # already-cached ±15 s preview section first, then try the progressive
        # stream URL, and finally download the clip's preview section on demand.
        from services.preview import (
            PREVIEW_BUFFER_SECONDS,
            PreviewError,
            cached_clip_preview,
            ensure_clip_preview,
            resolve_preview_stream,
        )

        covering_clip = clip
        if covering_clip is None:
            for candidate in project.get("clips") or []:
                try:
                    candidate_start = float(candidate.get("start", 0.0))
                    candidate_end = float(candidate.get("end", candidate_start))
                except (TypeError, ValueError):
                    continue
                if candidate_start - 0.05 <= time <= candidate_end + 0.05:
                    covering_clip = candidate
                    break
        remote_fallback_clip = covering_clip
        cached = cached_clip_preview(project, covering_clip) if covering_clip is not None else None
        if cached is not None:
            source, base_time = cached[0], cached[1]
        else:
            stream: dict[str, Any] | None = None
            stream_error: Exception | None = None
            try:
                stream = resolve_preview_stream(project)
            except Exception as exc:  # noqa: BLE001 - fall through to clip preview
                stream_error = exc
            url = stream.get("url") if stream else None
            if isinstance(url, str) and url:
                source = url
                base_time = 0.0
                headers = stream.get("headers") or {}
                ua = headers.get("User-Agent") or headers.get("user-agent")
                if ua:
                    input_args.extend(["-user_agent", str(ua)])
                referer = headers.get("Referer") or headers.get("referer")
                if referer:
                    input_args.extend(["-referer", str(referer)])
            elif covering_clip is not None:
                try:
                    source = ensure_clip_preview(project, covering_clip)
                    base_time = max(0.0, float(covering_clip.get("start", 0.0)) - PREVIEW_BUFFER_SECONDS)
                except PreviewError as exc:
                    raise ThumbnailError(
                        "The source video for this frame is not available yet. "
                        f"Download the clip or use a local/uploaded video project ({exc})."
                    ) from exc
            else:
                raise ThumbnailError(
                    "The source video for this frame is not available yet. "
                    f"Download the clip or use a local/uploaded video project ({stream_error or 'preview stream unavailable'})."
                )
    if source is None:
        raise ThumbnailError("No source video or downloaded clip section is available for this frame.")
    media_time = float(time) - base_time
    if media_time < -0.05:
        raise ThumbnailError("Requested time is before the available clip media")
    max_time = None
    if clip is not None:
        max_time = float(clip.get("end", 0.0)) - base_time + 0.05
    if max_time is not None and media_time > max_time:
        raise ThumbnailError("Requested time is after the available clip media")
    dest = assets_dir(project_id) / "captures" / f"capture_{int(round(float(time) * 1000))}_{uuid.uuid4().hex[:6]}.jpg"
    try:
        _extract_single_source_frame(
            source,
            max(0.0, media_time),
            dest,
            max_width=1920,
            input_args=input_args,
        )
    except ThumbnailError:
        # The remote stream grab can fail (expired token / partial format in a
        # browser-unfriendly way); fall back to the buffered clip section file.
        if isinstance(source, str) and remote_fallback_clip is not None:
            from services.preview import PREVIEW_BUFFER_SECONDS, ensure_clip_preview

            fallback_path = ensure_clip_preview(project, remote_fallback_clip)
            fallback_start = max(
                0.0, float(remote_fallback_clip.get("start", 0.0)) - PREVIEW_BUFFER_SECONDS
            )
            _extract_single_source_frame(
                fallback_path,
                max(0.0, float(time) - fallback_start),
                dest,
                max_width=1920,
            )
        else:
            raise
    return _asset_info(
        project_id,
        dest,
        extra={"id": f"capture_{int(round(float(time) * 1000))}", "time": round(float(time), 3), "kind": "capture"},
    )


def upload_project_asset(project_id: str, filename: str, data: bytes) -> dict[str, Any]:
    """Store a user-uploaded image (custom base photo / reaction photo) as a project asset."""
    _project_or_raise(project_id)
    stem, suffix = _sanitize_upload_name(filename, "photo")
    if suffix not in IMAGE_EXTENSIONS:
        raise ThumbnailError("Unsupported image type. Use JPG, PNG, WEBP or BMP.")
    if not data:
        raise ThumbnailError("Uploaded image is empty")
    if len(data) > MAX_IMAGE_UPLOAD_BYTES:
        raise ThumbnailError("Image is larger than 15 MB")
    try:
        with Image.open(io.BytesIO(data)) as img:
            img.verify()
    except Exception as exc:
        raise ThumbnailError("Uploaded file is not a valid image") from exc
    dest = assets_dir(project_id) / "uploads" / f"{stem}_{uuid.uuid4().hex[:8]}{suffix}"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    return _asset_info(project_id, dest, extra={"id": dest.stem, "kind": "upload"})


# ----------------------------------------------------------- style references
def _reference_path(filename: str) -> Path:
    name = Path(filename or "").name
    if not name or name != filename or name.startswith("."):
        raise ThumbnailError("Invalid style reference filename")
    path = (THUMBNAIL_STYLES_DIR / name).resolve()
    root = THUMBNAIL_STYLES_DIR.resolve()
    try:
        path.relative_to(root)
    except ValueError as exc:
        raise ThumbnailError("Invalid style reference filename") from exc
    return path


def _reference_entry(path: Path) -> dict[str, Any]:
    entry: dict[str, Any] = {
        "filename": path.name,
        "url": f"/api/thumbnails/references/{quote(path.name)}",
        "size": path.stat().st_size,
        "modified_at": datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(timespec="seconds"),
    }
    try:
        with Image.open(path) as img:
            entry["width"], entry["height"] = img.size
    except Exception:
        entry["width"], entry["height"] = None, None
    return entry


def list_style_references() -> list[dict[str, Any]]:
    ensure_directories()
    items: list[dict[str, Any]] = []
    if not THUMBNAIL_STYLES_DIR.is_dir():
        return items
    for path in sorted(THUMBNAIL_STYLES_DIR.iterdir(), key=lambda p: p.name.lower()):
        if not path.is_file() or path.name.startswith("."):
            continue
        if path.suffix.lower() not in STYLE_REFERENCE_EXTENSIONS:
            continue
        items.append(_reference_entry(path))
    items.sort(key=lambda item: item["modified_at"], reverse=True)
    return items


def add_style_reference(filename: str, data: bytes) -> dict[str, Any]:
    ensure_directories()
    stem, suffix = _sanitize_upload_name(filename, "reference")
    if suffix not in STYLE_REFERENCE_EXTENSIONS:
        raise ThumbnailError("Style references must be JPG, PNG or WEBP images")
    if not data:
        raise ThumbnailError("Uploaded style reference is empty")
    if len(data) > MAX_REFERENCE_BYTES:
        raise ThumbnailError("Style reference is larger than 12 MB")
    try:
        with Image.open(io.BytesIO(data)) as img:
            img.verify()
    except Exception as exc:
        raise ThumbnailError("Uploaded style reference is not a valid image") from exc
    with _ASSET_LOCK:
        target = THUMBNAIL_STYLES_DIR / f"{stem}{suffix}"
        counter = 2
        while target.exists():
            target = THUMBNAIL_STYLES_DIR / f"{stem}_{counter}{suffix}"
            counter += 1
        target.write_bytes(data)
    return _reference_entry(target)


def delete_style_reference(filename: str) -> dict[str, Any]:
    ensure_directories()
    path = _reference_path(filename)
    if not path.is_file():
        raise ThumbnailError("Style reference not found")
    try:
        path.unlink()
    except OSError as exc:
        raise ThumbnailError(f"Could not delete style reference: {exc}") from exc
    return {"deleted": True, "filename": path.name, "references": list_style_references()}


# ------------------------------------------------------- local compositor
def _clamp_float(value: Any, default: float, low: float, high: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        number = default
    if not np.isfinite(number):
        number = default
    return max(low, min(high, number))


def _apply_vignette(image: Image.Image, strength: float) -> Image.Image:
    if strength <= 0:
        return image
    arr = np.asarray(image, dtype=np.float32) / 255.0
    height, width = arr.shape[:2]
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    nx = (xx / max(1, width - 1) - 0.5) * 2.0
    ny = (yy / max(1, height - 1) - 0.5) * 2.0
    dist = np.sqrt(nx * nx + ny * ny) / np.sqrt(2.0)
    t = np.clip((dist - 0.32) / 0.68, 0.0, 1.0)
    factor = 1.0 - (strength / 100.0) * 0.82 * np.power(t, 1.6)
    arr = arr * factor[..., None]
    return Image.fromarray(np.clip(arr * 255.0, 0, 255).astype(np.uint8), mode="RGB")


def local_compose(
    project_id: str,
    source_asset: str,
    aspect: str,
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Offline background enhancement: brightness, contrast, saturation, vignette and blur."""
    _project_or_raise(project_id)
    aspect_key = _normalize_aspect(aspect)
    target_w, target_h = THUMBNAIL_ASPECTS[aspect_key]
    source_path = _safe_asset_path(project_id, source_asset)
    params = settings or {}
    brightness = _clamp_float(params.get("brightness"), 1.0, 0.2, 3.0)
    contrast = _clamp_float(params.get("contrast"), 1.0, 0.2, 3.0)
    saturation = _clamp_float(params.get("saturation"), 1.0, 0.0, 3.0)
    vignette = _clamp_float(params.get("vignette"), 0.0, 0.0, 100.0)
    blur = _clamp_float(params.get("blur"), 0.0, 0.0, 30.0)

    with Image.open(source_path) as raw:
        image = _cover_crop_resize(raw, target_w, target_h)
    if blur > 0:
        image = image.filter(ImageFilter.GaussianBlur(radius=blur * (target_w / 1280.0)))
    if abs(brightness - 1.0) > 1e-3:
        image = ImageEnhance.Brightness(image).enhance(brightness)
    if abs(contrast - 1.0) > 1e-3:
        image = ImageEnhance.Contrast(image).enhance(contrast)
    if abs(saturation - 1.0) > 1e-3:
        image = ImageEnhance.Color(image).enhance(saturation)
    if vignette > 0:
        image = _apply_vignette(image, vignette)

    digest = hashlib.sha1(source_asset.encode("utf-8")).hexdigest()[:10]
    dest = assets_dir(project_id) / "local" / f"{digest}_{aspect_key}.jpg"
    dest.parent.mkdir(parents=True, exist_ok=True)
    image.save(dest, format="JPEG", quality=92, optimize=True)
    return {
        **_asset_info(project_id, dest, version=True),
        "aspect": aspect_key,
        "settings": {
            "brightness": brightness,
            "contrast": contrast,
            "saturation": saturation,
            "vignette": vignette,
            "blur": blur,
        },
        "source_asset": source_asset,
    }


# --------------------------------------------------------------- cutouts
def _get_rembg_session() -> Any:
    global _REMBG_SESSION, _REMBG_FAILED
    if _REMBG_SESSION is not None:
        return _REMBG_SESSION
    if _REMBG_FAILED:
        return None
    try:
        from rembg import new_session  # type: ignore

        mode = load_config().hardware_mode
        providers: list[str] = []
        if mode in {"auto", "cuda"}:
            try:
                import onnxruntime  # type: ignore

                available = set(onnxruntime.get_available_providers())
                if "CUDAExecutionProvider" in available:
                    providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
            except Exception:
                providers = []
        try:
            _REMBG_SESSION = new_session("u2net", providers=providers) if providers else new_session("u2net")
        except TypeError:
            _REMBG_SESSION = new_session("u2net")
        return _REMBG_SESSION
    except Exception:
        _REMBG_FAILED = True
        return None


def _trim_transparent(image: Image.Image, margin: int = 6) -> Image.Image:
    alpha = image.getchannel("A")
    bbox = alpha.getbbox()
    if not bbox:
        return image
    left, top, right, bottom = bbox
    left = max(0, left - margin)
    top = max(0, top - margin)
    right = min(image.width, right + margin)
    bottom = min(image.height, bottom + margin)
    return image.crop((left, top, right, bottom))


def _ellipse_cutout(image: Image.Image) -> Image.Image:
    rgba = image.convert("RGBA")
    mask = Image.new("L", rgba.size, 0)
    draw = ImageDraw.Draw(mask)
    inset_x = int(rgba.width * 0.08)
    inset_y = int(rgba.height * 0.04)
    draw.ellipse((inset_x, inset_y, rgba.width - inset_x, rgba.height - inset_y), fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(3))
    rgba.putalpha(mask)
    return _trim_transparent(rgba)


def _opencv_cutout(image: Image.Image) -> Image.Image:
    if cv2 is None:
        return _ellipse_cutout(image)
    rgb = np.asarray(image.convert("RGB"))
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    height, width = bgr.shape[:2]
    mask = np.zeros((height, width), np.uint8)
    bgd_model = np.zeros((1, 65), np.float64)
    fgd_model = np.zeros((1, 65), np.float64)
    rect = (
        max(1, int(width * 0.06)),
        max(1, int(height * 0.04)),
        max(1, int(width * 0.88)),
        max(1, int(height * 0.92)),
    )
    try:
        cv2.grabCut(bgr, mask, rect, bgd_model, fgd_model, 5, cv2.GC_INIT_WITH_RECT)
        alpha = np.where((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
        kernel = np.ones((5, 5), np.uint8)
        alpha = cv2.morphologyEx(alpha, cv2.MORPH_OPEN, kernel)
        alpha = cv2.morphologyEx(alpha, cv2.MORPH_CLOSE, kernel)
        alpha = cv2.GaussianBlur(alpha, (7, 7), 0)
        if int(alpha.max()) < 20 or float((alpha > 127).mean()) < 0.01:
            return _ellipse_cutout(image)
    except Exception:
        return _ellipse_cutout(image)
    rgba = Image.fromarray(rgb, mode="RGB").convert("RGBA")
    rgba.putalpha(Image.fromarray(alpha, mode="L"))
    return _trim_transparent(rgba)


def make_cutout(project_id: str, asset: str) -> dict[str, Any]:
    """Remove the background from a frame/photo and return a transparent PNG asset."""
    _project_or_raise(project_id)
    source_path = _safe_asset_path(project_id, asset)
    with Image.open(source_path) as raw:
        source = ImageOps.exif_transpose(raw).convert("RGBA")
    source.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
    method = "ellipse"
    result: Image.Image | None = None
    session = _get_rembg_session()
    if session is not None:
        try:
            from rembg import remove  # type: ignore

            result = remove(source, session=session, post_process_mask=True)
            if isinstance(result, Image.Image):
                result = result.convert("RGBA")
                method = "rembg"
            else:
                result = None
        except Exception:
            result = None
    if result is None:
        result = _opencv_cutout(source)
        method = "opencv-grabcut" if cv2 is not None else "ellipse"
    result = _trim_transparent(result)
    dest = assets_dir(project_id) / "cutout" / f"cutout_{uuid.uuid4().hex[:12]}.png"
    dest.parent.mkdir(parents=True, exist_ok=True)
    result.save(dest, format="PNG", optimize=True)
    return {
        **_asset_info(project_id, dest, extra={"method": method, "source_asset": asset, "kind": "cutout"}),
    }


# ------------------------------------------------------------ AI style clone
def _encode_image_part(path: Path, max_side: int = 1536) -> tuple[bytes, str]:
    with Image.open(path) as raw:
        image = ImageOps.exif_transpose(raw).convert("RGB")
    if max(image.size) > max_side:
        image.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=90, optimize=True)
    return buffer.getvalue(), "image/jpeg"


def _to_png_bytes(path: Path, max_side: int = 1536) -> bytes:
    with Image.open(path) as raw:
        image = ImageOps.exif_transpose(raw).convert("RGB")
    if max(image.size) > max_side:
        image.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def _build_ai_prompt(aspect: str, user_prompt: str, face_supplied: bool) -> str:
    orientation = "16:9 landscape (1280x720)" if aspect == "youtube" else "9:16 vertical (1080x1920)"
    reference_note = (
        "The additional images are STYLE REFERENCES. Match their lighting, color grading, contrast, depth of field, "
        "background treatment and overall composition mood, while keeping the people/scene from the base frame."
    )
    face_note = (
        "A separate reaction/face photo is included: use it as the character appearance and expression reference so "
        "the person in the restyled frame resembles the supplied face photo."
        if face_supplied
        else "No separate face photo was supplied; keep the main subject from the base frame."
    )
    extra = user_prompt.strip() or "Enhance the frame for a high click-through-rate thumbnail."
    return (
        "You are an expert YouTube thumbnail art director. Restyle the provided base video frame into a striking, "
        f"high-contrast thumbnail visual in {orientation} orientation.\n"
        f"{reference_note}\n{face_note}\n"
        "STRICT RULES:\n"
        "- Do NOT render any text, letters, numbers, captions, logos, badges, stickers, speech bubbles, watermarks "
        "or UI overlays anywhere in the image. All text will be added later in a separate canvas editor.\n"
        "- Keep the main subject recognizable and sharply separated from the background.\n"
        "- Output only the final image.\n"
        f"User adjustment request: {extra}"
    )


def _parse_gemini_image(response_json: dict[str, Any]) -> tuple[bytes, str]:
    candidates = response_json.get("candidates") or []
    for candidate in candidates:
        content = candidate.get("content") or {}
        for part in content.get("parts") or []:
            inline = part.get("inlineData") or part.get("inline_data")
            if isinstance(inline, dict) and inline.get("data"):
                mime = inline.get("mimeType") or inline.get("mime_type") or "image/png"
                try:
                    return base64.b64decode(inline["data"]), str(mime)
                except Exception:
                    continue
    text_bits: list[str] = []
    for candidate in candidates:
        for part in (candidate.get("content") or {}).get("parts") or []:
            if isinstance(part.get("text"), str):
                text_bits.append(part["text"])
    snippet = " ".join(text_bits).strip()[:300]
    raise ThumbnailError(
        "Gemini did not return an image"
        + (f": {snippet}" if snippet else ". Check the model name and that your API key has image generation access.")
    )


def _gemini_clone(api_key: str, model: str, images: list[tuple[bytes, str]], prompt: str) -> tuple[bytes, str]:
    parts: list[dict[str, Any]] = [{"text": prompt}]
    for data, mime in images:
        parts.append({"inlineData": {"mimeType": mime, "data": base64.b64encode(data).decode("ascii")}})
    endpoint = f"https://generativelanguage.googleapis.com/v1beta/models/{quote(model)}:generateContent"
    try:
        response = requests.post(
            endpoint,
            params={"key": api_key},
            json={
                "contents": [{"role": "user", "parts": parts}],
                "generationConfig": {"responseModalities": ["TEXT", "IMAGE"]},
            },
            timeout=180,
        )
    except requests.RequestException as exc:
        raise ThumbnailError(f"Could not reach the Gemini image API: {exc}") from exc
    if not response.ok:
        detail = ""
        try:
            payload = response.json()
            detail = str((payload.get("error") or {}).get("message") or payload)[:300]
        except Exception:
            detail = (response.text or "")[:300]
        raise ThumbnailError(f"Gemini image API error ({response.status_code}): {detail}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise ThumbnailError("Gemini returned an unreadable response") from exc
    return _parse_gemini_image(payload)


def _openai_clone(api_key: str, paths: list[Path], prompt: str, aspect: str) -> tuple[bytes, str]:
    files = []
    for index, path in enumerate(paths):
        files.append(("image[]", (f"image_{index}.png", _to_png_bytes(path), "image/png")))
    size = "1536x1024" if aspect == "youtube" else "1024x1536"
    try:
        response = requests.post(
            "https://api.openai.com/v1/images/edits",
            headers={"Authorization": f"Bearer {api_key}"},
            files=files,
            data={"model": "gpt-image-1", "prompt": prompt, "size": size, "n": "1"},
            timeout=180,
        )
    except requests.RequestException as exc:
        raise ThumbnailError(f"Could not reach the OpenAI image API: {exc}") from exc
    if not response.ok:
        try:
            detail = str(response.json().get("error", {}).get("message") or response.text)[:300]
        except Exception:
            detail = (response.text or "")[:300]
        raise ThumbnailError(f"OpenAI image API error ({response.status_code}): {detail}")
    try:
        payload = response.json()
        item = (payload.get("data") or [])[0]
    except Exception as exc:
        raise ThumbnailError("OpenAI returned an unreadable response") from exc
    if item.get("b64_json"):
        return base64.b64decode(item["b64_json"]), "image/png"
    if item.get("url"):
        fetched = requests.get(item["url"], timeout=120)
        if fetched.ok:
            return fetched.content, fetched.headers.get("Content-Type", "image/png")
    raise ThumbnailError("OpenAI did not return an image")


def _fal_clone(api_key: str, images: list[tuple[bytes, str]], prompt: str) -> tuple[bytes, str]:
    data_uris = [f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}" for data, mime in images]
    try:
        response = requests.post(
            "https://fal.run/fal-ai/nano-banana/edit",
            headers={"Authorization": f"Key {api_key}", "Content-Type": "application/json"},
            json={"prompt": prompt, "image_urls": data_uris, "num_images": 1, "output_format": "jpeg"},
            timeout=180,
        )
    except requests.RequestException as exc:
        raise ThumbnailError(f"Could not reach the Fal image API: {exc}") from exc
    if not response.ok:
        detail = (response.text or "")[:300]
        raise ThumbnailError(f"Fal image API error ({response.status_code}): {detail}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise ThumbnailError("Fal returned an unreadable response") from exc
    url = ""
    images_out = payload.get("images") or []
    if images_out and isinstance(images_out[0], dict):
        url = str(images_out[0].get("url") or "")
    if not url and isinstance(payload.get("image"), dict):
        url = str(payload["image"].get("url") or "")
    if not url:
        raise ThumbnailError("Fal did not return an image URL")
    fetched = requests.get(url, timeout=120)
    if not fetched.ok:
        raise ThumbnailError("Could not download the generated image from Fal")
    return fetched.content, fetched.headers.get("Content-Type", "image/jpeg")


def _save_generated_image(project_id: str, data: bytes, aspect: str, prefix: str = "ai") -> dict[str, Any]:
    target_w, target_h = aspect_dimensions(aspect)
    try:
        with Image.open(io.BytesIO(data)) as raw:
            image = _cover_crop_resize(raw, target_w, target_h)
    except Exception as exc:
        raise ThumbnailError("The AI service returned data that is not a valid image") from exc
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    dest = assets_dir(project_id) / prefix / f"{prefix}_{stamp}_{uuid.uuid4().hex[:6]}.jpg"
    dest.parent.mkdir(parents=True, exist_ok=True)
    image.save(dest, format="JPEG", quality=92, optimize=True)
    return _asset_info(project_id, dest, extra={"aspect": _normalize_aspect(aspect), "kind": prefix})


def ai_style_clone(
    project_id: str,
    source_asset: str,
    aspect: str,
    reference_filenames: list[str] | None = None,
    face_asset: str | None = None,
    prompt: str = "",
) -> dict[str, Any]:
    """Restyle a base frame using style reference thumbnails and an optional face photo."""
    _project_or_raise(project_id)
    aspect_key = _normalize_aspect(aspect)
    source_path = _safe_asset_path(project_id, source_asset)
    refs = [str(name) for name in (reference_filenames or []) if str(name).strip()]
    if len(refs) < 2:
        raise ThumbnailError("Select 2-5 style references for AI Style Clone (upload references first).")
    if len(refs) > 5:
        raise ThumbnailError("Select at most 5 style references for AI Style Clone.")
    ref_paths: list[Path] = []
    for name in refs:
        path = _reference_path(name)
        if not path.is_file():
            raise ThumbnailError(f"Style reference not found: {name}")
        if path.suffix.lower() not in STYLE_REFERENCE_EXTENSIONS:
            raise ThumbnailError(f"Unsupported style reference type: {name}")
        ref_paths.append(path)
    face_path: Path | None = None
    if face_asset:
        face_path = _safe_asset_path(project_id, face_asset)

    cfg = load_config()
    gemini_key = (cfg.gemini_api_key or "").strip()
    openai_key = (cfg.openai_api_key or "").strip()
    fal_key = (cfg.fal_api_key or "").strip()
    if not (gemini_key or openai_key or fal_key):
        raise ThumbnailError(
            "AI Style Clone needs a Gemini API key (or an OpenAI / Fal key). Add it in Settings / System, "
            "or switch to Local Compositor (100% offline)."
        )

    final_prompt = _build_ai_prompt(aspect_key, prompt or "", face_path is not None)
    all_paths = [source_path, *([face_path] if face_path else []), *ref_paths]
    images = [_encode_image_part(path) for path in all_paths]
    provider = ""
    model = ""
    data: bytes
    mime: str
    if gemini_key:
        provider = "gemini"
        model = (cfg.gemini_image_model or "gemini-2.5-flash-image").strip() or "gemini-2.5-flash-image"
        data, mime = _gemini_clone(gemini_key, model, images, final_prompt)
    elif openai_key:
        provider = "openai"
        model = "gpt-image-1"
        data, mime = _openai_clone(openai_key, all_paths, final_prompt, aspect_key)
    else:
        provider = "fal"
        model = "fal-ai/nano-banana/edit"
        data, mime = _fal_clone(fal_key, images, final_prompt)

    info = _save_generated_image(project_id, data, aspect_key, prefix="ai")
    return {
        **info,
        "provider": provider,
        "model": model,
        "aspect": aspect_key,
        "references": refs,
        "used_face": bool(face_path),
        "prompt": (prompt or "").strip(),
        "source_asset": source_asset,
        "mime": mime,
    }


# ----------------------------------------------------------------- presets
def _read_presets_file() -> dict[str, Any]:
    ensure_directories()
    if not THUMBNAIL_PRESETS_PATH.is_file():
        return {"presets": []}
    try:
        data = json.loads(THUMBNAIL_PRESETS_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"presets": []}
    if not isinstance(data, dict) or not isinstance(data.get("presets"), list):
        return {"presets": []}
    return data


def _write_presets_file(data: dict[str, Any]) -> None:
    THUMBNAIL_PRESETS_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = THUMBNAIL_PRESETS_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, THUMBNAIL_PRESETS_PATH)


def list_presets() -> list[dict[str, Any]]:
    with _PRESET_LOCK:
        presets = _read_presets_file().get("presets") or []
    return [item for item in presets if isinstance(item, dict)]


def save_preset(name: str, spec: dict[str, Any], preset_id: str | None = None) -> dict[str, Any]:
    clean_name = (name or "").strip()
    if not clean_name:
        raise ThumbnailError("Preset name is required")
    if len(clean_name) > 80:
        raise ThumbnailError("Preset name must be 80 characters or fewer")
    if not isinstance(spec, dict):
        raise ThumbnailError("Preset spec must be a JSON object")
    try:
        serialized = json.dumps(spec, ensure_ascii=False)
    except (TypeError, ValueError) as exc:
        raise ThumbnailError("Preset spec is not JSON serializable") from exc
    if len(serialized) > 600_000:
        raise ThumbnailError("Preset spec is too large")
    with _PRESET_LOCK:
        data = _read_presets_file()
        presets: list[dict[str, Any]] = [item for item in data.get("presets") or [] if isinstance(item, dict)]
        now = _now()
        if preset_id:
            clean_id = _safe_id(preset_id, "preset id")
            existing = next((item for item in presets if str(item.get("id")) == clean_id), None)
            if existing is None:
                raise ThumbnailError("Preset not found")
            existing["name"] = clean_name
            existing["spec"] = spec
            existing["updated_at"] = now
            saved = existing
        else:
            if len(presets) >= MAX_PRESETS:
                raise ThumbnailError(f"Preset limit reached ({MAX_PRESETS}). Delete a preset first.")
            saved = {
                "id": uuid.uuid4().hex[:12],
                "name": clean_name,
                "spec": spec,
                "created_at": now,
                "updated_at": now,
            }
            presets.append(saved)
        data["presets"] = presets
        _write_presets_file(data)
    return saved


def delete_preset(preset_id: str) -> dict[str, Any]:
    clean_id = _safe_id(preset_id, "preset id")
    with _PRESET_LOCK:
        data = _read_presets_file()
        presets: list[dict[str, Any]] = [item for item in data.get("presets") or [] if isinstance(item, dict)]
        remaining = [item for item in presets if str(item.get("id")) != clean_id]
        if len(remaining) == len(presets):
            raise ThumbnailError("Preset not found")
        data["presets"] = remaining
        _write_presets_file(data)
    return {"deleted": True, "id": clean_id, "presets": remaining}


# ----------------------------------------------------- output & downloads
def thumbnails_output_dir(project_id: str) -> Path:
    directory = export_dir(project_id) / "thumbnails"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def _thumb_url(project_id: str, filename: str) -> str:
    return f"/api/thumbnails/{quote(project_id)}/{quote(filename)}"


def _serialize_thumbnail(project_id: str, entry: dict[str, Any]) -> dict[str, Any]:
    directory = thumbnails_output_dir(project_id)
    item = dict(entry)
    png_name = str(entry.get("png_filename") or "")
    jpg_name = str(entry.get("jpg_filename") or "")
    png_path = directory / png_name if png_name else None
    jpg_path = directory / jpg_name if jpg_name else None
    png_exists = bool(png_path and png_name == png_path.name and png_path.is_file())
    jpg_exists = bool(jpg_path and jpg_name == jpg_path.name and jpg_path.is_file())
    item["png_exists"] = png_exists
    item["jpg_exists"] = jpg_exists
    item["exists"] = png_exists or jpg_exists
    if png_exists and png_path is not None:
        item["png_size"] = png_path.stat().st_size
    if jpg_exists and jpg_path is not None:
        item["jpg_size"] = jpg_path.stat().st_size
    item["png_url"] = _thumb_url(project_id, png_name) if png_name else ""
    item["jpg_url"] = _thumb_url(project_id, jpg_name) if jpg_name else ""
    return item


def list_project_thumbnails(project_id: str, project: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    doc = project if project is not None else _project_or_raise(project_id)
    entries = doc.get("thumbnails") or []
    items = [_serialize_thumbnail(project_id, entry) for entry in entries if isinstance(entry, dict)]
    items.sort(key=lambda item: item.get("created_at") or "", reverse=True)
    return items


def _save_jpg_under_limit(image: Image.Image, dest: Path) -> int:
    quality = 92
    while quality >= 20:
        buffer = io.BytesIO()
        image.save(buffer, format="JPEG", quality=quality, optimize=True, progressive=True)
        if buffer.tell() <= MAX_JPG_BYTES:
            dest.write_bytes(buffer.getvalue())
            return buffer.tell()
        quality -= 4
    # Extremely rare safety net: progressively shrink until under the cap.
    current = image
    while current.width > 320:
        scale = 0.88
        current = current.resize(
            (max(1, int(current.width * scale)), max(1, int(current.height * scale))),
            Image.Resampling.LANCZOS,
        )
        buffer = io.BytesIO()
        current.save(buffer, format="JPEG", quality=35, optimize=True, progressive=True)
        if buffer.tell() <= MAX_JPG_BYTES:
            dest.write_bytes(buffer.getvalue())
            return buffer.tell()
    buffer = io.BytesIO()
    current.save(buffer, format="JPEG", quality=25, optimize=True, progressive=True)
    dest.write_bytes(buffer.getvalue())
    return buffer.tell()


def export_thumbnail(
    project_id: str,
    image_base64: str,
    aspect: str = "youtube",
    title: str | None = None,
    clip_id: str | None = None,
    mode: str | None = None,
    spec: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Save the final canvas as PNG + a JPG guaranteed under 2 MB."""
    _project_or_raise(project_id)
    aspect_key = _normalize_aspect(aspect)
    target_w, target_h = THUMBNAIL_ASPECTS[aspect_key]
    raw = (image_base64 or "").strip()
    if "," in raw and raw[:40].lower().startswith("data:"):
        raw = raw.split(",", 1)[1]
    raw = re.sub(r"\s+", "", raw)
    if not raw:
        raise ThumbnailError("Missing rendered canvas image")
    try:
        data = base64.b64decode(raw, validate=True)
    except Exception as exc:
        raise ThumbnailError("Rendered canvas image is not valid base64") from exc
    if len(data) > 25 * 1024 * 1024:
        raise ThumbnailError("Rendered image is too large (25 MB max)")
    try:
        with Image.open(io.BytesIO(data)) as raw_image:
            raw_image.load()
            image = _cover_crop_resize(raw_image, target_w, target_h).convert("RGB")
    except ThumbnailError:
        raise
    except Exception as exc:
        raise ThumbnailError("Rendered canvas could not be decoded as an image") from exc

    directory = thumbnails_output_dir(project_id)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    base_name = f"thumb_{stamp}_{aspect_key}_{uuid.uuid4().hex[:4]}"
    png_name = f"{base_name}.png"
    jpg_name = f"{base_name}.jpg"
    png_path = directory / png_name
    jpg_path = directory / jpg_name
    image.save(png_path, format="PNG", optimize=True)
    jpg_size = _save_jpg_under_limit(image, jpg_path)
    png_size = png_path.stat().st_size
    created_at = now_iso()
    clean_title = (title or "").strip()[:120] or f"Thumbnail {stamp.replace('_', ' ')}"
    entry: dict[str, Any] = {
        "id": uuid.uuid4().hex[:12],
        "base_name": base_name,
        "aspect": aspect_key,
        "width": target_w,
        "height": target_h,
        "mode": (mode or "local").strip().lower()[:16],
        "title": clean_title,
        "clip_id": clip_id or None,
        "png_filename": png_name,
        "jpg_filename": jpg_name,
        "png_size": png_size,
        "jpg_size": jpg_size,
        "created_at": created_at,
    }
    if isinstance(spec, dict):
        try:
            json.dumps(spec)
            entry["spec"] = spec
        except (TypeError, ValueError):
            pass

    def _add(doc: dict[str, Any]) -> None:
        thumbnails = doc.get("thumbnails")
        if not isinstance(thumbnails, list):
            thumbnails = []
            doc["thumbnails"] = thumbnails
        thumbnails.append(entry)

    mutate_project(project_id, _add)
    return {
        "project_id": project_id,
        "output_dir": str(directory.resolve()),
        "thumbnail": _serialize_thumbnail(project_id, entry),
    }


def resolve_thumbnail_file(project_id: str, filename: str) -> Path:
    _project_or_raise(project_id)
    name = Path(filename or "").name
    if not name or name != filename or name.startswith("."):
        raise ThumbnailError("Invalid thumbnail filename")
    directory = thumbnails_output_dir(project_id).resolve()
    candidate = (directory / name).resolve()
    try:
        candidate.relative_to(directory)
    except ValueError as exc:
        raise ThumbnailError("Invalid thumbnail filename") from exc
    if not candidate.is_file():
        raise ThumbnailError("Thumbnail file not found")
    return candidate


def delete_project_thumbnail(project_id: str, filename: str) -> dict[str, Any]:
    project = _project_or_raise(project_id)
    name = Path(filename or "").name
    if not name or name != filename or name.startswith("."):
        raise ThumbnailError("Invalid thumbnail filename")
    directory = thumbnails_output_dir(project_id)
    matched: dict[str, Any] | None = None
    for entry in project.get("thumbnails") or []:
        if not isinstance(entry, dict):
            continue
        if name in {str(entry.get("png_filename") or ""), str(entry.get("jpg_filename") or "")}:
            matched = entry
            break
    removed_files: list[str] = []
    if matched is not None:
        for key in ("png_filename", "jpg_filename"):
            fname = str(matched.get(key) or "")
            if not fname or fname != Path(fname).name:
                continue
            path = directory / fname
            if path.is_file():
                try:
                    path.unlink()
                    removed_files.append(fname)
                except OSError:
                    pass
        matched_id = matched.get("id")

        def _remove(doc: dict[str, Any]) -> None:
            doc["thumbnails"] = [
                item
                for item in (doc.get("thumbnails") or [])
                if not (isinstance(item, dict) and item.get("id") == matched_id)
            ]

        mutate_project(project_id, _remove)
    else:
        direct = directory / name
        if direct.is_file():
            try:
                direct.unlink()
                removed_files.append(name)
            except OSError as exc:
                raise ThumbnailError(f"Could not delete thumbnail: {exc}") from exc
        else:
            raise ThumbnailError("Thumbnail not found")
    return {
        "deleted": True,
        "filename": name,
        "removed_files": removed_files,
        "thumbnails": list_project_thumbnails(project_id),
    }


def font_file_path(filename: str) -> Path:
    """Resolve a custom font file inside ``backend/fonts``."""
    name = Path(filename or "").name
    if not name or name != filename or name.startswith("."):
        raise ThumbnailError("Invalid font filename")
    root = FONTS_DIR.resolve()
    candidate = (root / name).resolve()
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise ThumbnailError("Invalid font filename") from exc
    if not candidate.is_file() or candidate.suffix.lower() not in {".ttf", ".otf", ".ttc", ".otc"}:
        raise ThumbnailError("Font file not found")
    return candidate

