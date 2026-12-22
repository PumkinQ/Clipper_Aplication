"""Word-level auto-captioning with faster-whisper or cloud engines (Groq / Gemini).

Transcription is only executed on the selected clips: each clip's speech audio is
extracted to a small temporary 16 kHz mono WAV (denoised, band-limited and
loudness-normalised), transcribed with word timestamps and the result is stored
with ABSOLUTE timestamps (matching the project timeline) so that later
trimming/extending of a clip keeps captions aligned.

All engines return the same ``segments`` + ``words`` structure so subtitles
(``.srt`` / ``.ass``) and the caption editor work identically for every engine.
"""
from __future__ import annotations

import base64
import json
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

WhisperModelSize = Literal[
    "auto", "tiny", "base", "small", "medium", "large-v3", "large-v3-turbo", "turbo"
]
TranscriptionEngine = Literal["local", "groq", "gemini"]

# Speech cleanup applied before transcription: FFT denoise, band-limit to the
# speech range and even out loudness so Indonesian speech (and quiet / noisy
# recordings) transcribe more reliably without changing timing.
SPEECH_AUDIO_FILTER = "afftdn=nf=-25,highpass=f=100,lowpass=f=7500,dynaudnorm=f=150:g=15"

# Silero VAD parameters tuned for short spoken clips: tighter threshold and
# generous speech padding so words are not clipped at segment edges.
VAD_PARAMETERS = {
    "threshold": 0.5,
    "min_speech_duration_ms": 250,
    "min_silence_duration_ms": 400,
    "speech_pad_ms": 200,
}

GROQ_MODEL = "whisper-large-v3-turbo"
GEMINI_MODEL = "gemini-2.5-flash"
GROQ_TRANSCRIPTIONS_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
GEMINI_ENDPOINT = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent"

_model_lock = threading.Lock()
_model_cache: dict[tuple[str, str, str], Any] = {}


class TranscribeRequest(BaseModel):
    clip_ids: list[str] | None = None
    engine: TranscriptionEngine | None = None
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


def normalize_engine(value: str | None) -> str:
    """Return a supported engine id, falling back to the local pipeline."""
    engine = (value or "local").strip().lower()
    if engine in {"local", "groq", "gemini"}:
        return engine
    if engine in {"faster-whisper", "faster_whisper", "whisper", "offline"}:
        return "local"
    return "local"


def resolve_local_model_size(
    requested: str | None,
    *,
    device: str,
    configured: str | None = None,
) -> str:
    """Pick the local Whisper model.

    Explicit request/config choices win; otherwise default to ``small`` on CPU
    and ``large-v3-turbo`` on GPU (best Indonesian accuracy per device class).
    """
    for candidate in (requested, configured):
        value = (candidate or "").strip().lower()
        if value and value != "auto":
            return value
    return "large-v3-turbo" if device == "cuda" else "small"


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
    """Clamp timings to ``[0, duration]`` and ensure every segment has words."""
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
        if not words:
            continue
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


# --------------------------------------------------------------------- hallucination filter
def _fold_token(token: str) -> str:
    """Lowercase a token and strip punctuation/diacritics-insensitive noise."""
    return re.sub(r"[^\w]+", "", str(token or "").lower(), flags=re.UNICODE).replace("_", "")


# Phrases Whisper commonly hallucinates on silence/music/noisy Indonesian audio.
HALLUCINATION_PHRASES = (
    "terima kasih telah menonton video ini",
    "terima kasih sudah menonton video ini",
    "terima kasih telah menonton video",
    "terima kasih sudah menonton video",
    "terima kasih telah menonton",
    "terima kasih sudah menonton",
    "terima kasih telah menonton jangan lupa subscribe",
    "jangan lupa untuk subscribe like dan comment",
    "jangan lupa subscribe like dan comment",
    "jangan lupa like comment dan subscribe",
    "jangan lupa like dan subscribe",
    "jangan lupa like subscribe",
    "jangan lupa subscribe dan like",
    "jangan lupa untuk subscribe",
    "jangan lupa subscribe",
    "like comment share dan subscribe",
    "like comment dan subscribe",
    "like and subscribe",
    "please subscribe",
    "subscribe to my channel",
    "subtitle oleh",
    "subtitles by",
    "subtitles created by",
    "transkripsi oleh",
    "transcript by",
    "thank you for watching",
    "thanks for watching",
    "www amara org",
    "amara org",
)

# Standalone tokens that are always network/site artifacts when they make up a
# whole caption segment.
HALLUCINATION_SINGLE_WORDS = {"mbc", "amara", "amaraorg"}

_PHRASE_TOKEN_SEQS = tuple(
    sorted(
        {tuple(filter(None, (_fold_token(part) for part in phrase.split()))) for phrase in HALLUCINATION_PHRASES},
        key=len,
        reverse=True,
    )
)


def filter_hallucinations(segments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Remove common Whisper hallucination artifacts from normalized segments.

    Handles:
    - known sign-off / subtitle-credit phrases (even when mixed with real speech),
    - standalone artifact words such as ``MBC``,
    - bracketed stage directions such as ``[Music]``,
    - single words repeated 4+ times in a row (``ya ya ya ya``),
    - punctuation/symbol-only segments.

    Word timings of the remaining words are preserved, and segment bounds are
    tightened to the surviving words.
    """
    cleaned: list[dict[str, Any]] = []
    for segment in segments:
        raw_text = str(segment.get("text") or "").strip()
        if raw_text and re.fullmatch(r"[\[\(\{].*[\]\)\}]", raw_text):
            continue
        words = [dict(word) for word in (segment.get("words") or []) if str(word.get("word") or "").strip()]
        if not words:
            continue
        folded = [_fold_token(str(word.get("word") or "")) for word in words]
        meaningful = [token for token in folded if token]
        if not meaningful:
            continue
        if all(token in HALLUCINATION_SINGLE_WORDS for token in meaningful):
            continue

        keep = [True] * len(words)
        index = 0
        total = len(words)
        while index < total:
            if not keep[index]:
                index += 1
                continue
            token = folded[index]
            # Drop hallucinated repetition loops: "kata kata kata kata".
            if token:
                run_end = index + 1
                while run_end < total and folded[run_end] == token:
                    run_end += 1
                if run_end - index >= 4:
                    for position in range(index, run_end):
                        keep[position] = False
                    index = run_end
                    continue
            matched_phrase = False
            for phrase in _PHRASE_TOKEN_SEQS:
                length = len(phrase)
                if index + length > total:
                    continue
                if tuple(folded[index : index + length]) == phrase:
                    for position in range(index, index + length):
                        keep[position] = False
                    index += length
                    matched_phrase = True
                    break
            if matched_phrase:
                continue
            index += 1

        remaining = [
            word
            for word, kept in zip(words, keep)
            if kept and _fold_token(str(word.get("word") or ""))
        ]
        if not remaining:
            continue
        remaining.sort(key=lambda word: float(word.get("start") or 0.0))
        text = re.sub(
            r"\s+",
            " ",
            " ".join(str(word.get("word") or "").strip() for word in remaining),
        ).strip()
        if not _fold_token(text):
            continue
        start = round(float(remaining[0].get("start") or segment.get("start") or 0.0), 3)
        end = round(max(float(word.get("end") or 0.0) for word in remaining), 3)
        if end <= start:
            end = round(start + 0.05, 3)
        cleaned.append({"start": start, "end": end, "text": text, "words": remaining})
    cleaned.sort(key=lambda segment: segment["start"])
    return cleaned


def _finalize_segments(raw_segments: list[dict[str, Any]], duration: float) -> list[dict[str, Any]]:
    return filter_hallucinations(_normalize_segments(raw_segments, duration))


# --------------------------------------------------------------------- cloud helpers
def _coerce_word(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    token = raw.get("word") if raw.get("word") is not None else raw.get("text")
    token = str(token or "").strip()
    if not token:
        return None
    try:
        start = float(raw.get("start", 0.0) or 0.0)
    except (TypeError, ValueError):
        start = 0.0
    try:
        end = float(raw.get("end", start))
        if end is None:
            end = start
    except (TypeError, ValueError):
        end = start
    if end < start:
        end = start
    probability = raw.get("probability")
    try:
        prob = float(probability) if probability is not None else 0.5
    except (TypeError, ValueError):
        prob = 0.5
    return {"word": token, "start": start, "end": end, "probability": prob}


def _error_detail(response: Any) -> str:
    try:
        payload = response.json()
    except Exception:  # noqa: BLE001
        return (getattr(response, "text", "") or "").strip()[:300] or "request failed"
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            message = error.get("message") or error.get("status")
            if message:
                return str(message)[:400]
        if isinstance(error, str) and error:
            return error[:400]
        detail = payload.get("detail") or payload.get("message")
        if detail:
            return str(detail)[:400]
    return str(payload)[:300]


def _cloud_http_error(provider: str, response: Any, *, key_hint: str) -> str:
    status = int(getattr(response, "status_code", 0) or 0)
    detail = _error_detail(response)
    if status in (401, 403):
        return f"{provider} rejected the API key (HTTP {status}). Check the key saved in {key_hint}."
    if status == 429:
        return f"{provider} rate limit or quota exceeded (HTTP 429). Try again later or switch engine. {detail}"
    if status == 413:
        return f"{provider} rejected the audio as too large (HTTP 413). Shorten the clip or use the local engine."
    return f"{provider} error (HTTP {status}): {detail}"


def _transcribe_groq(
    wav_path: Path,
    duration: float,
    *,
    language: str | None,
    initial_prompt: str | None,
    api_key: str | None,
    on_progress: Callable[[float], None] | None,
    on_status: Callable[[str], None] | None,
) -> dict[str, Any]:
    key = (api_key or "").strip()
    if not key:
        raise RuntimeError(
            "Groq API key is not configured. Open the Captions tab, select Groq Whisper and save your API key."
        )
    try:
        import requests
    except ImportError as exc:  # pragma: no cover - depends on environment
        raise RuntimeError("The 'requests' package is required for Groq transcription.") from exc

    lang = None if (not language or language == "auto") else language.strip()
    if on_status:
        on_status(f"Uploading clip to Groq Whisper ({GROQ_MODEL})…")
    if on_progress:
        on_progress(0.15)

    form: dict[str, Any] = {
        "model": GROQ_MODEL,
        "response_format": "verbose_json",
        "timestamp_granularities[]": ["word", "segment"],
    }
    if lang:
        form["language"] = lang
    prompt = (initial_prompt or "").strip()
    if prompt:
        form["prompt"] = prompt

    try:
        with wav_path.open("rb") as audio_file:
            response = requests.post(
                GROQ_TRANSCRIPTIONS_URL,
                headers={"Authorization": f"Bearer {key}"},
                files={"file": ("clip.wav", audio_file, "audio/wav")},
                data=form,
                timeout=180,
            )
    except Exception as exc:  # requests.RequestException or OSError
        raise RuntimeError(f"Groq Whisper request failed: {exc}") from exc

    if response.status_code >= 400:
        raise RuntimeError(_cloud_http_error("Groq Whisper", response, key_hint="backend/config.json"))

    try:
        payload = response.json()
    except ValueError as exc:
        raise RuntimeError("Groq Whisper returned an invalid JSON response.") from exc
    if not isinstance(payload, dict):
        raise RuntimeError("Groq Whisper returned an unexpected response shape.")

    raw_segments: list[dict[str, Any]] = []
    top_words = [word for word in (_coerce_word(item) for item in (payload.get("words") or [])) if word]
    for raw_segment in payload.get("segments") or []:
        if not isinstance(raw_segment, dict):
            continue
        seg_words = [
            word for word in (_coerce_word(item) for item in (raw_segment.get("words") or [])) if word
        ]
        raw_segments.append(
            {
                "start": raw_segment.get("start", 0.0),
                "end": raw_segment.get("end", 0.0),
                "text": raw_segment.get("text", ""),
                "words": seg_words,
            }
        )

    # Groq returns word timestamps at the top level; distribute them back to segments.
    if top_words:
        if not raw_segments:
            text = str(payload.get("text") or "").strip() or " ".join(w["word"] for w in top_words)
            raw_segments = [
                {
                    "start": min(w["start"] for w in top_words),
                    "end": max(w["end"] for w in top_words),
                    "text": text,
                    "words": top_words,
                }
            ]
        else:
            used = [False] * len(top_words)
            for segment in raw_segments:
                if segment["words"]:
                    continue
                seg_start = float(segment.get("start") or 0.0)
                seg_end = float(segment.get("end") or (seg_start + 0.5))
                for index, word in enumerate(top_words):
                    if used[index]:
                        continue
                    if seg_start - 0.02 <= word["start"] <= seg_end + 0.02:
                        used[index] = True
                        segment["words"].append(word)
            # Segments that still have no words: let normalize distribute timings.

    if not raw_segments and payload.get("text"):
        raw_segments = [{"start": 0.0, "end": duration, "text": payload["text"]}]

    if on_progress:
        on_progress(0.95)
    segments = _finalize_segments(raw_segments, duration)
    return {
        "language": payload.get("language") or lang or "unknown",
        "language_probability": 0.0,
        "duration": round(duration, 3),
        "segments": segments,
        "model": GROQ_MODEL,
        "device": "groq",
        "compute_type": "groq-api",
        "engine": "groq",
    }


def _gemini_prompt(language: str | None, initial_prompt: str | None, duration: float) -> str:
    lang = (language or "").strip()
    if not lang or lang == "auto":
        language_label = "the spoken language (auto-detect it)"
    elif lang.lower() == "id":
        language_label = "Indonesian (Bahasa Indonesia)"
    else:
        language_label = lang
    prompt = (
        "You are an expert speech-to-text transcriber for short social-media video clips.\n"
        f"Transcribe the speech in the attached audio into {language_label}.\n"
        "Rules:\n"
        "- Return ONLY the JSON object matching the requested schema.\n"
        "- Transcribe verbatim, including casual Indonesian slang, filler words and code-switching; "
        "do NOT translate, summarize, censor or paraphrase.\n"
        f"- Timestamps are in seconds relative to the very beginning of the audio (first sample = 0.0), "
        f"never absolute source time. The audio is {duration:.2f} seconds long.\n"
        "- Keep each segment short (at most 6-8 words) and natural, with accurate start/end times.\n"
        "- Provide word-level timestamps for every word in each segment (word, start, end).\n"
        "- Only transcribe speech you can actually hear. Never invent speech, never add sign-offs "
        "such as 'Terima kasih telah menonton' or 'Jangan lupa subscribe'; return an empty segments "
        "array when there is no speech.\n"
        "- Use the original spoken spelling; punctuation is optional.\n"
    )
    hint = (initial_prompt or "").strip()
    if hint:
        prompt += f"\nVocabulary/context hint (names, jargon, regional terms): {hint}\n"
    return prompt


GEMINI_RESPONSE_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "language": {"type": "STRING"},
        "segments": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "start": {"type": "NUMBER"},
                    "end": {"type": "NUMBER"},
                    "text": {"type": "STRING"},
                    "words": {
                        "type": "ARRAY",
                        "items": {
                            "type": "OBJECT",
                            "properties": {
                                "word": {"type": "STRING"},
                                "start": {"type": "NUMBER"},
                                "end": {"type": "NUMBER"},
                            },
                            "required": ["word", "start", "end"],
                        },
                    },
                },
                "required": ["start", "end", "text", "words"],
            },
        },
    },
    "required": ["language", "segments"],
}


def _parse_gemini_json(text: str) -> Any:
    cleaned = (text or "").strip()
    if not cleaned:
        raise ValueError("empty response")
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end > start:
            return json.loads(cleaned[start : end + 1])
        raise


def _transcribe_gemini(
    wav_path: Path,
    duration: float,
    *,
    language: str | None,
    initial_prompt: str | None,
    api_key: str | None,
    on_progress: Callable[[float], None] | None,
    on_status: Callable[[str], None] | None,
) -> dict[str, Any]:
    key = (api_key or "").strip()
    if not key:
        raise RuntimeError(
            "Gemini API key is not configured. Open the Captions tab, select Gemini API and save your API key."
        )
    try:
        import requests
    except ImportError as exc:  # pragma: no cover - depends on environment
        raise RuntimeError("The 'requests' package is required for Gemini transcription.") from exc

    if on_status:
        on_status(f"Sending clip to Gemini ({GEMINI_MODEL})…")
    if on_progress:
        on_progress(0.15)
    encoded_audio = base64.b64encode(wav_path.read_bytes()).decode("ascii")
    body = {
        "contents": [
            {
                "parts": [
                    {"text": _gemini_prompt(language, initial_prompt, duration)},
                    {"inline_data": {"mime_type": "audio/wav", "data": encoded_audio}},
                ]
            }
        ],
        "generationConfig": {
            "temperature": 0.0,
            "responseMimeType": "application/json",
            "responseSchema": GEMINI_RESPONSE_SCHEMA,
        },
    }
    try:
        response = requests.post(
            GEMINI_ENDPOINT,
            headers={"x-goog-api-key": key, "Content-Type": "application/json"},
            json=body,
            timeout=180,
        )
    except Exception as exc:  # requests.RequestException
        raise RuntimeError(f"Gemini request failed: {exc}") from exc

    if response.status_code >= 400:
        raise RuntimeError(_cloud_http_error("Gemini API", response, key_hint="backend/config.json"))

    try:
        payload = response.json()
    except ValueError as exc:
        raise RuntimeError("Gemini API returned an invalid JSON response.") from exc
    if not isinstance(payload, dict):
        raise RuntimeError("Gemini API returned an unexpected response shape.")

    candidates = payload.get("candidates") or []
    if not candidates:
        block_reason = (payload.get("promptFeedback") or {}).get("blockReason")
        if block_reason:
            raise RuntimeError(f"Gemini blocked the request ({block_reason}).")
        raise RuntimeError("Gemini API returned no transcription candidates.")
    candidate = candidates[0] if isinstance(candidates[0], dict) else {}
    parts = (candidate.get("content") or {}).get("parts") or []
    text = "".join(
        str(part.get("text") or "") for part in parts if isinstance(part, dict)
    ).strip()
    if not text:
        finish = candidate.get("finishReason") or (payload.get("promptFeedback") or {}).get("blockReason")
        raise RuntimeError(
            f"Gemini API returned no transcription text{f' ({finish})' if finish else ''}."
        )
    try:
        parsed = _parse_gemini_json(text)
    except (ValueError, json.JSONDecodeError) as exc:
        raise RuntimeError("Gemini API returned transcription that was not valid JSON.") from exc
    if not isinstance(parsed, dict):
        raise RuntimeError("Gemini API returned an unexpected transcription shape.")

    raw_segments: list[dict[str, Any]] = []
    for raw_segment in parsed.get("segments") or []:
        if not isinstance(raw_segment, dict):
            continue
        words = [
            word for word in (_coerce_word(item) for item in (raw_segment.get("words") or [])) if word
        ]
        seg_text = str(raw_segment.get("text") or "").strip() or " ".join(w["word"] for w in words)
        try:
            seg_start = float(raw_segment.get("start")) if raw_segment.get("start") is not None else None
        except (TypeError, ValueError):
            seg_start = None
        try:
            seg_end = float(raw_segment.get("end")) if raw_segment.get("end") is not None else None
        except (TypeError, ValueError):
            seg_end = None
        if seg_start is None:
            seg_start = words[0]["start"] if words else 0.0
        if seg_end is None:
            seg_end = words[-1]["end"] if words else seg_start + 0.5
        raw_segments.append(
            {
                "start": seg_start,
                "end": seg_end,
                "text": seg_text,
                "words": words,
            }
        )

    lang = (language or "").strip()
    detected = str(parsed.get("language") or "").strip()
    if not detected:
        detected = lang if lang and lang != "auto" else "unknown"

    if on_progress:
        on_progress(0.95)
    segments = _finalize_segments(raw_segments, duration)
    return {
        "language": detected,
        "language_probability": 0.0,
        "duration": round(duration, 3),
        "segments": segments,
        "model": GEMINI_MODEL,
        "device": "gemini",
        "compute_type": "gemini-api",
        "engine": "gemini",
    }


def test_engine_connection(
    engine: str,
    *,
    groq_api_key: str | None = None,
    gemini_api_key: str | None = None,
) -> dict[str, Any]:
    """Verify an engine is usable before running a full transcription.

    For cloud engines this performs a lightweight authenticated request that
    checks the API key (and model availability) without uploading audio.
    Returns ``{"ok": bool, "engine": str, "model": str | None, "message": str}``.
    """
    normalized = normalize_engine(engine)
    if normalized == "local":
        runtime = resolve_whisper_runtime()
        try:
            import faster_whisper  # noqa: F401
        except Exception as exc:  # noqa: BLE001
            return {
                "ok": False,
                "engine": "local",
                "model": None,
                "message": f"Local faster-whisper is unavailable: {exc}",
            }
        model = resolve_local_model_size(None, device=runtime["device"])
        return {
            "ok": True,
            "engine": "local",
            "model": model,
            "message": f"Local faster-whisper ready ({model} on {runtime['device'].upper()})",
        }

    config = load_config()
    try:
        import requests
    except ImportError:
        return {
            "ok": False,
            "engine": normalized,
            "model": GROQ_MODEL if normalized == "groq" else GEMINI_MODEL,
            "message": "The 'requests' package is not installed in the backend environment.",
        }

    if normalized == "groq":
        key = (groq_api_key if groq_api_key is not None else config.groq_api_key or "").strip()
        model = GROQ_MODEL
        provider = "Groq Whisper"
        if not key:
            return {"ok": False, "engine": "groq", "model": model, "message": "Groq API key is not configured. Paste a key and save it first."}
        url = "https://api.groq.com/openai/v1/models"
        headers = {"Authorization": f"Bearer {key}"}
    else:
        key = (gemini_api_key if gemini_api_key is not None else config.gemini_api_key or "").strip()
        model = GEMINI_MODEL
        provider = "Gemini API"
        if not key:
            return {"ok": False, "engine": "gemini", "model": model, "message": "Gemini API key is not configured. Paste a key and save it first."}
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}"
        headers = {"x-goog-api-key": key}

    try:
        response = requests.get(url, headers=headers, timeout=25)
    except Exception as exc:  # noqa: BLE001 - network/DNS/timeout errors
        return {
            "ok": False,
            "engine": normalized,
            "model": model,
            "message": f"Could not reach {provider}: {exc}",
        }

    if response.status_code >= 400:
        detail = _cloud_http_error(provider, response, key_hint="backend/config.json")
        return {"ok": False, "engine": normalized, "model": model, "message": detail}

    if normalized == "groq":
        try:
            payload = response.json()
            ids = {
                str(item.get("id"))
                for item in (payload.get("data") or [])
                if isinstance(item, dict) and item.get("id")
            }
            if ids and model not in ids:
                return {
                    "ok": False,
                    "engine": "groq",
                    "model": model,
                    "message": f"Groq API key is valid but model '{model}' is not available for this account.",
                }
        except Exception:  # noqa: BLE001 - key check succeeded already
            pass

    return {
        "ok": True,
        "engine": normalized,
        "model": model,
        "message": f"{provider} connected · {model}",
    }


# --------------------------------------------------------------------- local engine
def _transcribe_local_wav(
    wav_path: Path,
    duration: float,
    *,
    model_size: str,
    language: str | None,
    use_vad: bool,
    initial_prompt: str | None,
    device: str,
    compute_type: str,
    on_progress: Callable[[float], None] | None,
    on_status: Callable[[str], None] | None,
) -> dict[str, Any]:
    if on_status:
        on_status(f"Loading Whisper model '{model_size}'…")
    model, used_device, used_compute = _load_model(model_size, device, compute_type)
    prompt = (initial_prompt or "").strip() or None
    lang = None if (not language or language == "auto") else language

    def _run(vad: bool):
        segments_iter, info = model.transcribe(
            str(wav_path),
            language=lang,
            task="transcribe",
            word_timestamps=True,
            vad_filter=vad,
            vad_parameters=VAD_PARAMETERS if vad else None,
            condition_on_previous_text=False,
            no_speech_threshold=0.6,
            log_prob_threshold=-0.8,
            compression_ratio_threshold=2.2,
            repetition_penalty=1.1,
            temperature=0.0,
            beam_size=5,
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

    segments = _finalize_segments(raw_segments, duration)
    return {
        "language": getattr(info, "language", None) or language or "unknown",
        "language_probability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 3),
        "duration": round(duration, 3),
        "segments": segments,
        "model": model_size,
        "device": used_device,
        "compute_type": used_compute,
        "engine": "local",
    }


# --------------------------------------------------------------------- transcription
def transcribe_media(
    media_path: str | Path,
    start: float,
    end: float,
    *,
    engine: str = "local",
    model_size: str = "auto",
    language: str | None = "id",
    use_vad: bool = True,
    initial_prompt: str | None = None,
    device: str | None = None,
    compute_type: str | None = None,
    groq_api_key: str | None = None,
    gemini_api_key: str | None = None,
    on_progress: Callable[[float], None] | None = None,
    on_status: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Transcribe a ``[start, end]`` segment with word-level timestamps.

    Returned segment/word timestamps are relative to 0 (the exact clip start).
    ``engine`` selects the local faster-whisper pipeline or a cloud provider.
    """
    engine = normalize_engine(engine)
    duration = max(0.1, float(end) - float(start))

    if engine == "local":
        runtime = resolve_whisper_runtime()
        device = device or runtime["device"]
        compute_type = compute_type or runtime["compute_type"]
        model_size = resolve_local_model_size(model_size, device=device)
    else:
        device = "cloud"
        compute_type = f"{engine}-api"
        model_size = GROQ_MODEL if engine == "groq" else GEMINI_MODEL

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
        if engine == "groq":
            key = groq_api_key if groq_api_key is not None else load_config().groq_api_key
            return _transcribe_groq(
                wav_path,
                duration,
                language=language,
                initial_prompt=initial_prompt,
                api_key=key,
                on_progress=on_progress,
                on_status=on_status,
            )
        if engine == "gemini":
            key = gemini_api_key if gemini_api_key is not None else load_config().gemini_api_key
            return _transcribe_gemini(
                wav_path,
                duration,
                language=language,
                initial_prompt=initial_prompt,
                api_key=key,
                on_progress=on_progress,
                on_status=on_status,
            )
        return _transcribe_local_wav(
            wav_path,
            duration,
            model_size=model_size,
            language=language,
            use_vad=use_vad,
            initial_prompt=initial_prompt,
            device=device,
            compute_type=compute_type,
            on_progress=on_progress,
            on_status=on_status,
        )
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
    engine = normalize_engine(request.engine or config.transcription_engine)
    runtime = resolve_whisper_runtime()
    language = (request.language or "id").strip() or "id"
    initial_prompt = (request.initial_prompt or "").strip() or None

    if engine == "local":
        model_size = resolve_local_model_size(
            request.model_size,
            device=runtime["device"],
            configured=config.whisper_model,
        )
        job.update(
            progress=1,
            message=f"Preparing Whisper '{model_size}' on {runtime['device'].upper()}…",
        )
        engine_label = f"Whisper {model_size}"
    elif engine == "groq":
        if not (config.groq_api_key or "").strip():
            raise RuntimeError(
                "Groq API key is not configured. Open the Captions tab, select Groq Whisper and save your API key first."
            )
        model_size = GROQ_MODEL
        job.update(progress=1, message=f"Preparing Groq Whisper ({model_size})…")
        engine_label = f"Groq {model_size}"
    else:
        if not (config.gemini_api_key or "").strip():
            raise RuntimeError(
                "Gemini API key is not configured. Open the Captions tab, select Gemini API and save your API key first."
            )
        model_size = GEMINI_MODEL
        job.update(progress=1, message=f"Preparing Gemini ({model_size})…")
        engine_label = f"Gemini {model_size}"

    total = len(selected)
    results: dict[str, Any] = {}
    used_device = runtime["device"] if engine == "local" else engine
    used_compute = runtime["compute_type"] if engine == "local" else f"{engine}-api"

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
            engine=engine,
            model_size=model_size,
            language=language,
            use_vad=request.use_vad,
            initial_prompt=initial_prompt,
            device=runtime["device"],
            compute_type=runtime["compute_type"],
            groq_api_key=config.groq_api_key,
            gemini_api_key=config.gemini_api_key,
            on_progress=_progress,
            on_status=_status,
        )
        used_device = result["device"]
        used_compute = result["compute_type"]
        used_model = result.get("model") or model_size

        caption_doc = {
            "clip_id": clip_id,
            "language": result["language"],
            "language_probability": result["language_probability"],
            # Stored with ABSOLUTE timeline timestamps so trimming keeps alignment.
            "segments": _shift_segments(result["segments"], start),
            "engine": engine,
            "model": used_model,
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
            "engine": engine,
            "model": used_model,
            "device": used_device,
        }
        job.update(progress=min(99.0, base_pct + part), message=f"[{index + 1}/{total}] Finished '{clip.get('label', 'Clip')}'")

    job.update(progress=100, message=f"Captioned {len(selected)} clip(s) with {engine_label}")
    return {
        "project_id": project_id,
        "clip_ids": [c["id"] for c in selected],
        "clips": results,
        "engine": engine,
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
    "GEMINI_MODEL",
    "GROQ_MODEL",
    "HALLUCINATION_PHRASES",
    "SPEECH_AUDIO_FILTER",
    "VAD_PARAMETERS",
    "TranscribeRequest",
    "filter_hallucinations",
    "normalize_edited_segments",
    "normalize_engine",
    "rebuild_words",
    "resolve_local_model_size",
    "resolve_whisper_runtime",
    "test_engine_connection",
    "transcribe_media",
    "transcribe_project_clips",
]
