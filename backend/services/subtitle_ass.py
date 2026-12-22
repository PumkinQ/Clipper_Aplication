"""Dynamic Advanced SubStation Alpha (.ass) subtitle generation.

Features:
- Custom font family (loaded from backend/fonts via FFmpeg's fontsdir) with
  size, primary/highlight/outline colors, outline thickness, shadow and
  vertical position (bottom / middle / top).
- TikTok/Reels-style word-by-word highlighting: each caption chunk is emitted
  as a sequence of Dialogue events, one per active word, with the active word
  colored using ``highlight_color``.
- Output resolution aware (PlayResX/PlayResY) so the same style looks right on
  16:9 landscape and 9:16 vertical renders.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

_HEX_RE = re.compile(r"^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")

ALIGNMENT_BY_POSITION = {"bottom": 2, "middle": 5, "top": 8}


class CaptionStyle(BaseModel):
    """Visual style of burned-in captions."""

    font_family: str = Field(default="Arial", max_length=120)
    font_size: int = Field(default=72, ge=16, le=240)
    primary_color: str = "#FFFFFF"
    highlight_color: str = "#FFD400"
    outline_color: str = "#000000"
    outline: float = Field(default=4.0, ge=0, le=24)
    shadow: float = Field(default=2.0, ge=0, le=24)
    position: Literal["bottom", "middle", "top"] = "bottom"
    bold: bool = True
    italic: bool = False
    uppercase: bool = False
    words_per_caption: int = Field(default=4, ge=1, le=8)
    margin_pct: float = Field(default=10.0, ge=0, le=45)
    # Explicit ASS margins in output pixels. When omitted, the legacy percentage
    # margins are used so older saved styles keep working.
    margin_l: int | None = Field(default=None, ge=0, le=2000)
    margin_r: int | None = Field(default=None, ge=0, le=2000)
    margin_v: int | None = Field(default=None, ge=0, le=2000)
    background_color: str = "#000000"
    background_box: bool = False


def normalize_hex(value: str, fallback: str = "#FFFFFF") -> str:
    """Normalize ``#RGB`` / ``#RRGGBB`` / ``RRGGBB`` to ``#RRGGBB``."""
    match = _HEX_RE.match((value or "").strip())
    if not match:
        match = _HEX_RE.match(fallback)
        assert match is not None
    raw = match.group(1)
    if len(raw) == 3:
        raw = "".join(ch * 2 for ch in raw)
    return "#" + raw.upper()


def hex_to_ass_bgr(color: str, fallback: str = "#FFFFFF") -> str:
    """Convert a hex color to ASS ``BBGGRR`` (without the ``&H`` prefix)."""
    normalized = normalize_hex(color, fallback)
    rr, gg, bb = normalized[1:3], normalized[3:5], normalized[5:7]
    return f"{bb}{gg}{rr}".upper()


def _to_cs(seconds: float) -> int:
    return max(0, int(round(float(seconds) * 100)))


def format_ass_time(centiseconds: int) -> str:
    cs = max(0, int(centiseconds))
    hours, rem = divmod(cs, 360000)
    minutes, rem = divmod(rem, 6000)
    secs, hundredths = divmod(rem, 100)
    return f"{hours}:{minutes:02d}:{secs:02d}.{hundredths:02d}"


def escape_ass_text(text: str) -> str:
    """Make user text safe for an ASS Dialogue line (no override injection)."""
    text = str(text or "")
    text = text.replace("\r", " ").replace("\n", " ")
    text = text.replace("{", "(").replace("}", ")")
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _estimate_words(text: str, start: float, end: float) -> list[dict[str, Any]]:
    tokens = [t for t in re.split(r"\s+", (text or "").strip()) if t]
    if not tokens:
        return []
    weights = [len(t) + 1 for t in tokens]
    total = float(sum(weights))
    span = max(0.05, end - start)
    cursor = start
    words: list[dict[str, Any]] = []
    for token, weight in zip(tokens, weights):
        duration = span * weight / total
        words.append({"word": token, "start": cursor, "end": cursor + duration})
        cursor += duration
    return words


def _clip_words(
    segments: list[dict[str, Any]] | None,
    clip_start: float,
    duration: float,
) -> list[list[tuple[float, float, str]]]:
    """Return per-segment lists of ``(start, end, token)`` clipped/shifted to the clip."""
    clip_end = clip_start + duration
    groups: list[list[tuple[float, float, str]]] = []
    for segment in segments or []:
        seg_start = float(segment.get("start", 0.0))
        seg_end = float(segment.get("end", seg_start + 0.5))
        words = segment.get("words") or []
        if not words:
            words = _estimate_words(str(segment.get("text") or ""), seg_start, seg_end)
        clipped: list[tuple[float, float, str]] = []
        for word in words:
            token = str(word.get("word") or "").strip()
            if not token:
                continue
            try:
                w_start = float(word.get("start", seg_start))
                w_end = float(word.get("end", w_start + 0.1))
            except (TypeError, ValueError):
                continue
            if w_end <= clip_start + 0.001 or w_start >= clip_end - 0.001:
                continue
            start = max(0.0, w_start - clip_start)
            end = min(duration, w_end - clip_start)
            if end <= start:
                end = min(duration, start + 0.08)
            if end <= start:
                continue
            # Collapse internal whitespace and normalize tokens for display.
            token = re.sub(r"\s+", " ", token)
            clipped.append((start, end, token))
        if clipped:
            clipped.sort(key=lambda item: item[0])
            groups.append(clipped)
    return groups


def _chunk_words(
    words: list[tuple[float, float, str]],
    max_words: int,
) -> list[list[tuple[float, float, str]]]:
    """Split a segment's words into short caption chunks."""
    max_chars = max(14, max_words * 10)
    chunks: list[list[tuple[float, float, str]]] = []
    current: list[tuple[float, float, str]] = []
    current_chars = 0
    for word in words:
        token_len = len(word[2])
        if current and (len(current) >= max_words or current_chars + 1 + token_len > max_chars):
            chunks.append(current)
            current = []
            current_chars = 0
        current.append(word)
        current_chars += token_len + (1 if current_chars else 0)
    if current:
        chunks.append(current)
    return chunks


def generate_ass(
    segments: list[dict[str, Any]] | None,
    duration: float,
    style: CaptionStyle,
    video_width: int,
    video_height: int,
    *,
    clip_start: float = 0.0,
) -> tuple[str, int]:
    """Build the full .ass document. Returns ``(ass_text, dialogue_count)``.

    ``segments`` use absolute project timestamps; the clip covers
    ``[clip_start, clip_start + duration]``.
    """
    duration = max(0.01, float(duration))
    width = max(64, int(video_width or 1920))
    height = max(64, int(video_height or 1080))

    font = re.sub(r"[,\r\n]", " ", style.font_family or "Arial").strip() or "Arial"
    font = font.replace("'", "")
    primary = hex_to_ass_bgr(style.primary_color, "#FFFFFF")
    highlight = hex_to_ass_bgr(style.highlight_color, "#FFD400")
    outline_color_ass = hex_to_ass_bgr(style.outline_color, "#000000")
    background = hex_to_ass_bgr(style.background_color, "#000000")
    alignment = ALIGNMENT_BY_POSITION.get(style.position, 2)
    margin_l = int(style.margin_l) if style.margin_l is not None else int(round(width * 0.05))
    margin_r = int(style.margin_r) if style.margin_r is not None else int(round(width * 0.05))
    if style.margin_v is not None:
        margin_v = int(style.margin_v) if alignment != 5 else 0
    else:
        margin_v = int(round(height * (style.margin_pct / 100.0))) if alignment != 5 else 0
    bold = -1 if style.bold else 0
    italic = -1 if style.italic else 0
    # Background box mode (ASS BorderStyle=3) paints an opaque box behind the
    # text using the requested background colour; normal mode keeps an outline
    # and uses the background colour for the drop shadow/backdrop.
    if style.background_box:
        border_style = 3
        style_outline = background
        outline_thickness = max(1.0, float(style.outline))
        back_colour = f"&H00{background}"
    else:
        border_style = 1
        style_outline = outline_color_ass
        outline_thickness = float(style.outline)
        back_colour = f"&H80{background}"

    lines: list[str] = [
        "[Script Info]",
        "; Generated by Clipper_Aplication",
        "ScriptType: v4.00+",
        f"PlayResX: {width}",
        f"PlayResY: {height}",
        "WrapStyle: 2",
        "ScaledBorderAndShadow: yes",
        "YCbCr Matrix: TV.709",
        "Collisions: Normal",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        (
            "Style: Default,{font},{size},&H00{p},&H00{s},&H00{o},{back},{bold},{italic},0,0,100,100,0,0,{bs},{ol},{sh},{align},{ml},{mr},{mv},1"
        ).format(
            font=font,
            size=int(style.font_size),
            p=primary,
            s=primary,
            o=style_outline,
            back=back_colour,
            bold=bold,
            italic=italic,
            bs=border_style,
            ol=f"{outline_thickness:.2f}",
            sh=f"{float(style.shadow):.2f}",
            align=alignment,
            ml=margin_l,
            mr=margin_r,
            mv=margin_v,
        ),
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]

    groups = _clip_words(segments, clip_start, duration)
    dialogues: list[str] = []
    for words in groups:
        for chunk in _chunk_words(words, int(style.words_per_caption)):
            if not chunk:
                continue
            chunk_end = min(duration, max(chunk[-1][1], chunk[0][0] + 0.12))
            for index, (w_start, w_end, _token) in enumerate(chunk):
                step_start = w_start if index > 0 else max(0.0, w_start - 0.04)
                if index < len(chunk) - 1:
                    step_end = max(chunk[index + 1][0], step_start + 0.05)
                else:
                    step_end = max(w_end, step_start + 0.12)
                step_end = min(duration, step_end)
                start_cs = _to_cs(step_start)
                end_cs = _to_cs(step_end)
                if end_cs <= start_cs:
                    end_cs = start_cs + 4
                # Keep dialogue inside the clip duration.
                max_cs = _to_cs(duration)
                if start_cs >= max_cs:
                    continue
                end_cs = min(max_cs, end_cs)

                rendered_tokens: list[str] = []
                for j, (_s, _e, token) in enumerate(chunk):
                    display = escape_ass_text(token)
                    if style.uppercase:
                        display = display.upper()
                    if j == index:
                        rendered_tokens.append(f"{{\\c&H{highlight}&}}{display}{{\\c&H{primary}&}}")
                    else:
                        rendered_tokens.append(display)
                prefix = ""
                if index == 0:
                    prefix += "{\\fad(40,0)}"
                if index == len(chunk) - 1:
                    prefix += "{\\fad(0,50)}"
                text = prefix + " ".join(rendered_tokens)
                dialogues.append(
                    f"Dialogue: 0,{format_ass_time(start_cs)},{format_ass_time(end_cs)},Default,,0,0,0,,{text}"
                )

    lines.extend(dialogues)
    lines.append("")
    return "\n".join(lines), len(dialogues)


def clip_and_shift_segments(
    segments: list[dict[str, Any]] | None,
    clip_start: float,
    duration: float,
    *,
    offset: float = 0.0,
) -> list[dict[str, Any]]:
    """Clip caption segments to a clip window and shift them onto a timeline.

    ``segments`` are stored with absolute project timestamps.  The returned
    copies cover only text inside ``[clip_start, clip_start + duration]`` and
    have relative timestamps starting at ``offset`` (e.g. the clip's position
    inside a merged compilation).
    """
    clip_start = float(clip_start)
    duration = max(0.01, float(duration))
    clip_end = clip_start + duration
    offset = float(offset)
    out: list[dict[str, Any]] = []
    for segment in segments or []:
        try:
            seg_start = float(segment.get("start", 0.0))
            seg_end = float(segment.get("end", seg_start + 0.5))
        except (TypeError, ValueError):
            continue
        if seg_end <= clip_start + 0.001 or seg_start >= clip_end - 0.001:
            continue
        mapped_start = max(clip_start, seg_start) - clip_start + offset
        mapped_end = min(clip_end, seg_end) - clip_start + offset
        if mapped_end - mapped_start < 0.01:
            continue
        words_out: list[dict[str, Any]] = []
        for word in segment.get("words") or []:
            token = str(word.get("word") or "").strip()
            if not token:
                continue
            try:
                w_start = float(word.get("start", seg_start))
                w_end = float(word.get("end", w_start + 0.1))
            except (TypeError, ValueError):
                continue
            if w_end <= clip_start + 0.001 or w_start >= clip_end - 0.001:
                continue
            m_start = max(clip_start, w_start) - clip_start + offset
            m_end = min(clip_end, w_end) - clip_start + offset
            if m_end <= m_start:
                m_end = min(offset + duration, m_start + 0.05)
            words_out.append(
                {
                    "word": token,
                    "start": round(m_start, 3),
                    "end": round(m_end, 3),
                    "probability": word.get("probability", 0.5),
                }
            )
        text = re.sub(r"\s+", " ", str(segment.get("text") or "")).strip()
        if not text and words_out:
            text = " ".join(w["word"] for w in words_out)
        if not text:
            continue
        out.append(
            {
                "start": round(mapped_start, 3),
                "end": round(mapped_end, 3),
                "text": text,
                "words": sorted(words_out, key=lambda w: w["start"]),
            }
        )
    out.sort(key=lambda s: s["start"])
    return out


def format_srt_time(seconds: float) -> str:
    ms = max(0, int(round(float(seconds) * 1000)))
    hours, rem = divmod(ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, millis = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def generate_srt(
    segments: list[dict[str, Any]] | None,
    duration: float,
    style: CaptionStyle | None = None,
    *,
    clip_start: float = 0.0,
) -> tuple[str, int]:
    """Build a standard SubRip (.srt) document for a clip/compilation."""
    duration = max(0.01, float(duration))
    uppercase = bool(style.uppercase) if style else False
    clipped = clip_and_shift_segments(segments, clip_start, duration, offset=0.0)
    cues: list[str] = []
    for index, segment in enumerate(clipped, start=1):
        start = max(0.0, min(duration, float(segment["start"])))
        end = max(start + 0.05, min(duration, float(segment["end"])))
        text = re.sub(r"\s+", " ", str(segment.get("text") or "")).strip()
        if not text:
            continue
        if uppercase:
            text = text.upper()
        cues.append(
            f"{len(cues) + 1}\n{format_srt_time(start)} --> {format_srt_time(end)}\n{text}\n"
        )
    return "\n".join(cues), len(cues)


def write_srt(
    output_path: str | Path,
    segments: list[dict[str, Any]] | None,
    duration: float,
    style: CaptionStyle | None = None,
    *,
    clip_start: float = 0.0,
) -> int:
    """Generate and save an .srt file. Returns cue count."""
    srt_text, count = generate_srt(segments, duration, style, clip_start=clip_start)
    path = Path(output_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(srt_text, encoding="utf-8")
    return count


def write_ass(
    output_path: str | Path,
    segments: list[dict[str, Any]] | None,
    duration: float,
    style: CaptionStyle,
    video_width: int,
    video_height: int,
    *,
    clip_start: float = 0.0,
) -> int:
    """Generate and save an .ass file (UTF-8 with BOM). Returns dialogue count."""
    ass_text, count = generate_ass(
        segments, duration, style, video_width, video_height, clip_start=clip_start
    )
    path = Path(output_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(ass_text, encoding="utf-8-sig")
    return count
