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
   minimum duration and restrict everything to the chosen section (full video,
   front/middle/back third or a custom time range).
7. Rank within the section according to the chosen priority (most hype,
   earliest, middle-focused, latest or evenly spread buckets) and cap at
   ``max_clips`` (1-100, or ``"all"`` / ``0`` for every peak).
"""
from __future__ import annotations

import math
import re
import uuid
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

from services.waveform import read_mono_audio

HOP_SEC = 0.25
WIN_SEC = 1.0

SectionName = Literal["full", "front", "middle", "back", "custom"]
PriorityName = Literal["hype", "earliest", "middle", "latest", "evenly"]


def _parse_seconds(value: Any) -> float | None:
    """Accept numeric seconds or ``HH:MM:SS`` / ``MM:SS`` timestamp strings."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("Timestamps must be seconds or HH:MM:SS / MM:SS strings")
    if isinstance(value, (int, float)):
        seconds = float(value)
    elif isinstance(value, str):
        text = value.strip().replace(",", ".")
        if not text:
            return None
        if ":" not in text:
            try:
                seconds = float(text)
            except ValueError as exc:
                raise ValueError(f"Invalid timestamp: {value!r}") from exc
        else:
            parts = text.split(":")
            if len(parts) > 3 or any(not re.fullmatch(r"\d+(\.\d+)?", part) for part in parts):
                raise ValueError(f"Invalid timestamp: {value!r} (use HH:MM:SS or MM:SS)")
            seconds = 0.0
            for part in parts:
                seconds = seconds * 60.0 + float(part)
    else:
        raise ValueError("Timestamps must be seconds or HH:MM:SS / MM:SS strings")
    if not math.isfinite(seconds) or seconds < 0:
        raise ValueError("Timestamps must be non-negative")
    return seconds


class DetectionParams(BaseModel):
    """User adjustable highlight detection parameters."""

    sensitivity: float = Field(default=50, ge=0, le=100, description="0 = strict, 100 = detect almost everything")
    pre_pad: float = Field(default=15, ge=0, le=120, description="Seconds kept before each peak")
    post_pad: float = Field(default=15, ge=0, le=120, description="Seconds kept after each peak")
    min_duration: float = Field(default=15, ge=2, le=600)
    min_gap: float = Field(default=5, ge=0, le=120, description="Clips closer than this are merged")
    max_clips: int | Literal["all"] = Field(
        default=10,
        description="1-100 clips; 'all' (or 0) keeps every peak above the sensitivity threshold",
    )
    section: SectionName = Field(default="full", description="full, front, middle, back or custom")
    custom_start: float | None = Field(default=None, ge=0, description="Custom range start in seconds")
    custom_end: float | None = Field(default=None, ge=0, description="Custom range end in seconds")
    priority: PriorityName = Field(default="hype", description="hype, earliest, middle, latest or evenly")
    use_heatmap: bool = True
    heatmap_weight: float = Field(default=0.5, ge=0, le=1)

    @field_validator("max_clips", mode="before")
    @classmethod
    def _normalize_max_clips(cls, value: Any) -> int | str:
        if value is None:
            return 10
        if isinstance(value, bool):
            raise ValueError("max_clips must be an integer 1-100 or 'all'")
        if isinstance(value, str):
            text = value.strip().lower()
            if text in {"", "all", "unlimited", "*", "every"}:
                return "all"
            try:
                value = int(text)
            except ValueError as exc:
                raise ValueError("max_clips must be an integer 1-100 or 'all'") from exc
        if isinstance(value, float):
            if not math.isfinite(value) or value != int(value):
                raise ValueError("max_clips must be an integer 1-100 or 'all'")
            value = int(value)
        if isinstance(value, int):
            if value == 0:
                return "all"
            if 1 <= value <= 100:
                return value
        raise ValueError("max_clips must be an integer 1-100 or 'all'")

    @field_validator("custom_start", "custom_end", mode="before")
    @classmethod
    def _normalize_custom_times(cls, value: Any) -> float | None:
        return _parse_seconds(value)

    @field_validator("section", "priority", mode="before")
    @classmethod
    def _normalize_choice(cls, value: Any) -> str:
        if isinstance(value, str):
            text = value.strip().lower()
            aliases = {
                "beginning": "front",
                "start": "front",
                "front": "front",
                "center": "middle",
                "mid": "middle",
                "middle": "middle",
                "end": "back",
                "back": "back",
                "full": "full",
                "all": "full",
                "custom": "custom",
                "custom_range": "custom",
                "most_hype": "hype",
                "highest": "hype",
                "hype": "hype",
                "earliest": "earliest",
                "front_first": "earliest",
                "latest": "latest",
                "back_first": "latest",
                "even": "evenly",
                "evenly": "evenly",
                "evenly_spread": "evenly",
            }
            if text in aliases:
                return aliases[text]
        return value


def section_bounds(duration: float, params: DetectionParams) -> tuple[float, float]:
    """Resolve the requested section into clamped ``(start, end)`` seconds."""
    duration = max(0.0, float(duration))
    if params.section == "front":
        return 0.0, duration / 3.0
    if params.section == "middle":
        return duration / 3.0, duration * 2.0 / 3.0
    if params.section == "back":
        return duration * 2.0 / 3.0, duration
    if params.section == "custom":
        start = float(params.custom_start) if params.custom_start is not None else 0.0
        end = float(params.custom_end) if params.custom_end is not None else duration
        start = min(max(0.0, start), duration)
        end = min(max(0.0, end), duration)
        if end <= start:
            raise ValueError("Custom range end must be after its start")
        return start, end
    return 0.0, duration


def _select_candidates(
    merged: list[dict[str, Any]],
    params: DetectionParams,
    bounds_start: float,
    bounds_end: float,
) -> list[dict[str, Any]]:
    """Pick clips inside the section according to the chosen priority."""
    if not merged:
        return []
    chronological = sorted(merged, key=lambda c: c["start"])
    max_clips = params.max_clips
    if max_clips == "all":
        # "All" always keeps every peak above the sensitivity threshold.
        return chronological
    requested = int(max_clips)
    priority = params.priority
    if priority == "evenly":
        span = max(1e-6, bounds_end - bounds_start)
        buckets = max(1, requested)
        best_per_bucket: dict[int, dict[str, Any]] = {}
        for clip in chronological:
            center = float(clip.get("center", (clip["start"] + clip["end"]) / 2.0))
            index = int(math.floor((center - bounds_start) / span * buckets))
            index = min(max(index, 0), buckets - 1)
            current = best_per_bucket.get(index)
            if current is None or (clip["score"], -clip["start"]) > (current["score"], -current["start"]):
                best_per_bucket[index] = clip
        return sorted(best_per_bucket.values(), key=lambda c: c["start"])

    if priority == "earliest":
        ranked = sorted(chronological, key=lambda c: (c["start"], -c["score"]))
    elif priority == "latest":
        ranked = sorted(chronological, key=lambda c: (-c["start"], -c["score"]))
    elif priority == "middle":
        section_mid = (bounds_start + bounds_end) / 2.0
        ranked = sorted(
            chronological,
            key=lambda c: (
                abs(float(c.get("center", (c["start"] + c["end"]) / 2.0)) - section_mid),
                -c["score"],
                c["start"],
            ),
        )
    else:  # "hype"
        ranked = sorted(chronological, key=lambda c: (-c["score"], c["start"]))
    return sorted(ranked[:requested], key=lambda c: c["start"])


# --------------------------------------------------------------------- envelopes
def _smooth(values: Any, window: int) -> Any:
    """Edge-padded moving average."""
    import numpy as np

    window = max(1, int(window))
    if window <= 1 or len(values) == 0:
        return values.astype(np.float64, copy=True)
    if window % 2 == 0:
        window += 1
    pad = window // 2
    padded = np.pad(values.astype(np.float64), (pad, pad), mode="edge")
    kernel = np.ones(window, dtype=np.float64) / window
    return np.convolve(padded, kernel, mode="valid")


def _rolling_db(samples: Any, sr: int, hop_sec: float = HOP_SEC, win_sec: float = WIN_SEC) -> tuple[Any, Any]:
    """Return (frame_center_times, rolling RMS dB) arrays (fast block-power path)."""
    import numpy as np

    hop = max(1, int(round(hop_sec * sr)))
    win = max(hop, int(round(win_sec * sr)))
    n = len(samples)
    if n == 0:
        return np.zeros(0, dtype=np.float64), np.zeros(0, dtype=np.float64)
    audio = np.asarray(samples, dtype=np.float32).reshape(-1)
    # Pad the tail so the samples split into complete hop-sized blocks.
    n_hops = max(1, int(math.ceil(n / float(hop))))
    padded_len = n_hops * hop
    if padded_len != n:
        audio = np.pad(audio, (0, padded_len - n))
    blocks = audio.reshape(n_hops, hop)
    # Mean square per hop block without materialising a squared copy.
    power = np.einsum("ij,ij->i", blocks, blocks, dtype=np.float64) / float(hop)
    win_hops = max(1, int(round(win / float(hop))))
    if n_hops < win_hops:
        power = np.pad(power, (0, win_hops - n_hops), mode="constant")
        n_hops = win_hops
    csum = np.concatenate([[0.0], np.cumsum(power)])
    starts = np.arange(0, n_hops - win_hops + 1, dtype=np.int64)
    mean_sq = np.maximum((csum[starts + win_hops] - csum[starts]) / float(win_hops), 1e-12)
    db = 20.0 * np.log10(np.sqrt(mean_sq) + 1e-6)
    frame_count = len(starts)
    total_samples = min(padded_len, n) if padded_len == n else n
    centers = (starts * hop + min(win, padded_len) / 2.0) / float(sr)
    if frame_count and total_samples:
        centers = np.minimum(centers, total_samples / float(sr))
    return centers.astype(np.float64), db


def audio_activity(samples: Any, sr: int) -> tuple[Any, Any, Any]:
    """Compute frame times, activity z-scores and smoothed dB envelope."""
    import numpy as np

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
def heat_curve_for(heatmap: list[dict[str, Any]] | None, duration: float, sr: int = 16000) -> tuple[Any, Any] | None:
    """Rasterize YouTube heatmap cells into a 0..1 curve sampled every HOP_SEC."""
    import numpy as np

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


def _heat_at(times: Any, curve: Any, t: float) -> float:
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
    import numpy as np
    from scipy.signal import find_peaks

    # 8 kHz mono is plenty for the 0.25 s / 1 s RMS energy envelope and decodes
    # a 2.5-hour video in ~1-2 s through the FFmpeg pipe.
    samples, sr = read_mono_audio(audio_path, target_sr=8000)
    if duration <= 0:
        duration = len(samples) / float(sr)
    if duration <= 0 or len(samples) == 0:
        raise ValueError("The audio track is empty or could not be decoded")

    times, activity, _db = audio_activity(samples, sr)
    sensitivity = float(params.sensitivity)
    z_threshold = 3.2 - 2.2 * (sensitivity / 100.0)  # 3.2 strict -> 1.0 loose
    section_start, section_end = section_bounds(duration, params)
    section_length = section_end - section_start
    if section_length <= 0:
        raise ValueError("The selected section is empty")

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
        return (
            max(section_start, center - params.pre_pad),
            min(section_end, center + params.post_pad),
        )

    candidates: list[dict[str, Any]] = []
    for idx, height in zip(peak_idx, heights):
        center = min(max(float(times[int(idx)]), 0.0), duration)
        if center < section_start - 0.05 or center > section_end + 0.05:
            continue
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
        heat_peaks = [
            (float(heat_times[int(i)]), float(heat_smooth[int(i)]))
            for i in h_idx
            if section_start - 0.05 <= float(heat_times[int(i)]) <= section_end + 0.05
        ]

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
    effective_min = min(params.min_duration, section_length, duration)
    for clip in merged:
        length = clip["end"] - clip["start"]
        if length < effective_min:
            deficit = effective_min - length
            clip["start"] -= deficit / 2.0
            clip["end"] += deficit / 2.0
    merged = _merge(merged, 0.0)

    # Clamp to the chosen section bounds after expansion.
    for clip in merged:
        clip["start"] = max(section_start, clip["start"])
        clip["end"] = min(section_end, clip["end"])
        if clip["end"] - clip["start"] < effective_min and section_length >= effective_min:
            # Push back inside the bounds while keeping the requested length.
            if clip["start"] <= section_start:
                clip["end"] = min(section_end, section_start + effective_min)
            elif clip["end"] >= section_end:
                clip["start"] = max(section_start, section_end - effective_min)

    merged = [c for c in merged if c["end"] - c["start"] > 0.5]
    # Pick clips by priority/section, then present chronologically.
    merged = _select_candidates(merged, params, section_start, section_end)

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
        "section_start": round(section_start, 3),
        "section_end": round(section_end, 3),
        "params": params.model_dump(),
    }


def detect_from_project(project: dict[str, Any], params: DetectionParams) -> dict[str, Any]:
    from services.projects import analysis_audio_path

    audio = analysis_audio_path(project)
    if audio is None:
        raise FileNotFoundError("Analysis audio is missing. Re-ingest the project first.")
    return detect_highlights(str(audio), float(project.get("duration") or 0), params, project.get("heatmap"))
