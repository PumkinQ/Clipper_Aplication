"""Word-level auto-captioning with faster-whisper (CPU int8 / CUDA float16).

Transcription is only executed on the selected clips: each clip's audio segment
is extracted to a small temporary WAV, transcribed with word timestamps and the
result is stored with ABSOLUTE timestamps (matching the project timeline) so
that later trimming/extending of a clip keeps captions aligned.
"""
from __future__ import annotations

import re
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any, Callable, Literal

from pydantic import BaseModel, Field

from config import MODELS_DIR, load_config
from services.hardware import detect_hardware
from services.jobs import Job, jobs
from services.media import extract_analysis_audio
from services.projects import (
    analysis_audio_path,
    clip_media_path,
    mutate_project,
    now_iso,
    video_path_for,
)

WhisperModelSize = Literal["tiny", "base", "small", "medium", "large-v3", "large-v3-turbo", "turbo"]

# Speech cleanup applied before Whisper: remove rumble/hiss and even out loudness
# so Indonesian speech (and quiet recordings) transcribe more reliably.
SPEECH_AUDIO_FILTER = "highpass=f=80,lowpass=f=8000,loudnorm"

_model_lock = threading.Lock()
_model_cache: dict[tuple[str, str, str], Any] = {}


class TranscribeRequest(BaseModel):
    clip_ids: list[str] | None = None
    model_size: WhisperModelSize | None = None
    language: str = Field(default="id", max_length=16)
    use_vad: bool = True
    initial_prompt: str | None = Field(default=None, max_length=1000)


# --------------------------------------------------------------------- model mgmt
def resolve_whisper_runtime() -> dict[str, str]:
    """Resolve device/compute_type from hardware + saved config."""
    effective = detect_hardware()["effective"]
    return {
        "device": effective["whisper_device"],
        "compute_type": effective["whisper_compute_type"],
    }


def _load_model(model_size: str, device: str, compute_type: str):
    key = (model_size, device, compute_type)
    with _model_lock:
        cached = _model_cache.get(key)
        if cached is not None:
            return cached, device, compute_type
        try:
            from faster_whisper import WhisperModel

            model = WhisperModel(
                model_size,
                device=device,
                compute_type=compute_type,
                download_root=str(MODELS_DIR),
            )
        except Exception as exc:
            if device != "cuda":
                raise RuntimeError(
                    f"Could not load faster-whisper model '{model_size}': {exc}. "
                    "The model is downloaded on first use – check your internet connection."
                ) from exc
            # Safe fallback: CUDA requested/auto-detected but unavailable at runtime.
            print(f"[transcriber] CUDA unavailable ({exc}); falling back to CPU int8", flush=True)
            from faster_whisper import WhisperModel

            model = WhisperModel(model_size, device="cpu", compute_type="int8", download_root=str(MODELS_DIR))
            key = (model_size, "cpu", "int8")
            device, compute_type = "cpu", "int8"
        _model_cache[key] = model
        return model, device, compute_type


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _extract_words(text: str, start: float, end: float) -> list[dict[str, Any]]:
    """Distribute timings across words proportionally by character length."""
    tokens = [t for t in re.split(r"\s+", (text or "").strip()) if t]
    if not tokens:
        return []
    weights = [len(t) + 1 for t in tokens]
    total = float(sum(weights))
    cursor = start
    span = max(0.01, end - start)
    words: list[dict[str, Any]] = []
    for token, weight in zip(tokens, weights):
        duration = span * (weight / total)
        words.append(
            {
                "word": token,
                "start": round(cursor, 3),
                "end": round(min(end, cursor + duration), 3),
                "probability": 0.5,
            }
        )
        cursor += duration
    return words


def _shift_segments(segments: list[dict[str, Any]], offset: float) -> list[dict[str, Any]]:
    """Shift clip-relative transcription segments to absolute project timestamps."""
    if not offset:
        return segments
    shifted: list[dict[str, Any]] = []
    for segment in segments:
        words = [
            {
                **word,
                "start": round(float(word["start"]) + offset, 3),
                "end": round(float(word["end"]) + offset, 3),
            }
            for word in segment.get("words") or []
        ]
        shifted.append(
            {
                **segment,
                "start": round(float(segment["start"]) + offset, 3),
                "end": round(float(segment["end"]) + offset, 3),
                "words": words,
            }
        )
    return shifted


def _normalize_segments(segments: list[dict[str, Any]], duration: float) -> list[dict[str, Any]]:
    cleaned: list[dict[str, Any]] = []
    for segment in segments:
        text = re.sub(r"\s+", " ", str(segment.get("text") or "")).strip()
        if not text:
            continue
        start = _clamp(float(segment.get("start") or 0.0), 0.0, duration)
        end = _clamp(float(segment.get("end") or start + 0.5), start + 0.05, duration)
        words = []
        for word in segment.get("words") or []:
            token = re.sub(r"\s+", " ", str(word.get("word") or "")).strip()
            if not token:
                continue
            w_start = _clamp(float(word.get("start") or start), 0.0, duration)
            w_end = _clamp(float(word.get("end") or w_start + 0.1), w_start + 0.01, duration)
            words.append(
                {
                    "word": token,
                    "start": round(w_start, 3),
                    "end": round(w_end, 3),
                    "probability": round(float(word.get("probability") or 0.0), 3),
                }
            )
        if not words:
            words = _extract_words(text, start, end)
        cleaned.append(
            {
                "start": round(start, 3),
                "end": round(end, 3),
                "text": " ".join(w["word"] for w in words),
                "words": words,
            }
        )
    cleaned.sort(key=lambda s: s["start"])
    return cleaned


# --------------------------------------------------------------------- transcription
def transcribe_media(
    media_path: str | Path,
    start: float,
    end: float,
    *,
    model_size: str = "base",
    language: str | None = None,
    use_vad: bool = True,
    initial_prompt: str | None = None,
    device: str | None = None,
    compute_type: str | None = None,
    on_progress: Callable[[float], None] | None = None,
    on_status: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Transcribe a ``[start, end]`` segment with word-level timestamps.

    Returned segment/word timestamps are shifted to be relative to 0 (clip start).
    """
    runtime = resolve_whisper_runtime()
    device = device or runtime["device"]
    compute_type = compute_type or runtime["compute_type"]
    duration = max(0.1, float(end) - float(start))

    if on_status:
        on_status(f"Loading Whisper model '{model_size}'…")
    model, used_device, used_compute = _load_model(model_size, device, compute_type)

    tmp_dir = Path(tempfile.mkdtemp(prefix="clipper_whisper_"))
    wav_path = tmp_dir / "clip.wav"
    try:
        if on_status:
            on_status("Cleaning and extracting clip audio…")
        extract_analysis_audio(
            media_path,
            wav_path,
            start=start,
            clip_duration=duration,
            audio_filters=SPEECH_AUDIO_FILTER,
        )

        prompt = (initial_prompt or "").strip() or None

        def _run(vad: bool):
            lang = None if (not language or language == "auto") else language
            segments_iter, info = model.transcribe(
                str(wav_path),
                language=lang,
                word_timestamps=True,
                vad_filter=vad,
                vad_parameters=(
                    {"min_silence_duration_ms": 300, "speech_pad_ms": 200} if vad else None
                ),
                beam_size=5,
                condition_on_previous_text=True,
                initial_prompt=prompt,
            )
            out: list[dict[str, Any]] = []
            for seg in segments_iter:
                words = []
                for word in getattr(seg, "words", None) or []:
                    token = (word.word or "").strip()
                    if not token:
                        continue
                    words.append(
                        {
                            "word": token,
                            "start": round(float(word.start), 3),
                            "end": round(float(word.end), 3),
                            "probability": round(float(word.probability or 0.0), 3),
                        }
                    )
                out.append(
                    {
                        "start": float(seg.start),
                        "end": float(seg.end),
                        "text": (seg.text or "").strip(),
                        "words": words,
                    }
                )
                if on_progress and duration > 0:
                    on_progress(_clamp(float(seg.end) / duration, 0.0, 1.0))
            return out, info

        def _attempt(vad: bool):
            try:
                return _run(vad)
            except Exception as exc:  # noqa: BLE001
                text = str(exc).lower()
                # VAD model can be unavailable offline; retry without it.
                if vad and ("vad" in text or "silero" in text or "onnx" in text):
                    if on_status:
                        on_status("VAD unavailable, transcribing without it…")
                    return _run(False)
                raise

        try:
            raw_segments, info = _attempt(use_vad)
        except Exception as exc:  # noqa: BLE001
            if used_device == "cuda":
                # Runtime CUDA failure (missing cuBLAS/cuDNN etc.) -> safe CPU fallback.
                print(f"[transcriber] CUDA transcription failed ({exc}); retrying on CPU", flush=True)
                if on_status:
                    on_status("CUDA failed, falling back to CPU…")
                model, used_device, used_compute = _load_model(model_size, "cpu", "int8")
                raw_segments, info = _attempt(use_vad)
            else:
                raise RuntimeError(f"Transcription failed: {exc}") from exc

        segments = _normalize_segments(raw_segments, duration)
        return {
            "language": getattr(info, "language", None) or language or "unknown",
            "language_probability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 3),
            "duration": round(duration, 3),
            "segments": segments,
            "model": model_size,
            "device": used_device,
            "compute_type": used_compute,
        }
    finally:
        try:
            wav_path.unlink(missing_ok=True)
        except OSError:
            pass
        try:
            tmp_dir.rmdir()
        except OSError:
            pass


def transcribe_project_clips(project_id: str, request: TranscribeRequest, job: Job) -> dict[str, Any]:
    """Worker: transcribe selected (or explicitly requested) clips of a project."""
    from services.projects import load_project

    project = load_project(project_id)
    if project is None:
        raise FileNotFoundError("Project not found")
    full_source = video_path_for(project)
    audio_fallback = analysis_audio_path(project)

    clips = project.get("clips") or []
    requested_ids = request.clip_ids
    if requested_ids:
        selected = [c for c in clips if c["id"] in set(requested_ids)]
        missing = [cid for cid in requested_ids if cid not in {c["id"] for c in clips}]
        if missing:
            raise ValueError(f"Unknown clip id(s): {', '.join(missing)}")
    else:
        selected = [c for c in clips if c.get("selected", True)]
    if not selected:
        raise ValueError("No clips are selected for captioning. Select at least one clip first.")

    config = load_config()
    model_size = request.model_size or config.whisper_model or "base"
    language = (request.language or "id").strip() or "id"
    initial_prompt = (request.initial_prompt or "").strip() or None
    runtime = resolve_whisper_runtime()
    job.update(progress=1, message=f"Preparing Whisper '{model_size}' on {runtime['device'].upper()}…")

    total = len(selected)
    results: dict[str, Any] = {}
    used_device = runtime["device"]
    used_compute = runtime["compute_type"]

    for index, clip in enumerate(selected):
        job.check_cancelled()
        clip_id = clip["id"]
        start = float(clip["start"])
        end = float(clip["end"])
        span = 100.0 / total
        base_pct = index * span + 1.0
        part = span * 0.96

        def _status(text: str, _clip=clip, _i=index) -> None:
            job.update(message=f"[{_i + 1}/{total}] {_clip.get('label', 'Clip')}: {text}")

        def _progress(fraction: float, _base=base_pct, _part=part, _clip=clip, _i=index) -> None:
            job.update(
                progress=_base + _part * _clamp(fraction, 0.0, 1.0),
                message=f"[{_i + 1}/{total}] Transcribing '{_clip.get('label', 'Clip')}'… {int(fraction * 100)}%",
            )

        _status("starting…")
        # Transcribe only the clip window, using the lightest available media:
        # downloaded section (exact clip), full source video, or the analysis WAV.
        section = clip_media_path(project, clip)
        if full_source is not None:
            media_path = full_source
            media_start, media_end = start, end
        elif section is not None:
            media_path = section["path"]
            offset = float(section["offset"])
            media_start, media_end = offset, offset + (end - start)
        elif audio_fallback is not None:
            media_path = audio_fallback
            media_start, media_end = start, end
        else:
            raise FileNotFoundError(
                "No media available for transcription. Download the selected clip sections first."
            )
        result = transcribe_media(
            media_path,
            media_start,
            media_end,
            model_size=model_size,
            language=language,
            use_vad=request.use_vad,
            initial_prompt=initial_prompt,
            device=runtime["device"],
            compute_type=runtime["compute_type"],
            on_progress=_progress,
            on_status=_status,
        )
        used_device = result["device"]
        used_compute = result["compute_type"]

        caption_doc = {
            "clip_id": clip_id,
            "language": result["language"],
            "language_probability": result["language_probability"],
            # Stored with ABSOLUTE timeline timestamps so trimming keeps alignment.
            "segments": _shift_segments(result["segments"], start),
            "model": model_size,
            "device": used_device,
            "compute_type": used_compute,
            "clip_start": start,
            "clip_end": end,
            "initial_prompt": initial_prompt,
            "created_at": now_iso(),
            "updated_at": now_iso(),
            "edited": False,
        }

        def _save(p: dict[str, Any], _clip_id=clip_id, _doc=caption_doc) -> dict[str, Any]:
            captions = dict(p.get("captions") or {})
            captions[_clip_id] = _doc
            p["captions"] = captions
            return p

        mutate_project(project_id, _save)
        results[clip_id] = {
            "segments": len(result["segments"]),
            "language": result["language"],
            "device": used_device,
        }
        job.update(progress=min(99.0, base_pct + part), message=f"[{index + 1}/{total}] Finished '{clip.get('label', 'Clip')}'")

    job.update(progress=100, message=f"Captioned {len(selected)} clip(s) on {used_device.upper()}")
    return {
        "project_id": project_id,
        "clip_ids": [c["id"] for c in selected],
        "clips": results,
        "model": model_size,
        "language": language,
        "device": used_device,
        "compute_type": used_compute,
    }


# --------------------------------------------------------------------- editing helpers
def rebuild_words(text: str, start: float, end: float) -> list[dict[str, Any]]:
    """Rebuild word timings from edited plain text across ``[start, end]``."""
    return _extract_words(text, start, end)


def normalize_edited_segments(segments: list[dict[str, Any]], existing: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Sanitize caption segments submitted by the UI.

    When the plain text is unchanged from the existing segment, original
    word-level timings are preserved. When text was edited, timings are
    redistributed across the segment so word-by-word highlighting keeps working.
    """
    existing_by_index = existing or []
    result: list[dict[str, Any]] = []
    for index, raw in enumerate(segments):
        try:
            start = float(raw.get("start", 0.0))
            end = float(raw.get("end", start + 0.5))
        except (TypeError, ValueError):
            raise ValueError("Invalid segment timing")
        if end <= start:
            raise ValueError("Caption segment end must be greater than start")
        text = re.sub(r"\s+", " ", str(raw.get("text") or "")).strip()
        words_in = raw.get("words") if isinstance(raw.get("words"), list) else None
        if words_in:
            words: list[dict[str, Any]] = []
            for word in words_in:
                token = re.sub(r"\s+", " ", str(word.get("word") or "")).strip()
                if not token:
                    continue
                try:
                    w_start = float(word.get("start", start))
                    w_end = float(word.get("end", w_start + 0.1))
                except (TypeError, ValueError):
                    continue
                words.append(
                    {
                        "word": token,
                        "start": round(w_start, 3),
                        "end": round(max(w_end, w_start + 0.01), 3),
                        "probability": round(float(word.get("probability") or 0.5), 3),
                    }
                )
            words.sort(key=lambda w: w["start"])
            joined = " ".join(w["word"] for w in words)
            if not text:
                text = joined
            result.append(
                {
                    "id": raw.get("id") or f"seg_{uuid.uuid4().hex[:8]}",
                    "start": round(start, 3),
                    "end": round(end, 3),
                    "text": text or joined,
                    "words": words,
                }
            )
            continue
        if not text:
            # Empty segments are treated as deletions.
            continue
        previous = existing_by_index[index] if index < len(existing_by_index) else None
        prev_text = re.sub(r"\s+", " ", str((previous or {}).get("text") or "")).strip()
        prev_words = (previous or {}).get("words") or []
        if previous and prev_words and prev_text == text and abs(float(previous.get("start", start)) - start) < 0.01 and abs(float(previous.get("end", end)) - end) < 0.01:
            words = prev_words
        else:
            words = rebuild_words(text, start, end)
        result.append(
            {
                "id": raw.get("id") or f"seg_{uuid.uuid4().hex[:8]}",
                "start": round(start, 3),
                "end": round(end, 3),
                "text": text,
                "words": words,
            }
        )
    result.sort(key=lambda s: s["start"])
    return result


__all__ = [
    "SPEECH_AUDIO_FILTER",
    "TranscribeRequest",
    "rebuild_words",
    "normalize_edited_segments",
    "resolve_whisper_runtime",
    "transcribe_media",
    "transcribe_project_clips",
]
