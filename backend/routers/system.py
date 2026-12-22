"""System, hardware and configuration endpoints."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from config import AppConfigUpdate, TranscriptionEngine, load_config, update_config
from services.hardware import clear_hardware_cache, detect_hardware, hardware_payload
from services.transcriber import test_engine_connection

router = APIRouter(prefix="/api/system", tags=["system"])


class TranscriptionTestRequest(BaseModel):
    engine: TranscriptionEngine
    api_key: str | None = Field(default=None, max_length=512)


@router.get("/hardware")
def get_hardware(force: bool = False) -> dict:
    """Detect FFmpeg, ffprobe, yt-dlp and CUDA/NVENC availability + effective settings."""
    if force:
        clear_hardware_cache()
        detect_hardware(force=True)
    return hardware_payload()


@router.get("/config")
def get_config() -> dict:
    return load_config().model_dump()


@router.put("/config")
def put_config(update: AppConfigUpdate) -> dict:
    patch = update.model_dump(exclude_none=True)
    if "whisper_model" in patch and patch["whisper_model"] is not None:
        patch["whisper_model"] = patch["whisper_model"].lower()
    for key in ("groq_api_key", "gemini_api_key", "openai_api_key", "fal_api_key"):
        if key in patch and isinstance(patch[key], str):
            patch[key] = patch[key].strip()
    if "transcription_engine" in patch and isinstance(patch["transcription_engine"], str):
        patch["transcription_engine"] = patch["transcription_engine"].strip().lower()
    try:
        update_config(patch)
    except Exception as exc:  # pydantic validation errors
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    clear_hardware_cache()
    return hardware_payload()


@router.post("/transcription/test")
def test_transcription(request: TranscriptionTestRequest) -> dict:
    """Test a transcription engine/API key without uploading audio.

    An unsaved ``api_key`` may be supplied; otherwise the key saved in
    ``backend/config.json`` is used. Always returns ``{"ok": bool, ...}`` so
    the UI can show a clear status message.
    """
    key = request.api_key.strip() if isinstance(request.api_key, str) else None
    if request.engine == "groq":
        return test_engine_connection("groq", groq_api_key=key)
    if request.engine == "gemini":
        return test_engine_connection("gemini", gemini_api_key=key)
    return test_engine_connection("local")
