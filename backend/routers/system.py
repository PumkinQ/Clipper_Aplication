"""System, hardware and configuration endpoints."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

from config import AppConfigUpdate, load_config, update_config
from services.hardware import clear_hardware_cache, detect_hardware, hardware_payload

router = APIRouter(prefix="/api/system", tags=["system"])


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
    try:
        update_config(patch)
    except Exception as exc:  # pydantic validation errors
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    clear_hardware_cache()
    return hardware_payload()
