import type {
  CaptionStyle,
  DetectionParams,
  ExportSettings,
  TransitionName,
} from "./types";

export const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  font_family: "Arial",
  font_size: 72,
  primary_color: "#FFFFFF",
  highlight_color: "#FFD400",
  outline_color: "#000000",
  outline: 4,
  shadow: 2,
  position: "bottom",
  bold: true,
  uppercase: true,
  words_per_caption: 4,
  margin_pct: 12,
};

export const DEFAULT_DETECTION_PARAMS: DetectionParams = {
  sensitivity: 50,
  pre_pad: 15,
  post_pad: 15,
  min_duration: 15,
  min_gap: 5,
  max_clips: 10,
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
  fade_in: true,
  fade_out: true,
  fade_duration: 0.5,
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
  { value: "tiny", label: "Tiny — fastest" },
  { value: "base", label: "Base — balanced" },
  { value: "small", label: "Small — better accuracy" },
  { value: "medium", label: "Medium — high accuracy, slower" },
];

export const WHISPER_LANGUAGES = [
  { value: "auto", label: "Auto detect" },
  { value: "id", label: "Indonesian (id)" },
  { value: "en", label: "English (en)" },
];

export interface TranscribeOptions {
  model_size: string;
  language: string;
  use_vad: boolean;
}

export const DEFAULT_TRANSCRIBE_OPTIONS: TranscribeOptions = {
  model_size: "base",
  language: "auto",
  use_vad: true,
};

export const STYLE_STORAGE_KEY = "clipper.captionStyle.v1";
export const DETECTION_STORAGE_KEY = "clipper.detectionParams.v1";
export const TRANSCRIBE_STORAGE_KEY = "clipper.transcribeOptions.v1";
