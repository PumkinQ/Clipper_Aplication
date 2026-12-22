"""Server-side waveform peak generation for fast timeline rendering.

Decoding a one-hour WAV inside the browser is slow and memory hungry, so the
backend pre-computes a compact peak array that the frontend renders instantly
with wavesurfer.js.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from services.projects import analysis_audio_path, existing_project_dir


def read_mono_audio(path: str | Path, target_sr: int | None = 16000) -> tuple[np.ndarray, int]:
    """Read audio as float32 mono, resampling linearly if needed."""
    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    mono = data.mean(axis=1) if data.shape[1] > 1 else data[:, 0]
    if target_sr and sr != target_sr:
        # Cheap linear resample is sufficient for envelopes/peaks.
        duration = len(mono) / float(sr)
        new_len = max(1, int(round(duration * target_sr)))
        x_old = np.linspace(0.0, duration, num=len(mono), endpoint=False)
        x_new = np.linspace(0.0, duration, num=new_len, endpoint=False)
        mono = np.interp(x_new, x_old, mono).astype(np.float32)
        sr = target_sr
    return np.ascontiguousarray(mono, dtype=np.float32), sr


def default_points(duration: float) -> int:
    """~4 bins per second for long videos, capped for compactness."""
    if duration <= 0:
        return 1000
    return int(min(16000, max(1000, min(duration * 20, duration * 4 + 600))))


def compute_peaks(samples: np.ndarray, points: int) -> list[float]:
    """Compute normalized max-amplitude peaks (0..1) for the given sample array."""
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
    samples, sr = read_mono_audio(audio_path, target_sr=None)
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


def build_and_store_waveform(project_id: str, audio_path: str | Path, duration: float) -> dict[str, Any]:
    directory = existing_project_dir(project_id)
    if not directory:
        raise FileNotFoundError(f"Project {project_id} not found")
    doc = waveform_document(audio_path, duration)
    tmp = directory / "waveform.json.tmp"
    tmp.write_text(json.dumps(doc), encoding="utf-8")
    tmp.replace(directory / "waveform.json")
    return doc


def get_waveform(project: dict[str, Any], points: int | None = None) -> dict[str, Any]:
    """Return stored waveform, (re)building it when missing or more detail is requested."""
    directory = existing_project_dir(project["id"])
    if not directory:
        raise FileNotFoundError("Project not found")
    path = directory / "waveform.json"
    doc: dict[str, Any] | None = None
    if path.is_file():
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            doc = None
    if doc is None:
        audio = analysis_audio_path(project)
        if audio is None:
            raise FileNotFoundError("Analysis audio is not available for this project")
        doc = build_and_store_waveform(project["id"], audio, float(project.get("duration") or 0))
        return doc

    if points and int(points) > int(doc.get("points") or 0) or (points and not path.is_file()):
        audio = analysis_audio_path(project)
        if audio is not None:
            doc = waveform_document(audio, float(project.get("duration") or doc.get("duration") or 0), points=int(points))
            path.write_text(json.dumps(doc), encoding="utf-8")
    return doc
