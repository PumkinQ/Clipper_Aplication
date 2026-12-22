import type {
  CaptionStyle,
  CloudTranscribeEngine,
  DetectionParams,
  ExportSettings,
  TranscribeEngine,
  TransitionName,
} from "./types";

export const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  font_family: "Arial",
  font_size: 72,
  primary_color: "#FFFFFF",
  highlight_color: "#FFD400",
  outline_color: "#000000",
  background_color: "#000000",
  background_box: false,
  outline: 4,
  shadow: 2,
  position: "bottom",
  bold: true,
  italic: false,
  uppercase: true,
  words_per_caption: 4,
  margin_pct: 12,
  margin_l: 54,
  margin_r: 54,
  margin_v: 130,
};

export const DEFAULT_DETECTION_PARAMS: DetectionParams = {
  sensitivity: 50,
  pre_pad: 15,
  post_pad: 15,
  min_duration: 15,
  min_gap: 5,
  max_clips: 10,
  section: "full",
  custom_start: null,
  custom_end: null,
  priority: "hype",
  use_heatmap: true,
  heatmap_weight: 0.5,
};

export const DEFAULT_EXPORT_SETTINGS: ExportSettings = {
  mode: "individual",
  captions_enabled: true,
  subtitles_sidecar: true,
  transition: "fade",
  transition_duration: 0.8,
  aspect: "original",
  vertical_fill: "crop",
  vertical_scale: 100,
  vertical_offset_y: 0,
  blur_sigma: 36,
  darken: true,
  fade_in: true,
  fade_out: true,
  fade_duration: 0.5,
  music_enabled: false,
  original_volume: 100,
  music_volume: 25,
  music_start: 0,
  music_fade_out: true,
  music_fade_duration: 1.5,
  beat_sync: false,
  beat_sync_tolerance: 2,
};

export const TRANSITIONS: Array<{ value: TransitionName; label: string; description: string }> = [
  { value: "none", label: "None", description: "Hard cut between clips" },
  { value: "fade", label: "Fade", description: "Classic crossfade" },
  { value: "dissolve", label: "Dissolve", description: "Smooth pixel dissolve" },
  { value: "wipeleft", label: "Wipe Left", description: "Wipe towards the left" },
  { value: "wiperight", label: "Wipe Right", description: "Wipe towards the right" },
  { value: "slideup", label: "Slide Up", description: "New clip slides up" },
  { value: "smoothup", label: "Zoom In", description: "Smooth zoom / push transition" },
  { value: "pixelize", label: "Pixelize", description: "Mosaic pixel transition" },
];

export const WHISPER_MODELS = [
  { value: "auto", label: "Auto — Small (CPU) / Large v3 Turbo (GPU)" },
  { value: "small", label: "Small — recommended on CPU" },
  { value: "medium", label: "Medium — high accuracy, slower" },
  { value: "large-v3-turbo", label: "Large v3 Turbo — best accuracy (GPU)" },
  { value: "tiny", label: "Tiny — fastest, low accuracy" },
  { value: "base", label: "Base — fast, low accuracy" },
];

export const WHISPER_LANGUAGES = [
  { value: "id", label: "Indonesian (id)" },
  { value: "en", label: "English (en)" },
  { value: "auto", label: "Auto detect" },
];

export const CLOUD_ENGINES: Array<{
  value: CloudTranscribeEngine;
  label: string;
  model: string;
  hint: string;
}> = [
  {
    value: "gemini",
    label: "Gemini API",
    model: "gemini-2.5-flash",
    hint: "Great for casual Indonesian slang, noisy audio and code-switching. Uses structured JSON word timestamps.",
  },
  {
    value: "groq",
    label: "Groq Whisper",
    model: "whisper-large-v3-turbo",
    hint: "Fast Whisper large-v3-turbo in the cloud with word-level timestamps.",
  },
];

export interface TranscribeOptions {
  engine: TranscribeEngine;
  cloud_provider: CloudTranscribeEngine;
  model_size: string;
  language: string;
  use_vad: boolean;
  initial_prompt: string;
}

export const DEFAULT_TRANSCRIBE_OPTIONS: TranscribeOptions = {
  engine: "local",
  cloud_provider: "groq",
  model_size: "auto",
  language: "id",
  use_vad: true,
  initial_prompt: "",
};

export const STYLE_STORAGE_KEY = "clipper.captionStyle.v1";
export const DETECTION_STORAGE_KEY = "clipper.detectionParams.v1";
export const TRANSCRIBE_STORAGE_KEY = "clipper.transcribeOptions.v1";
