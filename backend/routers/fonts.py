"""Font listing endpoint."""
from __future__ import annotations

from fastapi import APIRouter

from services.fonts import fonts_payload, scan_custom_fonts

router = APIRouter(prefix="/api/fonts", tags=["fonts"])


@router.get("")
def list_fonts() -> dict:
    """List custom fonts from backend/fonts/ plus system fallbacks."""
    return fonts_payload()


@router.get("/custom")
def list_custom_fonts() -> list[dict]:
    return scan_custom_fonts()
