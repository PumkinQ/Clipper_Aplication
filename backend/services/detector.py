"""Highlight detection from audio energy spikes, optionally fused with YouTube's
"Most Replayed" heatmap.

Algorithm overview
------------------
1. Decode/read the analysis WAV (mono 16 kHz PCM).
2. Compute a rolling RMS envelope in dB (1 s window, 0.25 s hop).
3. Smooth the envelope, robustly z-score it against the clip's own median/MAD
   and add a small positive-onset term, producing an ``activity`` curve.
4. Pick local maxima above a sensitivity-dependent threshold.
5. If enabled and available, fuse with the YouTube heatmap curve: audio peaks
   inside hot replay regions get boosted, and hot heatmap maxima without an
   audio peak become extra candidates.
6. Pad every peak (pre/post roll), merge overlapping/nearby windows, enforce a
   minimum duration, rank by score and cap at ``max_clips``.
"""
from __future__ import annotations

import math
import uuid
from typing import Any

import numpy as np
from pydantic import BaseModel, Field
from scipy.signal import find_peaks

from services.waveform import read_mono_audio

HOP_SEC = 0.25
WIN_SEC = 1.0


class DetectionParams(BaseModel):
    """User adjustable highlight detection parameters."""

    sensitivity: float = Field(default=50, ge=0, le=100, description="0 = strict, 100 = detect almost everything")
    pre_pad: float = Field(default=15, ge=0, le=120, description="Seconds kept before each peak")
    post_pad: float = Field(default=15, ge=0, le=120, description="Seconds kept after each peak")
    min_duration: float = Field(default=15, ge=2, le=600)
    min_gap: float = Field(default=5, ge=0, le=120, description="Clips closer than this are merged")
    max_clips: int = Field(default=10, ge=1, le=50)
    use_heatmap: bool = True
    heatmap_weight: float = Field(default=0.5, ge=0, le=1)


# --------------------------------------------------------------------- envelopes
def _smooth(values: np.ndarray, window: int) -> np.ndarray:
    """Edge-padded moving average."""
    window = max(1, int(window))
    if window <= 1 or len(values) == 0:
        return values.astype(np.float64, copy=True)
    if window % 2 == 0:
        window += 1
    pad = window // 2
    padded = np.pad(values.astype(np.float64), (pad, pad), mode="edge")
    kernel = np.ones(window, dtype=np.float64) / window
    return np.convolve(padded, kernel, mode="valid")


def _rolling_db(samples: np.ndarray, sr: int, hop_sec: float = HOP_SEC, win_sec: float = WIN_SEC) -> tuple[np.ndarray, np.ndarray]:
    """Return (frame_center_times, rolling RMS dB) arrays."""
    hop = max(1, int(round(hop_sec * sr)))
    win = max(hop, int(round(win_sec * sr)))
    n = len(samples)
    if n == 0:
        return np.zeros(0, dtype=np.float64), np.zeros(0, dtype=np.float64)
    if n < win:
        samples = np.pad(samples, (0, win - n))
        n = win
    energy = np.square(samples.astype(np.float64))
    csum = np.concatenate([[0.0], np.cumsum(energy)])
    starts = np.arange(0, n - win + 1, hop, dtype=np.int64)
    ends = starts + win
    mean_sq = np.maximum((csum[ends] - csum[starts]) / float(win), 1e-12)
    db = 20.0 * np.log10(np.sqrt(mean_sq) + 1e-6)
    times = (starts + win / 2.0) / float(sr)
    return times, db


def audio_activity(samples: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Compute frame times, activity z-scores and smoothed dB envelope."""
    times, db = _rolling_db(samples, sr)
    if len(db) == 0:
        return times, db, db
    db_smooth = _smooth(db, int(round(2.0 / HOP_SEC)))

    median = float(np.median(db_smooth))
    mad = float(np.median(np.abs(db_smooth - median)))
    std = float(np.std(db_smooth))
    scale = max(1.4826 * mad, 0.75 * std, 1.0)  # dB; floor avoids amplifying silence noise
    loud_z = (db_smooth - median) / scale

    rise = np.maximum(np.diff(db_smooth, prepend=db_smooth[0]), 0.0)
    rise_s = _smooth(rise, int(round(1.0 / HOP_SEC)))
    r_med = float(np.median(rise_s)) if len(rise_s) else 0.0
    r_mad = float(np.median(np.abs(rise_s - r_med))) if len(rise_s) else 0.0
    r_scale = max(1.4826 * r_mad, 0.75 * float(np.std(rise_s)) if len(rise_s) else 0.0, 0.25)
    rise_z = (rise_s - r_med) / r_scale
    rise_z = np.clip(rise_z, 0.0, 6.0)

    activity = 0.85 * loud_z + 0.15 * rise_z
    return times, np.clip(activity, 0.0, None), db_smooth


# --------------------------------------------------------------------- heatmap
def heat_curve_for(heatmap: list[dict[str, Any]] | None, duration: float, sr: int = 16000) -> tuple[np.ndarray, np.ndarray] | None:
    """Rasterize YouTube heatmap cells into a 0..1 curve sampled every HOP_SEC."""
    if not heatmap or duration <= 0:
        return None
    bins = max(1, int(math.ceil(duration / HOP_SEC)))
    curve = np.zeros(bins, dtype=np.float64)
    any_valid = False
    for cell in heatmap:
        try:
            start = float(cell.get("start_time", 0.0))
            end = float(cell.get("end_time", start + HOP_SEC))
            value = float(cell.get("value", 0.0))
        except (TypeError, ValueError, AttributeError):
            continue
        value = min(1.0, max(0.0, value))
        start = max(0.0, min(start, duration))
        end = max(start, min(end, duration))
        first = int(math.floor(start / HOP_SEC))
        last = int(math.ceil(end / HOP_SEC))
        if last <= first:
            last = first + 1
        np.maximum(curve[first:last], value, out=curve[first:last])
        any_valid = True
    if not any_valid or float(curve.max()) <= 0:
        return None
    # Normalize relative to the hottest cell so weak heatmaps still work.
    curve = curve / float(curve.max())
    times = (np.arange(bins, dtype=np.float64) + 0.5) * HOP_SEC
    return times, curve


def _heat_at(times: np.ndarray, curve: np.ndarray, t: float) -> float:
    if len(curve) == 0:
        return 0.0
    idx = int(round(t / HOP_SEC - 0.5))
    idx = min(max(idx, 0), len(curve) - 1)
    return float(curve[idx])


# --------------------------------------------------------------------- detection
def detect_highlights(
    audio_path: str,
    duration: float,
    params: DetectionParams,
    heatmap: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Detect highlight candidates from an analysis WAV. Returns result payload + clips."""
    samples, sr = read_mono_audio(audio_path, target_sr=16000)
    if duration <= 0:
        duration = len(samples) / float(sr)
    if duration <= 0 or len(samples) == 0:
        raise ValueError("The audio track is empty or could not be decoded")

    times, activity, _db = audio_activity(samples, sr)
    sensitivity = float(params.sensitivity)
    z_threshold = 3.2 - 2.2 * (sensitivity / 100.0)  # 3.2 strict -> 1.0 loose

    peak_idx, props = find_peaks(
        activity,
        height=z_threshold,
        distance=max(1, int(round(3.0 / HOP_SEC))),
        prominence=0.25,
    )
    heights = props.get("peak_heights", np.zeros(len(peak_idx)))
    raw_scores = np.clip(heights - z_threshold, 0.0, None)
    max_raw = float(raw_scores.max()) if len(raw_scores) else 0.0

    def _window(center: float) -> tuple[float, float]:
        return (max(0.0, center - params.pre_pad), min(duration, center + params.post_pad))

    candidates: list[dict[str, Any]] = []
    for idx, height in zip(peak_idx, heights):
        center = min(max(float(times[int(idx)]), 0.0), duration)
        start, end = _window(center)
        norm = float(np.clip((float(height) - z_threshold) / max_raw, 0.0, 1.0)) if max_raw > 0 else 0.5
        score = 0.35 + 0.65 * norm
        candidates.append(
            {
                "start": start,
                "end": end,
                "center": center,
                "score": score,
                "audio": True,
                "heat": False,
                "label": "Audio spike",
            }
        )
    audio_peak_count = len(candidates)

    heat_result = heat_curve_for(heatmap, duration) if (params.use_heatmap and heatmap) else None
    heatmap_used = heat_result is not None
    if heat_result is not None:
        heat_times, heat_curve = heat_result
        weight = float(params.heatmap_weight)
        heat_smooth = _smooth(heat_curve, int(round(1.5 / HOP_SEC)))
        heat_threshold = 0.75 - 0.4 * (sensitivity / 100.0)  # 0.75 strict -> 0.35 loose
        h_idx, h_props = find_peaks(
            heat_smooth,
            height=heat_threshold,
            distance=max(1, int(round(3.0 / HOP_SEC))),
            prominence=0.04,
        )
        heat_peaks = [(float(heat_times[int(i)]), float(heat_smooth[int(i)])) for i in h_idx]

        # Fuse audio peaks with heat at their center.
        for cand in candidates:
            heat_value = _heat_at(heat_times, heat_smooth, float(cand["center"]))
            if heat_value > 0:
                cand["heat"] = heat_value >= 0.35
                cand["score"] = (1.0 - weight) * cand["score"] + weight * heat_value
                if cand["heat"]:
                    cand["label"] = "Audio + Most replayed"

        # Add heat-only candidates that are not already covered by an audio window.
        for center, heat_value in heat_peaks:
            covered = any(c["start"] - 1.0 <= center <= c["end"] + 1.0 for c in candidates)
            if covered:
                continue
            start, end = _window(center)
            # Heat-only candidates are scaled by how much the user trusts the heatmap.
            heat_score = min(1.0, 0.55 * (0.6 + 0.4 * weight) + 0.45 * heat_value)
            candidates.append(
                {
                    "start": start,
                    "end": end,
                    "center": center,
                    "score": heat_score,
                    "audio": False,
                    "heat": True,
                    "label": "Most replayed",
                }
            )
    elif params.use_heatmap and not heatmap:
        heatmap_used = False

    def _label(flags: dict[str, bool]) -> str:
        if flags.get("audio") and flags.get("heat"):
            return "Audio + Most replayed"
        if flags.get("heat"):
            return "Most replayed"
        return "Audio spike"

    def _merge(items: list[dict[str, Any]], gap: float) -> list[dict[str, Any]]:
        ordered = sorted(items, key=lambda c: c["start"])
        merged: list[dict[str, Any]] = []
        for item in ordered:
            if merged and item["start"] <= merged[-1]["end"] + gap:
                current = merged[-1]
                current["end"] = max(current["end"], item["end"])
                current["start"] = min(current["start"], item["start"])
                if item["score"] > current["score"]:
                    current["score"] = item["score"]
                    current["center"] = item["center"]
                current["audio"] = current["audio"] or item["audio"]
                current["heat"] = current["heat"] or item["heat"]
                current["label"] = _label(current)
            else:
                merged.append(dict(item))
        return merged

    merged = _merge(candidates, params.min_gap)

    # Enforce minimum duration by expanding around the window midpoint.
    effective_min = min(params.min_duration, duration)
    for clip in merged:
        length = clip["end"] - clip["start"]
        if length < effective_min:
            deficit = effective_min - length
            clip["start"] -= deficit / 2.0
            clip["end"] += deficit / 2.0
    merged = _merge(merged, 0.0)

    # Clamp to the media bounds after expansion.
    for clip in merged:
        clip["start"] = max(0.0, clip["start"])
        clip["end"] = min(duration, clip["end"])
        if clip["end"] - clip["start"] < effective_min and duration >= effective_min:
            # Push back inside the bounds while keeping the requested length.
            if clip["start"] <= 0.0:
                clip["end"] = min(duration, effective_min)
            elif clip["end"] >= duration:
                clip["start"] = max(0.0, duration - effective_min)

    merged = [c for c in merged if c["end"] - c["start"] > 0.5]
    # Rank by score, cap, then present chronologically.
    merged.sort(key=lambda c: (-c["score"], c["start"]))
    merged = merged[: params.max_clips]
    merged.sort(key=lambda c: c["start"])

    clips: list[dict[str, Any]] = []
    for item in merged:
        start = round(float(item["start"]), 2)
        end = round(min(duration, float(item["end"]) + 0.0), 2)
        score = round(float(np.clip(item["score"], 0.0, 1.0)), 3)
        clips.append(
            {
                "id": f"clip_{uuid.uuid4().hex[:8]}",
                "start": start,
                "end": end,
                "score": score,
                "selected": True,
                "label": _label(item),
            }
        )

    # A tiny safety pass after rounding (eliminates zero-length overlaps).
    cleaned: list[dict[str, Any]] = []
    for clip in clips:
        if cleaned and clip["start"] <= cleaned[-1]["end"]:
            overlap = cleaned[-1]["end"] - clip["start"]
            clip["start"] = round(min(clip["end"] - 0.5, clip["start"] + overlap), 2)
            clip["start"] = max(0.0, clip["start"])
        if clip["end"] - clip["start"] >= 0.5:
            cleaned.append(clip)

    return {
        "clips": cleaned,
        "audio_peaks": audio_peak_count,
        "heatmap_used": heatmap_used,
        "heatmap_cells": len(heatmap or []),
        "duration": round(duration, 3),
        "params": params.model_dump(),
    }


def detect_from_project(project: dict[str, Any], params: DetectionParams) -> dict[str, Any]:
    from services.projects import analysis_audio_path

    audio = analysis_audio_path(project)
    if audio is None:
        raise FileNotFoundError("Analysis audio is missing. Re-ingest the project first.")
    return detect_highlights(str(audio), float(project.get("duration") or 0), params, project.get("heatmap"))
