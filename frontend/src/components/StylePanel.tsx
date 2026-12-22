"use client";

import { useEffect, useMemo, useState } from "react";
import { FolderOpen, RefreshCw, RotateCcw, Type } from "lucide-react";
import { useElementSize } from "@/hooks/useElementSize";
import { CaptionLine, captionPositionStyle } from "./CaptionOverlay";
import { ColorField, SegmentedControl, Slider, Spinner, Toggle } from "./ui";
import { DEFAULT_CAPTION_STYLE } from "@/lib/defaults";
import { cn } from "@/lib/format";
import type { CaptionPosition, CaptionStyle, FontsResponse } from "@/lib/types";

const SAMPLE_WORDS = [
  "THIS",
  "IS",
  "HOW",
  "YOUR",
  "CAPTIONS",
  "WILL",
  "LOOK",
  "IN",
  "THE",
  "FINAL",
  "EXPORT",
];

function StyleSample({ style }: { style: CaptionStyle }) {
  const words = useMemo(() => {
    const count = Math.max(1, Math.min(8, Math.round(style.words_per_caption || 4)));
    return SAMPLE_WORDS.slice(0, count);
  }, [style.words_per_caption]);
  const [sampleRef, sampleSize] = useElementSize<HTMLDivElement>();
  const [active, setActive] = useState(0);

  useEffect(() => {
    setActive(0);
    const timer = window.setInterval(() => {
      setActive((index) => (index + 1) % words.length);
    }, 750);
    return () => window.clearInterval(timer);
  }, [words.length, style.words_per_caption]);

  const stageWidth = sampleSize.width || 330;
  const stageHeight = sampleSize.height || 132;
  const scale = stageHeight / 600;
  const positionStyle = captionPositionStyle(style, scale, stageWidth, stageHeight);

  return (
    <div
      ref={sampleRef}
      className="relative h-[132px] overflow-hidden rounded-xl border border-white/10 bg-[radial-gradient(ellipse_at_30%_20%,#3b2a63_0%,#1a1c2b_45%,#0a0b11_100%)]"
    >
      <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/50 to-transparent" />
      <div className="absolute left-2 top-2 z-10 rounded bg-black/50 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-slate-400 backdrop-blur">
        Sample
      </div>
      <div
        className="absolute flex justify-center"
        style={positionStyle}
      >
        <CaptionLine words={words} activeIndex={active} style={style} scale={scale} />
      </div>
    </div>
  );
}

export interface StylePanelProps {
  style: CaptionStyle;
  onChange: (patch: Partial<CaptionStyle>) => void;
  onReset: () => void;
  fonts: FontsResponse | null;
  fontsLoading: boolean;
  onRefreshFonts: () => void;
}

export function StylePanel({
  style,
  onChange,
  onReset,
  fonts,
  fontsLoading,
  onRefreshFonts,
}: StylePanelProps) {
  const customFonts = fonts?.custom_fonts ?? [];
  const systemFonts = fonts?.system_fonts ?? [];
  const allFonts = fonts?.fonts ?? [...customFonts, ...systemFonts];
  const known = allFonts.some((font) => font.font_name === style.font_family);
  const isDefault = JSON.stringify(style) === JSON.stringify(DEFAULT_CAPTION_STYLE);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 py-3.5">
        <StyleSample style={style} />

        {/* font */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Type className="h-3.5 w-3.5 text-accent-soft" />
              <span className="text-xs font-semibold text-slate-200">Typography</span>
            </div>
            <button
              type="button"
              onClick={onRefreshFonts}
              disabled={fontsLoading}
              className="btn-ghost px-1.5 py-1 text-[11px]"
              title="Re-scan backend/fonts"
            >
              <RefreshCw className={cn("h-3 w-3", fontsLoading && "animate-spin")} />
              Refresh
            </button>
          </div>

          <label className="block">
            <span className="label mb-1.5 block">Font family</span>
            <div className="relative">
              <select
                value={style.font_family}
                onChange={(event) => onChange({ font_family: event.target.value })}
                className="input appearance-none pr-8"
                disabled={fontsLoading && !fonts}
              >
                {!known && (
                  <option value={style.font_family} className="bg-ink-900">
                    {style.font_family}
                  </option>
                )}
                {customFonts.length > 0 && (
                  <optgroup label="Custom fonts (backend/fonts)">
                    {customFonts.map((font) => (
                      <option
                        key={`custom-${font.font_name}-${font.file || ""}`}
                        value={font.font_name}
                        className="bg-ink-900"
                      >
                        {font.full_name || font.font_name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {systemFonts.length > 0 && (
                  <optgroup label="System fonts">
                    {systemFonts.map((font) => (
                      <option
                        key={`system-${font.font_name}-${font.file || font.family}`}
                        value={font.font_name}
                        className="bg-ink-900"
                      >
                        {font.full_name || font.font_name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-slate-500">
                ▾
              </span>
            </div>
          </label>

          <div className="flex items-center gap-2.5 rounded-lg border border-white/5 bg-white/[0.025] px-2.5 py-2">
            <span
              className="flex h-9 w-11 shrink-0 items-center justify-center rounded-lg bg-black/40 text-lg leading-none text-white"
              style={{ fontFamily: `"${style.font_family}", Arial, sans-serif` }}
            >
              Aa
            </span>
            <div className="min-w-0 flex-1">
              <div
                className="truncate text-sm text-slate-200"
                style={{ fontFamily: `"${style.font_family}", Arial, sans-serif` }}
              >
                The quick brown fox
              </div>
              <div className="truncate text-[10px] text-slate-500">
                {customFonts.length} custom · {systemFonts.length} system
              </div>
            </div>
          </div>

          <p className="flex items-start gap-1.5 text-[10px] leading-relaxed text-slate-500">
            <FolderOpen className="mt-0.5 h-3 w-3 shrink-0" />
            <span>
              Add <span className="font-mono text-slate-400">.ttf</span> /{" "}
              <span className="font-mono text-slate-400">.otf</span> files to{" "}
              <span className="font-mono text-slate-400">
                {fonts?.fonts_dir || "backend/fonts"}
              </span>{" "}
              then hit Refresh. Exports fall back to Arial if a font is missing.
            </span>
          </p>

          <Slider
            label="Font size"
            min={16}
            max={240}
            step={2}
            value={style.font_size}
            display={`${style.font_size}px`}
            hint="Pixels relative to the output resolution (1080p / 1920px vertical)."
            onChange={(value) => onChange({ font_size: Math.round(value) })}
          />
          <div className="grid grid-cols-3 gap-2">
            <Toggle
              checked={style.bold}
              onChange={(value) => onChange({ bold: value })}
              label="Bold"
            />
            <Toggle
              checked={style.italic}
              onChange={(value) => onChange({ italic: value })}
              label="Italic"
            />
            <Toggle
              checked={style.uppercase}
              onChange={(value) => onChange({ uppercase: value })}
              label="UPPER"
            />
          </div>
        </section>

        <div className="h-px bg-white/5" />

        {/* colors */}
        <section className="space-y-3">
          <span className="text-xs font-semibold text-slate-200">Colors</span>
          <div className="grid grid-cols-2 gap-2">
            <ColorField
              label="Text"
              value={style.primary_color}
              onChange={(value) => onChange({ primary_color: value })}
            />
            <ColorField
              label="Active word"
              value={style.highlight_color}
              onChange={(value) => onChange({ highlight_color: value })}
            />
            <ColorField
              label="Outline"
              value={style.outline_color}
              onChange={(value) => onChange({ outline_color: value })}
            />
            <ColorField
              label="Background"
              value={style.background_color}
              onChange={(value) => onChange({ background_color: value })}
            />
          </div>
          <Toggle
            checked={style.background_box}
            onChange={(value) => onChange({ background_box: value })}
            label="Background box"
            hint="Opaque box behind the text (ASS BorderStyle=3) using the background colour instead of an outline."
          />
          <Slider
            label="Outline thickness"
            min={0}
            max={24}
            step={0.5}
            value={style.outline}
            display={`${style.outline}px`}
            disabled={style.background_box}
            onChange={(value) => onChange({ outline: value })}
          />
          <Slider
            label="Drop shadow"
            min={0}
            max={24}
            step={0.5}
            value={style.shadow}
            display={`${style.shadow}px`}
            onChange={(value) => onChange({ shadow: value })}
          />
        </section>

        <div className="h-px bg-white/5" />

        {/* layout */}
        <section className="space-y-3">
          <span className="text-xs font-semibold text-slate-200">Layout</span>
          <div>
            <span className="label mb-1.5 block">Position</span>
            <SegmentedControl<CaptionPosition>
              className="w-full [&>button]:flex-1"
              value={style.position}
              onChange={(value) => onChange({ position: value })}
              options={[
                { value: "bottom", label: "Bottom" },
                { value: "middle", label: "Middle" },
                { value: "top", label: "Top" },
              ]}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Slider
              label="Margin L"
              min={0}
              max={500}
              step={1}
              value={style.margin_l ?? 54}
              display={`${style.margin_l ?? 54}px`}
              onChange={(value) => onChange({ margin_l: Math.round(value) })}
            />
            <Slider
              label="Margin R"
              min={0}
              max={500}
              step={1}
              value={style.margin_r ?? 54}
              display={`${style.margin_r ?? 54}px`}
              onChange={(value) => onChange({ margin_r: Math.round(value) })}
            />
          </div>
          <Slider
            label="Margin V"
            min={0}
            max={1000}
            step={1}
            value={style.margin_v ?? 130}
            display={`${style.margin_v ?? 130}px`}
            disabled={style.position === "middle"}
            hint={
              style.position === "middle"
                ? "Vertical margin does not apply to vertically centered captions."
                : "Distance from the bottom (or top) edge in output pixels (1080p / 1080×1920)."
            }
            onChange={(value) => onChange({ margin_v: Math.round(value) })}
          />
          <Slider
            label="Words per caption"
            min={2}
            max={5}
            step={1}
            value={Math.min(5, Math.max(2, style.words_per_caption))}
            display={`${Math.min(5, Math.max(2, style.words_per_caption))}`}
            hint="Maximum words per caption line (2–5); long words may wrap to a second line."
            onChange={(value) => onChange({ words_per_caption: Math.round(value) })}
          />
        </section>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-white/5 bg-black/20 px-3.5 py-2.5">
        <span className="text-[10px] leading-snug text-slate-500">
          Style is saved in this browser and applied to exports.
        </span>
        <button
          type="button"
          onClick={onReset}
          disabled={isDefault}
          className="btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
          title="Restore the default caption style"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Reset
        </button>
      </div>
    </div>
  );
}
