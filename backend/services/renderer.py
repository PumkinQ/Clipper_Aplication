"""FFmpeg export engine.

Supports:
- Individual clips or a merged highlight compilation.
- 16:9 original framing or 9:16 vertical (center crop / blurred background fill).
- Burned-in .ass captions using custom fonts from ``backend/fonts``.
- Optional fade in/out.
- Merged transitions via FFmpeg ``xfade`` + ``acrossfade`` (fade, dissolve,
  wipe left/right, slide up, zoom in/smoothup, circleopen, pixelize).
- CPU (libx264) or NVIDIA GPU (h264_nvenc) encoding with automatic CPU fallback.
"""
from __future__ import annotations

import os
import re
import shutil
import uuid
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Literal
from urllib.parse import quote

from pydantic import BaseModel, Field

from config import FONTS_DIR, load_config
from services.beat_sync import analyze_music, plan_beat_sync
from services.hardware import detect_hardware
from services.jobs import Job
from services.media import MediaToolError, probe_media, run_ffmpeg_with_progress
from services.projects import (
    AUDIO_ONLY_SUFFIXES,
    clip_media_path,
    clip_source_bounds,
    export_dir,
    load_project,
    music_path_for,
    mutate_project,
    now_iso,
    project_dir,
    video_path_for,
)
from services.subtitle_ass import (
    CaptionStyle,
    clip_and_shift_segments,
    write_ass,
    write_srt,
)

TransitionName = Literal[
    "none",
    "fade",
    "dissolve",
    "wipeleft",
    "wiperight",
    "slideup",
    "smoothup",
    "circleopen",
    "pixelize",
]

# xfade transition names (same identifiers as our API values).
XFADE_TRANSITIONS = {"fade", "dissolve", "wipeleft", "wiperight", "slideup", "smoothup", "circleopen", "pixelize"}


class ExportRequest(BaseModel):
    """Export options sent by the frontend."""

    clip_ids: list[str] | None = None
    mode: Literal["individual", "merged"] = "individual"
    captions_enabled: bool = True
    style: CaptionStyle = Field(default_factory=CaptionStyle)
    transition: TransitionName = "fade"
    transition_duration: float = Field(default=0.8, ge=0.1, le=3.0)
    aspect: Literal["original", "vertical"] = "original"
    vertical_fill: Literal["crop", "blur"] = "crop"
    # Adjustable 9:16 blurred-background framing.
    vertical_scale: float = Field(default=100.0, ge=50.0, le=150.0)
    vertical_offset_y: float = Field(default=0.0, ge=-50.0, le=50.0)
    blur_sigma: float = Field(default=36.0, ge=0.0, le=100.0)
    darken: bool = True
    # Fades.
    fade_in: bool = True
    fade_out: bool = True
    fade_duration: float = Field(default=0.5, ge=0.1, le=2.0)
    subtitles_sidecar: bool = True
    # Background music mixing + beat-synced cuts.
    music_enabled: bool = False
    music_path: str | None = None
    original_volume: float = Field(default=100.0, ge=0.0, le=100.0)
    music_volume: float = Field(default=25.0, ge=0.0, le=100.0)
    music_start: float = Field(default=0.0, ge=0.0)
    music_fade_out: bool = True
    music_fade_duration: float = Field(default=1.5, ge=0.2, le=6.0)
    beat_sync: bool = False
    beat_sync_tolerance: float = Field(default=2.0, ge=0.0, le=5.0)


@dataclass
class RenderContext:
    use_gpu: bool
    preset: str
    quality: int
    cpu_preset: str = "medium"
    fallback_used: bool = False
    warnings: list[str] | None = None


# --------------------------------------------------------------------- helpers
def _safe_slug(text: str, max_len: int = 36, fallback: str = "clip") -> str:
    slug = re.sub(r"[^A-Za-z0-9_-]+", "_", (text or "").strip()).strip("_-")
    slug = re.sub(r"_+", "_", slug)
    if not slug:
        slug = fallback
    return slug[:max_len].rstrip("_-") or fallback


def _unique_path(directory: Path, stem: str, suffix: str = ".mp4") -> Path:
    candidate = directory / f"{stem}{suffix}"
    counter = 2
    while candidate.exists():
        candidate = directory / f"{stem}_{counter}{suffix}"
        counter += 1
    return candidate


def output_frame(project: dict[str, Any], request: ExportRequest) -> tuple[int, int, float]:
    """Return (width, height, fps) of the rendered output."""
    if request.aspect == "vertical":
        width, height = 1080, 1920
    else:
        src_w = int(project.get("width") or 0)
        src_h = int(project.get("height") or 0)
        width = (src_w - src_w % 2) if src_w >= 2 else 1920
        height = (src_h - src_h % 2) if src_h >= 2 else 1080
    fps_raw = float(project.get("fps") or 0)
    # xfade needs a sane, constant frame rate; keep the source fps when possible.
    if fps_raw <= 0 or fps_raw > 60:
        fps = 30.0
    else:
        fps = round(fps_raw, 3)
    return width, height, fps


def _base_filters(
    aspect: str,
    vertical_fill: str,
    out_w: int,
    out_h: int,
    fps: float,
    *,
    scale_pct: float = 100.0,
    offset_y: float = 0.0,
    blur_sigma: float = 36.0,
    darken: bool = True,
) -> tuple[list[str], str]:
    """Filter statements that scale/frame the source video to the output size."""
    fps_expr = f"fps={fps:g}"
    if aspect == "vertical":
        upscale = f"scale={out_w}:{out_h}:force_original_aspect_ratio=increase:flags=bicubic"
        if vertical_fill == "blur":
            bg_chain = [upscale, f"crop={out_w}:{out_h}"]
            if blur_sigma and blur_sigma > 0.2:
                bg_chain.append(f"gblur=sigma={float(blur_sigma):.1f}")
            if darken:
                bg_chain.append("eq=brightness=-0.15")
            fg_w = int(round(out_w * (float(scale_pct) / 100.0)))
            fg_w = max(2, fg_w - (fg_w % 2))
            y_offset_px = int(round(out_h * (float(offset_y) / 100.0)))
            y_expr = f"(H-h)/2{y_offset_px:+d}" if y_offset_px else "(H-h)/2"
            statements = [
                f"[0:v]split=2[bgsrc][fgsrc]",
                f"[bgsrc]{','.join(bg_chain)}[bgb]",
                f"[fgsrc]scale={fg_w}:-2:flags=bicubic[fgs]",
                f"[bgb][fgs]overlay=(W-w)/2:{y_expr},setsar=1,{fps_expr}[vbase]",
            ]
        else:
            statements = [
                f"[0:v]{upscale},crop={out_w}:{out_h},setsar=1,{fps_expr}[vbase]",
            ]
        return statements, "vbase"
    statements = [f"[0:v]scale={out_w}:{out_h}:flags=bicubic,setsar=1,{fps_expr}[vbase]"]
    return statements, "vbase"


def _audio_graph(
    base_label: str,
    duration: float,
    *,
    apply_fade_in: bool,
    apply_fade_out: bool,
    fade_duration: float,
    original_volume: float,
    music: dict[str, Any] | None,
    music_input_index: int | None,
    music_fade_out: bool = True,
    music_fade_duration: float = 1.5,
) -> list[str]:
    """Build audio filter statements mapping ``base_label`` (+ optional music) to ``[aout]``."""
    duration = max(0.05, float(duration))
    statements: list[str] = []
    orig_gain = max(0.0, min(2.0, float(original_volume)))
    has_music = bool(music and music_input_index is not None and float(music.get("volume", 0.0)) > 0.0)
    if has_music:
        assert music is not None and music_input_index is not None
        m_vol = max(0.0, min(2.0, float(music.get("volume", 0.0))))
        m_start = max(0.0, float(music.get("start", 0.0)))
        m_chain: list[str] = []
        if m_start > 0.0:
            m_chain.append(f"atrim=start={m_start:.3f}")
            m_chain.append("asetpts=PTS-STARTPTS")
        m_chain.append(f"volume={m_vol:.4f}")
        statements.append(f"[{music_input_index}:a]{','.join(m_chain)}[m]")
        statements.append(f"{base_label}volume={orig_gain:.4f}[oa]")
        statements.append(
            "[oa][m]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[mixed]"
        )
        current = "[mixed]"
    else:
        statements.append(f"{base_label}volume={orig_gain:.4f}[mixed]")
        current = "[mixed]"

    post: list[str] = []
    if apply_fade_in:
        fd = min(float(fade_duration), max(0.05, duration / 4.0))
        post.append(f"afade=t=in:st=0:d={fd:.3f}")
    music_fade = bool(has_music and music_fade_out)
    if apply_fade_out or music_fade:
        fade_out_d = 0.0
        if apply_fade_out:
            fade_out_d = max(fade_out_d, min(float(fade_duration), max(0.05, duration / 4.0)))
        if music_fade:
            fade_out_d = max(
                fade_out_d, min(float(music_fade_duration), max(0.05, duration / 2.0))
            )
        post.append(f"afade=t=out:st={max(0.0, duration - fade_out_d):.3f}:d={fade_out_d:.3f}")
    if post:
        statements.append(f"{current}{','.join(post)}[aout]")
    else:
        statements.append(f"{current}anull[aout]")
    return statements


def _encode_args(ctx: RenderContext) -> list[str]:
    if ctx.use_gpu:
        return [
            "-c:v",
            "h264_nvenc",
            "-preset",
            ctx.preset,
            "-rc",
            "vbr",
            "-cq",
            str(ctx.quality),
            "-b:v",
            "0",
            "-pix_fmt",
            "yuv420p",
        ]
    return [
        "-c:v",
        "libx264",
        "-preset",
        ctx.preset,
        "-crf",
        str(ctx.quality),
        "-pix_fmt",
        "yuv420p",
    ]


_AUDIO_OUT_ARGS = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]


def _execute_ffmpeg(
    ctx: RenderContext,
    build_args: Callable[[], list[str]],
    *,
    total_duration: float | None,
    cwd: Path,
    on_progress: Callable[[float], None] | None,
    timeout: float = 7200,
) -> None:
    """Run FFmpeg and transparently retry on CPU if NVENC fails."""
    def _cb(fraction: float, _text: str = "") -> None:
        if on_progress:
            on_progress(fraction)

    try:
        run_ffmpeg_with_progress(build_args(), total_duration=total_duration, on_progress=_cb, cwd=cwd, timeout=timeout)
    except MediaToolError as exc:
        if not ctx.use_gpu:
            raise
        message = f"GPU encoding failed ({str(exc)[-300:]}). Falling back to CPU (libx264)."
        print(f"[renderer] {message}", flush=True)
        if ctx.warnings is not None:
            ctx.warnings.append(message)
        ctx.use_gpu = False
        ctx.fallback_used = True
        ctx.preset = ctx.cpu_preset  # NVENC presets (p1..p7) are invalid for libx264
        run_ffmpeg_with_progress(build_args(), total_duration=total_duration, on_progress=_cb, cwd=cwd, timeout=timeout)


def _validate_clips(project: dict[str, Any], request: ExportRequest) -> list[dict[str, Any]]:
    duration = float(project.get("duration") or 0)
    clips = project.get("clips") or []
    by_id = {c["id"]: c for c in clips}
    if request.clip_ids:
        missing = [cid for cid in request.clip_ids if cid not in by_id]
        if missing:
            raise ValueError(f"Unknown clip id(s): {', '.join(missing)}")
        selected = [by_id[cid] for cid in request.clip_ids]
    else:
        selected = [c for c in clips if c.get("selected", True)]
    if not selected:
        raise ValueError("No clips selected for export. Select at least one clip first.")
    full_source = video_path_for(project)
    cleaned: list[dict[str, Any]] = []
    for clip in selected:
        start = max(0.0, float(clip["start"]))
        end = min(duration, float(clip["end"])) if duration > 0 else float(clip["end"])
        if end - start < 0.2:
            raise ValueError(f"Clip '{clip.get('label', clip['id'])}' is too short to export.")
        label = clip.get("label") or "Clip"
        section = clip_media_path(project, {**clip, "start": start, "end": end})
        if section is not None:
            source_path = str(section["path"])
            media_offset = float(section["offset"])
        elif full_source is not None:
            source_path = str(full_source)
            media_offset = start
        else:
            raise ValueError(
                f"Clip '{label}' has not been downloaded yet. Download the selected clip sections before exporting."
            )
        cleaned.append(
            {
                "id": clip["id"],
                "start": start,
                "end": end,
                "label": label,
                "source_path": source_path,
                "media_offset": media_offset,
            }
        )
    return cleaned


def _render_single_clip(
    *,
    source: Path,
    workspace: Path,
    out_w: int,
    out_h: int,
    fps: float,
    aspect: str,
    vertical_fill: str,
    clip: dict[str, Any],
    output_path: Path,
    ass_rel: str | None,
    fonts_rel: str,
    apply_fade_in: bool,
    apply_fade_out: bool,
    fade_duration: float,
    ctx: RenderContext,
    on_progress: Callable[[float], None] | None,
    vertical_scale: float = 100.0,
    vertical_offset_y: float = 0.0,
    blur_sigma: float = 36.0,
    darken: bool = True,
    original_volume: float = 1.0,
    music: dict[str, Any] | None = None,
    music_fade_out: bool = True,
    music_fade_duration: float = 1.5,
) -> None:
    start = float(clip.get("media_offset", clip["start"]))

    statements, base_label = _base_filters(
        aspect,
        vertical_fill,
        out_w,
        out_h,
        fps,
        scale_pct=vertical_scale,
        offset_y=vertical_offset_y,
        blur_sigma=blur_sigma,
        darken=darken,
    )
    post_video: list[str] = []
    if ass_rel:
        post_video.append(f"ass=filename={ass_rel}:fontsdir={fonts_rel}")
    duration = max(0.05, float(clip["end"]) - float(clip["start"]))
    fd = min(fade_duration, max(0.05, duration / 4.0))
    if apply_fade_in:
        post_video.append(f"fade=t=in:st=0:d={fd:.3f}")
    if apply_fade_out:
        post_video.append(f"fade=t=out:st={max(0.0, duration - fd):.3f}:d={fd:.3f}")
    if post_video:
        statements.append(f"[{base_label}]{','.join(post_video)}[vout]")
    else:
        statements.append(f"[{base_label}]null[vout]")

    use_music = bool(music and music.get("path") and float(music.get("volume", 0.0)) > 0.0)
    music_input_index = 1 if use_music else None
    statements.extend(
        _audio_graph(
            "[0:a]",
            duration,
            apply_fade_in=apply_fade_in,
            apply_fade_out=apply_fade_out,
            fade_duration=fade_duration,
            original_volume=original_volume,
            music=music if use_music else None,
            music_input_index=music_input_index,
            music_fade_out=music_fade_out,
            music_fade_duration=music_fade_duration,
        )
    )

    filter_complex = ";".join(statements)

    def build_args() -> list[str]:
        args = ["-ss", f"{start:.3f}", "-i", str(source)]
        if use_music and music is not None:
            args += ["-stream_loop", "-1", "-i", str(music["path"])]
        args += [
            "-filter_complex",
            filter_complex,
            "-map",
            "[vout]",
            "-map",
            "[aout]",
            "-t",
            f"{duration:.3f}",
            *_encode_args(ctx),
            *_AUDIO_OUT_ARGS,
            "-movflags",
            "+faststart",
            str(output_path),
        ]
        return args

    _execute_ffmpeg(ctx, build_args, total_duration=duration, cwd=workspace, on_progress=on_progress)


def _stitch_merged(
    *,
    clip_paths: list[Path],
    durations: list[float],
    workspace: Path,
    output_path: Path,
    transition: str,
    requested_transition_duration: float,
    fade_in: bool,
    fade_out: bool,
    fade_duration: float,
    ctx: RenderContext,
    on_progress: Callable[[float], None] | None,
    original_volume: float = 1.0,
    music: dict[str, Any] | None = None,
    music_fade_out: bool = True,
    music_fade_duration: float = 1.5,
) -> None:
    count = len(clip_paths)
    statements: list[str] = []
    inputs: list[str] = []
    for path in clip_paths:
        inputs += ["-i", str(path)]

    use_music = bool(music and music.get("path") and float(music.get("volume", 0.0)) > 0.0)
    music_input_index = count if use_music else None

    if transition == "none":
        total = sum(durations)
        fd = min(fade_duration, max(0.05, total / 4.0))
        labels = "".join(f"[{i}:v][{i}:a]" for i in range(count))
        statements.append(f"{labels}concat=n={count}:v=1:a=1[vc][ac]")
        video_post: list[str] = []
        if fade_in:
            video_post.append(f"fade=t=in:st=0:d={fd:.3f}")
        if fade_out:
            video_post.append(f"fade=t=out:st={max(0.0, total - fd):.3f}:d={fd:.3f}")
        statements.append(f"[vc]{','.join(video_post)}[vout]" if video_post else "[vc]null[vout]")
        statements.extend(
            _audio_graph(
                "[ac]",
                total,
                apply_fade_in=fade_in,
                apply_fade_out=fade_out,
                fade_duration=fade_duration,
                original_volume=original_volume,
                music=music if use_music else None,
                music_input_index=music_input_index,
                music_fade_out=music_fade_out,
                music_fade_duration=music_fade_duration,
            )
        )
    else:
        transition_name = transition if transition in XFADE_TRANSITIONS else "fade"
        # Per-join transition durations capped so xfade never exceeds either clip.
        trans_durs = [
            max(0.05, min(requested_transition_duration, 0.45 * durations[i], 0.45 * durations[i + 1]))
            for i in range(count - 1)
        ]
        current = "[0:v]"
        chain_dur = durations[0]
        for i in range(1, count):
            t = trans_durs[i - 1]
            offset = max(0.0, chain_dur - t)
            out_label = f"[vx{i}]"
            statements.append(
                f"{current}[{i}:v]xfade=transition={transition_name}:duration={t:.3f}:offset={offset:.3f}{out_label}"
            )
            current = out_label
            chain_dur = chain_dur + durations[i] - t
        total = chain_dur
        fd = min(fade_duration, max(0.05, total / 4.0))
        video_post = []
        if fade_in:
            video_post.append(f"fade=t=in:st=0:d={fd:.3f}")
        if fade_out:
            video_post.append(f"fade=t=out:st={max(0.0, total - fd):.3f}:d={fd:.3f}")
        statements.append(f"{current}{','.join(video_post)}[vout]" if video_post else f"{current}null[vout]")

        current_a = "[0:a]"
        for i in range(1, count):
            t = trans_durs[i - 1]
            out_label = f"[ax{i}]"
            statements.append(f"{current_a}[{i}:a]acrossfade=d={t:.3f}:c1=tri:c2=tri{out_label}")
            current_a = out_label
        statements.extend(
            _audio_graph(
                current_a,
                total,
                apply_fade_in=fade_in,
                apply_fade_out=fade_out,
                fade_duration=fade_duration,
                original_volume=original_volume,
                music=music if use_music else None,
                music_input_index=music_input_index,
                music_fade_out=music_fade_out,
                music_fade_duration=music_fade_duration,
            )
        )

    if use_music and music is not None:
        inputs += ["-stream_loop", "-1", "-i", str(music["path"])]
    filter_complex = ";".join(statements)

    def build_args() -> list[str]:
        return [
            *inputs,
            "-filter_complex",
            filter_complex,
            "-map",
            "[vout]",
            "-map",
            "[aout]",
            "-t",
            f"{total:.3f}",
            *_encode_args(ctx),
            *_AUDIO_OUT_ARGS,
            "-movflags",
            "+faststart",
            str(output_path),
        ]

    _execute_ffmpeg(ctx, build_args, total_duration=total, cwd=workspace, on_progress=on_progress)


# --------------------------------------------------------------------- subtitles
def _merged_offsets(
    durations: list[float],
    transition: str,
    requested_transition_duration: float,
) -> tuple[list[float], float]:
    """Offsets + total duration of clips in the merged timeline.

    Mirrors the xfade/acrossfade math in :func:`_stitch_merged` so sidecar
    subtitle files line up with the rendered compilation.
    """
    count = len(durations)
    if count == 0:
        return [], 0.0
    if count == 1:
        return [0.0], float(durations[0])
    if transition == "none":
        offsets: list[float] = []
        cursor = 0.0
        for duration in durations:
            offsets.append(cursor)
            cursor += float(duration)
        return offsets, cursor
    trans_durs = [
        max(0.05, min(requested_transition_duration, 0.45 * durations[i], 0.45 * durations[i + 1]))
        for i in range(count - 1)
    ]
    offsets = [0.0]
    chain = float(durations[0])
    for i in range(1, count):
        overlap = trans_durs[i - 1]
        offsets.append(max(0.0, chain - overlap))
        chain = chain + float(durations[i]) - overlap
    return offsets, chain


def _write_sidecars(
    *,
    video_path: Path,
    segments: list[dict[str, Any]] | None,
    duration: float,
    style: CaptionStyle,
    out_w: int,
    out_h: int,
    clip_start: float = 0.0,
) -> list[tuple[str, Path]]:
    """Write ``.srt`` + ``.ass`` files next to an exported video."""
    if not segments:
        return []
    written: list[tuple[str, Path]] = []
    srt_path = video_path.with_suffix(".srt")
    srt_count = write_srt(srt_path, segments, duration, style, clip_start=clip_start)
    if srt_count > 0:
        written.append(("srt", srt_path))
    else:
        srt_path.unlink(missing_ok=True)
    ass_path = video_path.with_suffix(".ass")
    ass_count = write_ass(ass_path, segments, duration, style, out_w, out_h, clip_start=clip_start)
    if ass_count > 0:
        written.append(("ass", ass_path))
    else:
        ass_path.unlink(missing_ok=True)
    return written


def _resolve_export_music_path(project: dict[str, Any], request: ExportRequest) -> Path | None:
    if request.music_path:
        candidate = Path(request.music_path).expanduser()
        if not candidate.is_file():
            raise ValueError(f"Background music file not found: {candidate}")
        if candidate.suffix.lower() not in AUDIO_ONLY_SUFFIXES:
            raise ValueError(
                f"Unsupported background music format '{candidate.suffix or '?'}'. "
                f"Supported: {', '.join(sorted(AUDIO_ONLY_SUFFIXES))}"
            )
        return candidate
    return music_path_for(project)


def _reapply_plan_to_clips(
    project: dict[str, Any],
    clips: list[dict[str, Any]],
    plan: dict[str, Any],
) -> None:
    """Mutate validated clip dicts to use beat-snapped windows and re-resolve media."""
    by_clip = {item["clip_id"]: item for item in plan.get("clips") or []}
    full_source = video_path_for(project)
    for clip in clips:
        planned = by_clip.get(clip["id"])
        if not planned:
            continue
        start = float(planned["start"])
        end = float(planned["end"])
        if end - start < 0.2:
            continue
        clip["start"] = start
        clip["end"] = end
        if full_source is not None:
            clip["source_path"] = str(full_source)
            clip["media_offset"] = start
            continue
        section = clip_media_path(project, {**clip, "start": start, "end": end})
        if section is None:
            raise ValueError(
                f"Beat-sync extended clip '{clip.get('label', clip['id'])}' outside its downloaded section. "
                "Try a smaller tolerance or download a wider range."
            )
        clip["source_path"] = str(section["path"])
        clip["media_offset"] = float(section["offset"])


# --------------------------------------------------------------------- export worker
def render_project_export(project_id: str, request: ExportRequest, job: Job) -> dict[str, Any]:
    """Worker: render selected clips to ``backend/exports/<project_id>/``."""
    project = load_project(project_id)
    if project is None:
        raise FileNotFoundError("Project not found")
    if not project.get("has_audio", True):
        raise ValueError("The source video has no audio track, so it cannot be rendered.")

    clips = _validate_clips(project, request)

    # ------------------------------------------------------------ music + beat plan
    music_path: Path | None = None
    if request.beat_sync:
        if not request.music_enabled:
            raise ValueError("Enable background music before using beat-synced cuts.")
        if request.mode != "merged":
            raise ValueError("Beat-synced cuts require merged compilation mode.")
    if request.music_enabled or request.beat_sync:
        music_path = _resolve_export_music_path(project, request)
        if music_path is None:
            raise ValueError(
                "Background music is enabled but no music file is set for this project. "
                "Upload or pick a local .mp3/.wav/.m4a first."
            )

    mix_music: dict[str, Any] | None = None
    if request.music_enabled and music_path is not None and request.music_volume > 0:
        mix_music = {
            "path": str(music_path),
            "volume": request.music_volume / 100.0,
            "start": float(request.music_start),
            "fade_out": bool(request.music_fade_out),
            "fade_duration": float(request.music_fade_duration),
        }
    music_info: dict[str, Any] | None = None
    if request.music_enabled and music_path is not None:
        music_info = {
            "filename": music_path.name,
            "path": str(music_path),
            "enabled": True,
            "original_volume": request.original_volume,
            "music_volume": request.music_volume,
            "music_start": request.music_start,
            "fade_out": request.music_fade_out,
            "fade_duration": request.music_fade_duration,
        }

    beat_info: dict[str, Any] | None = None
    if request.beat_sync and music_path is not None:
        job.update(progress=1.0, message="Detecting beats and snapping cuts to the music…")
        try:
            analysis = analyze_music(music_path)
            plan_clips: list[dict[str, Any]] = []
            for clip in clips:
                min_start, max_end = clip_source_bounds(project, clip)
                plan_clips.append(
                    {
                        "id": clip["id"],
                        "label": clip["label"],
                        "start": clip["start"],
                        "end": clip["end"],
                        "min_start": min_start,
                        "max_end": max_end,
                    }
                )
            plan = plan_beat_sync(
                plan_clips,
                analysis,
                transition=request.transition,
                transition_duration=request.transition_duration,
                tolerance=request.beat_sync_tolerance,
                music_start=request.music_start,
            )
            _reapply_plan_to_clips(project, clips, plan)
            beat_info = {
                "bpm": plan["bpm"],
                "method": plan["method"],
                "tolerance": plan["tolerance"],
                "music_start": plan.get("music_start", 0.0),
                "cut_times": plan["cut_times"],
                "timeline_duration": plan["timeline_duration"],
                "total_shift": plan["total_shift"],
                "clips": plan["clips"],
                "beat_times": plan["beat_times"],
            }
        except (ValueError, RuntimeError, FileNotFoundError) as exc:
            raise ValueError(f"Beat-sync failed: {exc}") from exc

    workspace = project_dir(project_id)
    exports_dir = export_dir(project_id)
    batch_id = uuid.uuid4().hex[:8]
    subs_root = workspace / "subs" / batch_id
    tmp_root = workspace / "tmp" / batch_id
    subs_root.mkdir(parents=True, exist_ok=True)
    tmp_root.mkdir(parents=True, exist_ok=True)
    fonts_rel = os.path.relpath(FONTS_DIR, workspace).replace("\\", "/")

    out_w, out_h, fps = output_frame(project, request)
    effective = detect_hardware()["effective"]
    config = load_config()
    use_gpu = effective.get("video_encoder") == "h264_nvenc"
    ctx = RenderContext(
        use_gpu=use_gpu,
        preset=str(effective.get("encoder_preset") or config.encoder_preset) if use_gpu else config.encoder_preset,
        quality=int(config.encoder_quality),
        cpu_preset=config.encoder_preset,
        warnings=[],
    )

    prefix = datetime.now().strftime("%Y%m%d-%H%M%S")
    title_slug = _safe_slug(str(project.get("title") or "project"), 32, "project")
    captions_map = project.get("captions") or {}
    warnings: list[str] = []
    rendered: list[dict[str, Any]] = []
    temp_dirs = [subs_root, tmp_root]

    try:
        # ---------------------------------------------------------- individual
        if request.mode == "individual":
            total_clips = len(clips)
            for index, clip in enumerate(clips):
                job.check_cancelled()
                span = 98.0 / total_clips
                base_pct = 1.0 + index * span
                label = clip["label"]
                duration = clip["end"] - clip["start"]
                job.update(progress=base_pct, message=f"[{index + 1}/{total_clips}] Rendering '{label}'…")

                ass_rel: str | None = None
                if request.captions_enabled:
                    caption = captions_map.get(clip["id"])
                    segments = (caption or {}).get("segments") if caption else None
                    if segments:
                        rel = f"subs/{batch_id}/clip_{index:02d}.ass"
                        count = write_ass(
                            workspace / rel,
                            segments,
                            duration,
                            request.style,
                            out_w,
                            out_h,
                            clip_start=clip["start"],
                        )
                        if count > 0:
                            ass_rel = rel
                        else:
                            warnings.append(f"Clip '{label}' has no caption text inside its trimmed range; captions skipped.")
                    else:
                        warnings.append(f"Clip '{label}' has no captions yet; rendered without captions.")

                filename = f"{prefix}_{title_slug}_{index + 1:02d}_{_safe_slug(label, 24)}.mp4"
                output_path = _unique_path(exports_dir, filename[:-4])
                on_progress = job_progress_mapper(job, base_pct, base_pct + span * 0.96, f"[{index + 1}/{total_clips}] Rendering '{label}'…")
                _render_single_clip(
                    source=Path(clip["source_path"]),
                    workspace=workspace,
                    out_w=out_w,
                    out_h=out_h,
                    fps=fps,
                    aspect=request.aspect,
                    vertical_fill=request.vertical_fill,
                    clip=clip,
                    output_path=output_path,
                    ass_rel=ass_rel,
                    fonts_rel=fonts_rel,
                    apply_fade_in=request.fade_in,
                    apply_fade_out=request.fade_out,
                    fade_duration=request.fade_duration,
                    ctx=ctx,
                    on_progress=on_progress,
                    vertical_scale=request.vertical_scale,
                    vertical_offset_y=request.vertical_offset_y,
                    blur_sigma=request.blur_sigma,
                    darken=request.darken,
                    original_volume=request.original_volume / 100.0,
                    music=mix_music,
                    music_fade_out=request.music_fade_out,
                    music_fade_duration=request.music_fade_duration,
                )
                sidecars: list[tuple[str, Path]] = []
                if request.subtitles_sidecar:
                    caption = captions_map.get(clip["id"])
                    segments = (caption or {}).get("segments") if caption else None
                    if segments:
                        sidecars = _write_sidecars(
                            video_path=output_path,
                            segments=segments,
                            duration=duration,
                            style=request.style,
                            out_w=out_w,
                            out_h=out_h,
                            clip_start=clip["start"],
                        )
                rendered.append(
                    _manifest_entry(
                        output_path,
                        clips=[clip],
                        mode="individual",
                        label=label,
                        request=request,
                        subtitles=sidecars,
                        music_info=music_info,
                        beat_info=None,
                    )
                )
        # -------------------------------------------------------------- merged
        else:
            total_clips = len(clips)
            prepared: list[dict[str, Any]] = []
            # Stage 1: normalize + caption every clip into an intermediate (0..68%).
            for index, clip in enumerate(clips):
                job.check_cancelled()
                label = clip["label"]
                duration = clip["end"] - clip["start"]
                base_pct = 1.0 + (index / total_clips) * 67.0
                span = 67.0 / total_clips
                job.update(progress=base_pct, message=f"[{index + 1}/{total_clips}] Preparing '{label}'…")
                ass_rel = None
                if request.captions_enabled:
                    caption = captions_map.get(clip["id"])
                    segments = (caption or {}).get("segments") if caption else None
                    if segments:
                        rel = f"subs/{batch_id}/clip_{index:02d}.ass"
                        count = write_ass(
                            workspace / rel,
                            segments,
                            duration,
                            request.style,
                            out_w,
                            out_h,
                            clip_start=clip["start"],
                        )
                        if count > 0:
                            ass_rel = rel
                        else:
                            warnings.append(f"Clip '{label}' has no caption text inside its trimmed range; captions skipped.")
                    else:
                        warnings.append(f"Clip '{label}' has no captions yet; rendered without captions.")
                tmp_video = tmp_root / f"clip_{index:02d}.mp4"
                on_progress = job_progress_mapper(job, base_pct, base_pct + span * 0.96, f"[{index + 1}/{total_clips}] Preparing '{label}'…")
                _render_single_clip(
                    source=Path(clip["source_path"]),
                    workspace=workspace,
                    out_w=out_w,
                    out_h=out_h,
                    fps=fps,
                    aspect=request.aspect,
                    vertical_fill=request.vertical_fill,
                    clip=clip,
                    output_path=tmp_video,
                    ass_rel=ass_rel,
                    fonts_rel=fonts_rel,
                    apply_fade_in=False,
                    apply_fade_out=False,
                    fade_duration=request.fade_duration,
                    ctx=ctx,
                    on_progress=on_progress,
                    vertical_scale=request.vertical_scale,
                    vertical_offset_y=request.vertical_offset_y,
                    blur_sigma=request.blur_sigma,
                    darken=request.darken,
                    original_volume=1.0,
                    music=None,
                )
                actual = float(probe_media(tmp_video).get("duration") or duration)
                prepared.append({"clip": clip, "path": tmp_video, "duration": max(0.1, actual)})

            merged_name = f"{prefix}_{title_slug}_merged.mp4"
            final_path = _unique_path(exports_dir, merged_name[:-4])
            job.update(progress=70.0, message="Stitching clips with transitions…")

            if len(prepared) == 1:
                # Single clip compilation: render directly with fade settings.
                only = prepared[0]
                dur = only["clip"]["end"] - only["clip"]["start"]
                ass_rel = None
                if request.captions_enabled:
                    rel = f"subs/{batch_id}/clip_00.ass"
                    if (workspace / rel).is_file():
                        ass_rel = rel
                on_progress = job_progress_mapper(job, 70.0, 98.0, "Rendering final clip…")
                _render_single_clip(
                    source=Path(only["clip"]["source_path"]),
                    workspace=workspace,
                    out_w=out_w,
                    out_h=out_h,
                    fps=fps,
                    aspect=request.aspect,
                    vertical_fill=request.vertical_fill,
                    clip=only["clip"],
                    output_path=final_path,
                    ass_rel=ass_rel,
                    fonts_rel=fonts_rel,
                    apply_fade_in=request.fade_in,
                    apply_fade_out=request.fade_out,
                    fade_duration=request.fade_duration,
                    ctx=ctx,
                    on_progress=on_progress,
                    vertical_scale=request.vertical_scale,
                    vertical_offset_y=request.vertical_offset_y,
                    blur_sigma=request.blur_sigma,
                    darken=request.darken,
                    original_volume=request.original_volume / 100.0,
                    music=mix_music,
                    music_fade_out=request.music_fade_out,
                    music_fade_duration=request.music_fade_duration,
                )
            else:
                on_progress = job_progress_mapper(job, 70.0, 98.0, "Stitching clips with transitions…")
                _stitch_merged(
                    clip_paths=[p["path"] for p in prepared],
                    durations=[p["duration"] for p in prepared],
                    workspace=workspace,
                    output_path=final_path,
                    transition=request.transition,
                    requested_transition_duration=request.transition_duration,
                    fade_in=request.fade_in,
                    fade_out=request.fade_out,
                    fade_duration=request.fade_duration,
                    ctx=ctx,
                    on_progress=on_progress,
                    original_volume=request.original_volume / 100.0,
                    music=mix_music,
                    music_fade_out=request.music_fade_out,
                    music_fade_duration=request.music_fade_duration,
                )
            label = f"Merged ({len(prepared)} clips)" if len(prepared) > 1 else clips[0]["label"]
            sidecars = []
            if request.subtitles_sidecar and len(prepared) >= 1:
                durations = [p["duration"] for p in prepared]
                if len(prepared) == 1:
                    offsets, total_duration = [0.0], durations[0]
                else:
                    offsets, total_duration = _merged_offsets(
                        durations, request.transition, request.transition_duration
                    )
                combined_segments: list[dict[str, Any]] = []
                for prepared_item, offset in zip(prepared, offsets):
                    clip_info = prepared_item["clip"]
                    caption = captions_map.get(clip_info["id"])
                    segments = (caption or {}).get("segments") if caption else None
                    if not segments:
                        continue
                    combined_segments.extend(
                        clip_and_shift_segments(
                            segments,
                            clip_info["start"],
                            min(
                                prepared_item["duration"],
                                float(clip_info["end"]) - float(clip_info["start"]),
                            ),
                            offset=offset,
                        )
                    )
                combined_segments.sort(key=lambda s: s["start"])
                if combined_segments:
                    sidecars = _write_sidecars(
                        video_path=final_path,
                        segments=combined_segments,
                        duration=total_duration,
                        style=request.style,
                        out_w=out_w,
                        out_h=out_h,
                        clip_start=0.0,
                    )
            rendered.append(
                _manifest_entry(
                    final_path,
                    clips=clips,
                    mode="merged",
                    label=label,
                    request=request,
                    subtitles=sidecars,
                    music_info=music_info,
                    beat_info=beat_info,
                )
            )

        # Persist export manifest on the project.
        def _save_exports(p: dict[str, Any]) -> dict[str, Any]:
            p["exports"] = list(rendered) + list(p.get("exports") or [])
            return p

        mutate_project(project_id, _save_exports)

        all_warnings: list[str] = []
        messages = list(warnings) + list(ctx.warnings or [])
        if ctx.fallback_used:
            messages.append("NVIDIA NVENC failed during rendering; outputs were encoded on CPU (libx264).")
        for warning in messages:
            if warning and warning not in all_warnings:
                all_warnings.append(warning)

        job.update(progress=100, message=f"Exported {len(rendered)} file(s)")
        return {
            "project_id": project_id,
            "output_dir": str(exports_dir.resolve()),
            "exports": rendered,
            "warnings": all_warnings,
            "encoder": "h264_nvenc" if ctx.use_gpu else "libx264",
            "gpu_fallback": ctx.fallback_used,
            "music": music_info,
            "beat_sync": beat_info,
        }
    finally:
        for directory in temp_dirs:
            shutil.rmtree(directory, ignore_errors=True)


def job_progress_mapper(job: Job, start_pct: float, end_pct: float, message: str) -> Callable[[float], None]:
    span = max(0.0, end_pct - start_pct)

    def _callback(fraction: float) -> None:
        pct = start_pct + span * max(0.0, min(1.0, float(fraction)))
        job.update(progress=pct, message=message)

    return _callback


def _manifest_entry(
    path: Path,
    *,
    clips: list[dict[str, Any]],
    mode: str,
    label: str,
    request: ExportRequest,
    subtitles: list[tuple[str, Path]] | None = None,
    music_info: dict[str, Any] | None = None,
    beat_info: dict[str, Any] | None = None,
) -> dict[str, Any]:
    info: dict[str, Any] = {}
    try:
        info = probe_media(path)
    except Exception:
        pass
    subtitle_entries: list[dict[str, Any]] = []
    for fmt, subtitle_path in subtitles or []:
        subtitle_entries.append(
            {
                "format": fmt,
                "filename": subtitle_path.name,
                "size": subtitle_path.stat().st_size if subtitle_path.exists() else 0,
            }
        )
    return {
        "id": f"exp_{uuid.uuid4().hex[:8]}",
        "filename": path.name,
        "path": str(path.resolve()),
        "size": path.stat().st_size if path.exists() else 0,
        "duration": info.get("duration") or 0,
        "width": info.get("width") or 0,
        "height": info.get("height") or 0,
        "fps": info.get("fps") or 0,
        "mode": mode,
        "clip_ids": [c["id"] for c in clips],
        "label": label,
        "aspect": request.aspect,
        "vertical_fill": request.vertical_fill if request.aspect == "vertical" else None,
        "vertical_scale": request.vertical_scale if request.aspect == "vertical" else None,
        "vertical_offset_y": request.vertical_offset_y if request.aspect == "vertical" else None,
        "blur_sigma": request.blur_sigma if request.aspect == "vertical" and request.vertical_fill == "blur" else None,
        "darken": request.darken if request.aspect == "vertical" and request.vertical_fill == "blur" else None,
        "transition": request.transition if mode == "merged" else None,
        "music": (
            {k: v for k, v in music_info.items() if k != "path"} if music_info else None
        ),
        "beat_sync": (
            {k: v for k, v in beat_info.items() if k != "beat_times"} if beat_info else None
        ),
        "bpm": beat_info.get("bpm") if beat_info else None,
        "subtitles": subtitle_entries,
        "created_at": now_iso(),
    }


__all__ = [
    "ExportRequest",
    "XFADE_TRANSITIONS",
    "output_frame",
    "render_project_export",
]
