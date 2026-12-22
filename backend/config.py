"""Application configuration and well-known paths.

The user-facing configuration lives in ``backend/config.json`` (ignored by git) and
is created on first write.  Hardware selection is persisted there so the same
checkout can be moved between a CPU-only laptop and a CUDA desktop.
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, field_validator

BACKEND_DIR = Path(__file__).resolve().parent


def _resolve_paths() -> tuple[Path, Path, Path, Path, Path, Path, Path, Path]:
    """Resolve writable data locations.

    By default everything lives next to the backend (``backend/``) exactly as
    before.  The Electron desktop wrapper sets ``CLIPPER_DATA_DIR`` in packaged
    builds so user data (config, workspace, exports, models) is stored in the
    OS user-data folder instead of the read-only resources directory.
    """
    data_override = os.environ.get("CLIPPER_DATA_DIR", "").strip()
    if data_override:
        data_dir = Path(data_override).expanduser().resolve()
        fonts_default = data_dir / "fonts"
    else:
        data_dir = BACKEND_DIR
        fonts_default = BACKEND_DIR / "fonts"
    fonts_override = os.environ.get("CLIPPER_FONTS_DIR", "").strip()
    fonts_dir = Path(fonts_override).expanduser().resolve() if fonts_override else fonts_default
    config_path = data_dir / "config.json"
    workspace_dir = data_dir / "workspace"
    exports_dir = data_dir / "exports"
    models_dir = data_dir / "models"
    logs_dir = Path(os.environ.get("CLIPPER_LOGS_DIR", "").strip() or str(data_dir / "logs")).expanduser()
    thumbnail_styles_dir = data_dir / "thumbnail_styles"
    thumbnail_presets_path = data_dir / "thumbnail_presets.json"
    return (
        config_path,
        fonts_dir,
        workspace_dir,
        exports_dir,
        models_dir,
        logs_dir,
        thumbnail_styles_dir,
        thumbnail_presets_path,
    )


(
    CONFIG_PATH,
    FONTS_DIR,
    WORKSPACE_DIR,
    EXPORTS_DIR,
    MODELS_DIR,
    LOGS_DIR,
    THUMBNAIL_STYLES_DIR,
    THUMBNAIL_PRESETS_PATH,
) = _resolve_paths()

HardwareMode = Literal["auto", "cpu", "cuda"]
TranscriptionEngine = Literal["local", "groq", "gemini"]

_CONFIG_LOCK = threading.RLock()


class AppConfig(BaseModel):
    """Persistent application settings."""

    hardware_mode: HardwareMode = "auto"

    # Encoding settings shared by CPU (libx264) and GPU (h264_nvenc) renders.
    encoder_preset: str = "medium"
    encoder_quality: int = Field(default=20, ge=0, le=51)

    # Caption defaults (the UI can override these per request).
    # ``whisper_model`` empty or "auto" => Small on CPU / Large v3 Turbo on GPU.
    whisper_model: str = ""
    whisper_language: str = "id"

    # Transcription engine: local faster-whisper or a cloud provider.
    # API keys are stored locally in config.json (git-ignored, never committed).
    transcription_engine: TranscriptionEngine = "local"
    groq_api_key: str = ""
    gemini_api_key: str = ""

    # Hybrid Thumbnail Generator: optional cloud image APIs for AI Style Clone.
    gemini_image_model: str = "gemini-2.5-flash-image"
    openai_api_key: str = ""
    fal_api_key: str = ""

    # Optional explicit binary locations. Empty string => auto-detect.
    ffmpeg_path: str = ""
    ffprobe_path: str = ""
    ytdlp_path: str = ""

    @field_validator("encoder_preset")
    @classmethod
    def _validate_preset(cls, value: str) -> str:
        allowed = {"ultrafast", "veryfast", "fast", "medium", "slow", "slower"}
        value = (value or "medium").lower()
        if value not in allowed:
            raise ValueError(f"encoder_preset must be one of {sorted(allowed)}")
        return value

    @field_validator("whisper_model")
    @classmethod
    def _validate_whisper_model(cls, value: str) -> str:
        allowed = {"tiny", "base", "small", "medium", "large-v3", "large-v3-turbo", "turbo"}
        value = (value or "").strip().lower()
        if value in {"", "auto"}:
            return ""
        if value not in allowed:
            raise ValueError(f"whisper_model must be one of {sorted(allowed | {'auto'})}")
        return value


class AppConfigUpdate(BaseModel):
    """Partial update payload for ``PUT /api/system/config``."""

    hardware_mode: HardwareMode | None = None
    encoder_preset: str | None = None
    encoder_quality: int | None = Field(default=None, ge=0, le=51)
    whisper_model: str | None = None
    whisper_language: str | None = None
    transcription_engine: TranscriptionEngine | None = None
    groq_api_key: str | None = Field(default=None, max_length=512)
    gemini_api_key: str | None = Field(default=None, max_length=512)
    gemini_image_model: str | None = Field(default=None, max_length=128)
    openai_api_key: str | None = Field(default=None, max_length=512)
    fal_api_key: str | None = Field(default=None, max_length=512)
    ffmpeg_path: str | None = None
    ffprobe_path: str | None = None
    ytdlp_path: str | None = None


def ensure_directories() -> None:
    """Create runtime directories if they do not exist yet."""
    for directory in (FONTS_DIR, WORKSPACE_DIR, EXPORTS_DIR, MODELS_DIR, LOGS_DIR, THUMBNAIL_STYLES_DIR):
        directory.mkdir(parents=True, exist_ok=True)


def load_config() -> AppConfig:
    """Read ``config.json``, falling back to defaults when missing/corrupt."""
    with _CONFIG_LOCK:
        if not CONFIG_PATH.exists():
            return AppConfig()
        try:
            data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return AppConfig()
            return AppConfig.model_validate(data)
        except Exception:
            # A corrupt local config should never brick the backend.
            return AppConfig()


def save_config(config: AppConfig) -> AppConfig:
    """Atomically persist the configuration."""
    with _CONFIG_LOCK:
        CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = CONFIG_PATH.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(config.model_dump(), indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        os.replace(tmp, CONFIG_PATH)
        return config


def update_config(patch: dict) -> AppConfig:
    """Apply a partial update and persist it."""
    with _CONFIG_LOCK:
        current = load_config()
        merged = current.model_dump()
        for key, value in patch.items():
            if value is not None and key in merged:
                merged[key] = value
        updated = AppConfig.model_validate(merged)
        return save_config(updated)
