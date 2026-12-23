"""Fast server-side waveform peak generation for instant timeline rendering.

Audio is decoded through an FFmpeg pipe (mono 8 kHz signed 16-bit PCM) straight
into NumPy — no ``soundfile``/``librosa`` decode in Python. The envelope is
downsampled to ~2,000-4,000 normalized peaks and persisted as a compact
``waveform_peaks.json`` (~30 KB) so a 2-hour project renders in milliseconds.
"""
from __future__ import annotations

import json
import math
import os
import subprocess
from pathlib import Path
from typing import Any

from services.projects import analysis_audio_path, existing_project_dir

WAVEFORM_SAMPLE_RATE = 8000
MIN_PEAKS = 2000
MAX_PEAKS = 4000


def _decode_pcm_with_ffmpeg(path: str | Path, sample_rate: int) -> Any:
    """Decode audio to float32 mono using ``ffmpeg ... -f s16le -``."""
    import numpy as np
    from services.media import get_ffmpeg

    ffmpeg = get_ffmpeg()
    creationflags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
    cmd = [
        ffmpeg,
        "-v", "error",
        "-nostdin",
        "-i", str(path),
        "-vn",
        "-ac", "1",
        "-ar", str(int(sample_rate)),
        "-f", "s16le",
        "-acodec", "pcm_s16le",
        "-",
    ]
    result = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=creationflags,
        check=False,
    )
    if result.returncode != 0:
        detail = (result.stderr or b"").decode("utf-8", "replace").strip()
        raise RuntimeError(f"FFmpeg audio decode failed: {detail[:300] or 'unknown error'}")
    raw = result.stdout
    if not raw:
        return np.zeros(0, dtype=np.float32)
    pcm = np.frombuffer(raw, dtype="<i2")
    return pcm.astype(np.float32) / 32768.0


def _decode_with_soundfile(path: str | Path, target_sr: int | None) -> tuple[Any, int]:
    """Lazy fallback when FFmpeg is unavailable."""
    import numpy as np

    try:
        import soundfile as sf
    except Exception as exc:  # pragma: no cover - optional dependency
        raise RuntimeError(f"Could not decode audio: {exc}") from exc
    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    mono = data.mean(axis=1) if data.shape[1] > 1 else data[:, 0]
    if target_sr and sr != target_sr:
        duration = len(mono) / float(sr)
        new_len = max(1, int(round(duration * target_sr)))
        x_old = np.linspace(0.0, duration, num=len(mono), endpoint=False)
        x_new = np.linspace(0.0, duration, num=new_len, endpoint=False)
        mono = np.interp(x_new, x_old, mono).astype(np.float32)
        sr = target_sr
    return np.ascontiguousarray(mono, dtype=np.float32), sr


def read_mono_audio(path: str | Path, target_sr: int | None = 16000) -> tuple[Any, int]:
    """Read audio as float32 mono via FFmpeg (fast) with a lazy soundfile fallback."""
    sample_rate = int(target_sr) if target_sr else WAVEFORM_SAMPLE_RATE
    try:
        mono = _decode_pcm_with_ffmpeg(path, sample_rate)
        return mono, sample_rate
    except Exception:
        return _decode_with_soundfile(path, target_sr)


def default_points(duration: float) -> int:
    """Compact peak resolution: ~1 point/second clamped to 2,000-4,000 peaks."""
    if duration <= 0:
        return MIN_PEAKS
    return int(min(MAX_PEAKS, max(MIN_PEAKS, round(duration))))


def compute_peaks(samples: Any, points: int) -> list[float]:
    """Compute normalized max-amplitude peaks (0..1) for the given sample array."""
    import numpy as np

    points = max(1, int(points))
    total = len(samples)
    if total == 0:
        return [0.0] * points
    audio = np.abs(samples.astype(np.float32, copy=False))
    per_bin = max(1, math.ceil(total / points))
    usable = min(total, per_bin * points)
    padded = np.zeros(per_bin * points, dtype=np.float32)
    padded[:usable] = audio[:usable]
    peaks = padded.reshape(points, per_bin).max(axis=1)
    peak_max = float(peaks.max()) if peaks.size else 0.0
    if peak_max > 0:
        peaks = peaks / peak_max
    # Mild noise gate so silent regions look clean.
    peaks = np.clip((peaks - 0.01) / 0.99, 0.0, 1.0)
    return [round(float(v), 4) for v in peaks]


def waveform_document(audio_path: str | Path, duration: float, points: int | None = None) -> dict[str, Any]:
    samples, sr = read_mono_audio(audio_path, target_sr=WAVEFORM_SAMPLE_RATE)
    real_duration = len(samples) / float(sr) if sr else duration
    duration = max(float(duration or 0), real_duration)
    target_points = int(points or default_points(duration))
    target_points = max(200, min(40000, target_points))
    return {
        "duration": round(duration, 4),
        "sample_rate": sr,
        "points": target_points,
        "peaks": compute_peaks(samples, target_points),
    }


def _write_json_atomic(path: Path, doc: dict[str, Any]) -> None:
    tmp = path.with_name(f"{path.name}.tmp")
    tmp.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def build_and_store_waveform(project_id: str, audio_path: str | Path, duration: float) -> dict[str, Any]:
    directory = existing_project_dir(project_id)
    if not directory:
        raise FileNotFoundError(f"Project {project_id} not found")
    doc = waveform_document(audio_path, duration)
    # Primary compact file (2,000-4,000 peaks, ~30 KB) + legacy alias.
    _write_json_atomic(directory / "waveform_peaks.json", doc)
    _write_json_atomic(directory / "waveform.json", doc)
    return doc


def _load_json(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(value, dict) or not isinstance(value.get("peaks"), list):
        return None
    return value


def get_waveform(project: dict[str, Any], points: int | None = None) -> dict[str, Any]:
    """Return stored compact waveform peaks, (re)building them when missing."""
    directory = existing_project_dir(project["id"])
    if not directory:
        raise FileNotFoundError("Project not found")
    peaks_path = directory / "waveform_peaks.json"
    legacy_path = directory / "waveform.json"
    doc = _load_json(peaks_path) or _load_json(legacy_path)

    if doc is None:
        audio = analysis_audio_path(project)
        if audio is None:
            raise FileNotFoundError("Analysis audio is not available for this project")
        return build_and_store_waveform(project["id"], audio, float(project.get("duration") or 0))

    if points and int(points) > int(doc.get("points") or 0):
        audio = analysis_audio_path(project)
        if audio is not None:
            doc = waveform_document(
                audio,
                float(project.get("duration") or doc.get("duration") or 0),
                points=int(points),
            )
            _write_json_atomic(peaks_path, doc)
    return doc
