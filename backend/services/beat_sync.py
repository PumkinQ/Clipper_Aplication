"""Music beat detection and beat-synced cut planning.

Uses ``librosa.beat.beat_track`` when available and falls back to onset-energy
peak picking.  The planner snaps each clip boundary (including xfade transition
offsets) to the nearest beat while trimming/extending clips within a small
tolerance and respecting available media bounds.
"""
from __future__ import annotations

import bisect
import math
from pathlib import Path
from typing import Any

DEFAULT_TOLERANCE = 2.0
MIN_CLIP_DURATION = 0.5


def _clamp(value: float, low: float, high: float) -> float:
    if high < low:
        return low
    return max(low, min(high, value))


def analyze_music(path: str | Path) -> dict[str, Any]:
    """Detect BPM and beat timestamps in an audio file.

    Returns ``{"bpm", "beat_times", "duration", "method"}``.
    """
    source = Path(path)
    if not source.is_file():
        raise FileNotFoundError(f"Music file not found: {source}")

    try:
        import numpy as np  # type: ignore
        import librosa  # type: ignore
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(
            "Beat detection requires librosa and numpy. Install the backend requirements first."
        ) from exc

    try:
        y, sr = librosa.load(str(source), sr=22050, mono=True)
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"Could not decode music file: {exc}") from exc

    if y is None or len(y) == 0:
        raise ValueError("The music file contains no decodable audio.")
    duration = float(len(y)) / float(sr)
    if duration < 0.25:
        raise ValueError("The music file is too short to detect beats.")

    def _as_float(value: Any, fallback: float = 0.0) -> float:
        try:
            arr = np.asarray(value, dtype=float).reshape(-1)
            if arr.size == 0:
                return fallback
            return float(arr[0])
        except Exception:  # noqa: BLE001
            return fallback

    method = "librosa.beat_track"
    bpm = 0.0
    beat_times: list[float] = []
    try:
        tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr, units="frames", trim=False)
        bpm = _as_float(tempo)
        frames = np.asarray(beat_frames, dtype=float).reshape(-1)
        if frames.size >= 2:
            beat_times = [float(t) for t in librosa.frames_to_time(frames, sr=sr)]
        if len(beat_times) < 2:
            raise ValueError("Not enough beats detected")
    except Exception:  # noqa: BLE001
        method = "onset_peaks"
        onset_env = librosa.onset.onset_strength(y=y, sr=sr)
        try:
            tempo_est = librosa.feature.tempo(onset_envelope=onset_env, sr=sr)
            bpm = _as_float(tempo_est)
        except Exception:  # noqa: BLE001
            bpm = 0.0
        try:
            frames = librosa.util.peak_pick(
                onset_env,
                pre_max=3,
                post_max=3,
                pre_avg=3,
                post_avg=5,
                delta=0.2,
                wait=10,
            )
            beat_times = [float(t) for t in librosa.frames_to_time(frames, sr=sr)]
        except Exception:  # noqa: BLE001
            beat_times = []
        if len(beat_times) < 2:
            # Deterministic fallback: periodic grid from estimated BPM.
            period = 60.0 / bpm if 30.0 <= bpm <= 240.0 else 0.5
            beat_times = [i * period for i in range(int(duration / period) + 1)]
            method = "periodic_grid"

    beat_times = sorted(
        {
            round(float(t), 4)
            for t in beat_times
            if math.isfinite(float(t)) and -0.01 <= float(t) <= duration + 0.05
        }
    )
    if bpm <= 0.0 and len(beat_times) >= 2:
        diffs = [b - a for a, b in zip(beat_times, beat_times[1:]) if b - a > 0.05]
        if diffs:
            diffs_sorted = sorted(diffs)
            median = diffs_sorted[len(diffs_sorted) // 2]
            if median > 0:
                bpm = 60.0 / median

    return {
        "bpm": round(float(bpm), 2),
        "beat_times": beat_times,
        "duration": round(duration, 3),
        "method": method,
    }


def _beat_grid(beat_times: list[float], bpm: float, duration: float) -> list[float]:
    """Return a sorted beat grid extended forward/backward to cover ``duration``."""
    beats = sorted(float(b) for b in beat_times if math.isfinite(float(b)))
    period = 60.0 / bpm if 30.0 <= bpm <= 300.0 else 0.5
    if len(beats) >= 2:
        diffs = sorted(b - a for a, b in zip(beats, beats[1:]) if b - a > 0.05)
        if diffs:
            median = diffs[len(diffs) // 2]
            if 0.05 < median < 5.0:
                period = median
    if not beats:
        beats = [0.0]
    # Extend forward.
    last = beats[-1]
    guard = 0
    while last < duration + period and guard < 20000:
        last += period
        beats.append(round(last, 4))
        guard += 1
    # Extend backward slightly when beats start late.
    first = beats[0]
    while first - period >= 0.0 and guard < 40000:
        first -= period
        beats.insert(0, round(first, 4))
        guard += 1
    return sorted(set(beats))


def _nearest_beat(beats: list[float], target: float) -> tuple[float, float]:
    """Return ``(beat_time, signed_distance)`` closest to ``target``."""
    if not beats:
        return target, 0.0
    idx = bisect.bisect_left(beats, target)
    candidates: list[float] = []
    if idx < len(beats):
        candidates.append(beats[idx])
    if idx > 0:
        candidates.append(beats[idx - 1])
    best = min(candidates, key=lambda b: abs(b - target))
    return best, target - best


def _fit_clip_window(
    clip: dict[str, Any],
    desired_duration: float,
    *,
    tolerance: float,
) -> tuple[float, float, float]:
    """Trim/extend a clip window to ``desired_duration`` within media bounds.

    Returns ``(start, end, actual_duration)``. Extension prefers moving the end
    later and spills into moving the start earlier when the clip is near the end
    of its available media; trimming removes from the end first.
    """
    orig_start = float(clip["start"])
    orig_end = float(clip["end"])
    min_start = float(clip.get("min_start", 0.0))
    max_end = float(clip.get("max_end", orig_end))
    if max_end < orig_end:
        max_end = orig_end

    nominal = max(MIN_CLIP_DURATION, orig_end - orig_start)
    low = max(MIN_CLIP_DURATION, nominal - tolerance)
    high = nominal + tolerance
    max_possible = max(low, max_end - min_start)
    target = _clamp(desired_duration, low, min(high, max_possible))
    delta = target - nominal

    if delta >= 0.0:
        room_end = max(0.0, max_end - orig_end)
        add_end = min(delta, room_end)
        remaining = delta - add_end
        new_end = orig_end + add_end
        new_start = orig_start
        if remaining > 0.0:
            room_start = max(0.0, orig_start - min_start)
            add_start = min(remaining, room_start)
            new_start = orig_start - add_start
            remaining -= add_start
        if remaining > 0.0:
            # Still short: extend end beyond original bounds only as far as allowed.
            room_more = max(0.0, max_end - new_end)
            new_end += min(remaining, room_more)
    else:
        # Trim from the end first; if that would drop below the minimum, also
        # advance the start.
        cut = -delta
        room = max(0.0, (orig_end - orig_start) - MIN_CLIP_DURATION)
        cut_end = min(cut, room)
        new_end = orig_end - cut_end
        cut -= cut_end
        new_start = orig_start + cut
        if new_start > new_end - MIN_CLIP_DURATION:
            new_start = max(min_start, new_end - MIN_CLIP_DURATION)

    # Keep 3 decimal precision matching stored clip timestamps.
    new_start = round(_clamp(new_start, min_start, max_end - MIN_CLIP_DURATION), 3)
    new_end = round(_clamp(new_end, new_start + MIN_CLIP_DURATION, max_end), 3)
    return new_start, new_end, round(new_end - new_start, 3)


def plan_beat_sync(
    clips: list[dict[str, Any]],
    analysis: dict[str, Any],
    *,
    transition: str = "fade",
    transition_duration: float = 0.8,
    tolerance: float = DEFAULT_TOLERANCE,
    music_start: float = 0.0,
) -> dict[str, Any]:
    """Plan beat-snapped clip windows for a merged compilation.

    Each element of ``clips`` must provide ``id``, ``start``, ``end`` and may
    provide ``label``, ``min_start`` and ``max_end`` (source timeline bounds).
    The transition offset where each following clip starts (and the final
    timeline end) is snapped to the nearest beat within ``tolerance`` seconds.
    ``music_start`` is the offset into the music file played at timeline 0, so
    beat times are shifted into compilation-timeline coordinates.
    """
    if not clips:
        raise ValueError("No clips to beat-sync.")
    bpm = float(analysis.get("bpm") or 0.0)
    music_offset = max(0.0, float(music_start or 0.0))
    raw_beats = [float(b) for b in (analysis.get("beat_times") or [])]
    beat_times = [b - music_offset for b in raw_beats]
    if not raw_beats and bpm <= 0.0:
        raise ValueError("No beats were detected in the selected music.")

    nominal_durations = [max(MIN_CLIP_DURATION, float(c["end"]) - float(c["start"])) for c in clips]
    max_end_time = sum(nominal_durations) + tolerance
    grid = _beat_grid(beat_times, bpm, max_end_time)

    use_transition = str(transition or "none").lower() != "none"
    if use_transition and len(clips) > 1:
        trans_durs = [
            max(
                0.05,
                min(
                    float(transition_duration),
                    0.45 * nominal_durations[i],
                    0.45 * nominal_durations[i + 1],
                ),
            )
            for i in range(len(clips) - 1)
        ]
    else:
        trans_durs = [0.0] * max(0, len(clips) - 1)

    planned_clips: list[dict[str, Any]] = []
    cut_times: list[float] = []
    prev_chain = 0.0
    prev_transition = 0.0
    total_shift = 0.0

    for index, clip in enumerate(clips):
        nominal = nominal_durations[index]
        is_last = index == len(clips) - 1
        next_transition = trans_durs[index] if not is_last else 0.0

        if is_last:
            nominal_end = prev_chain + nominal - prev_transition
            beat_time, error = _nearest_beat(grid, nominal_end)
            shift = _clamp(beat_time - nominal_end, -tolerance, tolerance)
            desired = nominal + shift
        else:
            # Offset at which the next clip begins after the upcoming xfade.
            nominal_cut = prev_chain + nominal - prev_transition - next_transition
            beat_time, error = _nearest_beat(grid, nominal_cut)
            shift = _clamp(beat_time - nominal_cut, -tolerance, tolerance)
            desired = nominal + shift

        new_start, new_end, actual = _fit_clip_window(clip, desired, tolerance=tolerance)
        chain = prev_chain + actual - prev_transition
        cut_candidate = chain if is_last else chain - next_transition
        # Re-evaluate the landed beat after media-bound clamping.
        landed_beat, landed_error = _nearest_beat(grid, cut_candidate)
        actual_shift = actual - nominal
        total_shift += actual_shift
        entry: dict[str, Any] = {
            "clip_id": str(clip.get("id") or f"clip_{index}"),
            "label": str(clip.get("label") or f"Clip {index + 1}"),
            "index": index,
            "original_start": round(float(clip["start"]), 3),
            "original_end": round(float(clip["end"]), 3),
            "start": new_start,
            "end": new_end,
            "original_duration": round(nominal, 3),
            "duration": actual,
            "shift": round(actual_shift, 3),
            "cut_time": round(cut_candidate, 3),
            "beat_time": round(landed_beat, 3),
            "snap_error": round(abs(landed_error), 3),
            "is_last": is_last,
        }
        planned_clips.append(entry)
        if not is_last:
            cut_times.append(round(cut_candidate, 3))
        prev_chain = chain
        prev_transition = next_transition

    timeline_duration = round(prev_chain, 3)
    return {
        "bpm": round(bpm, 2),
        "beat_times": [round(float(b), 4) for b in beat_times],
        "music_duration": round(float(analysis.get("duration") or 0.0), 3),
        "method": analysis.get("method") or "unknown",
        "tolerance": float(tolerance),
        "music_start": round(music_offset, 3),
        "transition": transition,
        "transition_duration": float(transition_duration),
        "clips": planned_clips,
        "cut_times": cut_times,
        "timeline_duration": timeline_duration,
        "total_shift": round(total_shift, 3),
    }


__all__ = [
    "DEFAULT_TOLERANCE",
    "analyze_music",
    "plan_beat_sync",
]
