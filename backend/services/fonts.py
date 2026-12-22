"""Custom font discovery for ``backend/fonts/``."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from config import FONTS_DIR, ensure_directories

FONT_EXTENSIONS = {".ttf", ".otf", ".ttc", ".otc"}

# Reasonable cross-platform fallbacks. The picker shows them after custom fonts.
SYSTEM_FALLBACK_FONTS = [
    "Arial",
    "Arial Black",
    "Impact",
    "Verdana",
    "Tahoma",
    "Trebuchet MS",
    "Segoe UI",
    "Georgia",
    "Comic Sans MS",
    "Liberation Sans",
    "DejaVu Sans",
    "Noto Sans",
]


def _read_font_names(path: Path) -> tuple[str | None, str | None, str | None]:
    """Read (typographic family, full name, subfamily) from a font's name table."""
    try:
        from fontTools.ttLib import TTFont  # type: ignore

        font = TTFont(str(path), fontNumber=0, lazy=True)
        try:
            name_table = font["name"]

            def lookup(name_id: int) -> str | None:
                preferred = [
                    rec
                    for rec in name_table.names
                    if rec.nameID == name_id and rec.platformID == 3 and rec.langID == 0x409
                ]
                candidates = preferred or [rec for rec in name_table.names if rec.nameID == name_id]
                for rec in candidates:
                    try:
                        value = rec.toUnicode().strip()
                        if value:
                            return value
                    except Exception:
                        continue
                return None

            typographic_family = lookup(16)
            legacy_family = lookup(1)
            full_name = lookup(4)
            subfamily = lookup(17) or lookup(2)
            return typographic_family or legacy_family, full_name, subfamily
        finally:
            font.close()
    except Exception:
        return None, None, None


def scan_custom_fonts() -> list[dict[str, Any]]:
    """Scan ``backend/fonts`` for .ttf/.otf files and extract family names."""
    ensure_directories()
    fonts: list[dict[str, Any]] = []
    if not FONTS_DIR.is_dir():
        return fonts
    for path in sorted(FONTS_DIR.iterdir(), key=lambda p: p.name.lower()):
        if not path.is_file() or path.suffix.lower() not in FONT_EXTENSIONS:
            continue
        if path.name.startswith("."):
            continue
        family, full_name, subfamily = _read_font_names(path)
        fallback = path.stem.replace("_", " ").replace("-", " ").strip() or path.stem
        family = family or fallback
        full_name = full_name or family
        fonts.append(
            {
                "file": path.name,
                "family": family,           # typographic family (e.g. "Montserrat")
                "full_name": full_name,     # full name (e.g. "Montserrat ExtraBold")
                "style": subfamily or "Regular",
                # Value to put in ASS Fontname / use in the UI dropdown.
                "font_name": full_name,
                "source": "custom",
                "ext": path.suffix.lower().lstrip("."),
            }
        )
    return fonts


def fonts_payload() -> dict[str, Any]:
    custom = scan_custom_fonts()
    system = [
        {"file": None, "family": name, "full_name": name, "style": "Regular", "font_name": name, "source": "system", "ext": None}
        for name in SYSTEM_FALLBACK_FONTS
    ]
    return {
        "fonts": custom + system,
        "custom_fonts": custom,
        "system_fonts": system,
        "fonts_dir": str(FONTS_DIR.resolve()),
    }
