// Shared API types for Clipper_Aplication.

export type HardwareMode = "auto" | "cpu" | "cuda";
export type SourceType = "youtube" | "local_path" | "upload";
export type ExportMode = "individual" | "merged";
export type AspectRatio = "original" | "vertical";
export type VerticalFill = "crop" | "blur";
export type TransitionName =
  | "none"
  | "fade"
  | "dissolve"
  | "wipeleft"
  | "wiperight"
  | "slideup"
  | "smoothup"
  | "circleopen"
  | "pixelize";
export type CaptionPosition = "bottom" | "middle" | "top";
export type JobStatus = "queued" | "running" | "completed" | "failed";

export interface AppConfig {
  hardware_mode: HardwareMode;
  encoder_preset: string;
  encoder_quality: number;
  whisper_model: string;
  whisper_language: string;
  ffmpeg_path: string;
  ffprobe_path: string;
  ytdlp_path: string;
}

export interface EffectiveSettings {
  mode: HardwareMode;
  use_gpu: boolean;
  gpu_requested: boolean;
  gpu_unavailable: boolean;
  nvenc_unavailable: boolean;
  whisper_device: "cuda" | "cpu";
  whisper_compute_type: string;
  video_encoder: "h264_nvenc" | "libx264";
  encoder_preset: string;
  encoder_quality: number;
}

export interface HardwareInfo {
  ffmpeg: {
    available: boolean;
    path: string | null;
    version: string | null;
    encoders: { h264_nvenc: boolean; libx264: boolean };
    filters: { ass: boolean; xfade: boolean };
  };
  ffprobe: { available: boolean; path: string | null; version: string | null };
  ytdlp: { available: boolean; path: string | null; version: string | null; runner: string };
  cuda: {
    available: boolean;
    name: string | null;
    driver_version: string | null;
    nvidia_smi: boolean;
    torch_cuda: boolean;
    source: string | null;
    nvenc_available: boolean;
  };
  platform: { os: string; system: string };
  effective: EffectiveSettings;
}

export interface HardwarePayload {
  hardware: HardwareInfo;
  config: AppConfig;
  ready: boolean;
}

export interface Clip {
  id: string;
  start: number;
  end: number;
  score: number;
  selected: boolean;
  label: string;
}

export interface DetectionParams {
  sensitivity: number;
  pre_pad: number;
  post_pad: number;
  min_duration: number;
  min_gap: number;
  max_clips: number;
  use_heatmap: boolean;
  heatmap_weight: number;
}

export interface HeatCell {
  start_time: number;
  end_time: number;
  value: number;
}

export interface Word {
  word: string;
  start: number;
  end: number;
  probability?: number;
}

export interface CaptionSegment {
  id?: string;
  start: number;
  end: number;
  text: string;
  words?: Word[];
}

export interface CaptionDoc {
  clip_id: string;
  language: string;
  language_probability?: number;
  segments: CaptionSegment[];
  model: string;
  device: string;
  compute_type?: string;
  clip_start?: number;
  clip_end?: number;
  created_at?: string;
  updated_at?: string;
  edited?: boolean;
}

export interface ExportSubtitleFile {
  format: "srt" | "ass";
  filename: string;
  size?: number;
  url?: string;
  exists?: boolean;
}

export interface ExportEntry {
  id: string;
  filename: string;
  path?: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  fps?: number;
  mode: ExportMode;
  clip_ids: string[];
  label: string;
  aspect?: AspectRatio;
  vertical_fill?: VerticalFill | null;
  vertical_scale?: number | null;
  vertical_offset_y?: number | null;
  blur_sigma?: number | null;
  darken?: boolean | null;
  transition?: TransitionName | null;
  music?: MusicInfo | null;
  beat_sync?: BeatSyncInfo | null;
  bpm?: number | null;
  subtitles?: ExportSubtitleFile[];
  created_at: string;
  url?: string;
  exists?: boolean;
}

export interface MusicInfo {
  filename: string;
  path?: string;
  enabled?: boolean;
  original_volume?: number;
  music_volume?: number;
  music_start?: number;
  fade_out?: boolean;
  fade_duration?: number;
}

export interface MusicAnalysis {
  bpm: number;
  beat_times: number[];
  duration: number;
  method: string;
}

export interface ProjectMusicEntry {
  source: "upload" | "local";
  filename: string;
  original_name?: string;
  file?: string;
  path?: string;
  size?: number;
  uploaded_at?: string;
  analysis?: MusicAnalysis | null;
  exists?: boolean;
  url?: string;
}

export interface BeatSyncClipPlan {
  clip_id: string;
  label: string;
  index: number;
  original_start: number;
  original_end: number;
  start: number;
  end: number;
  original_duration: number;
  duration: number;
  shift: number;
  cut_time: number;
  beat_time: number;
  snap_error: number;
  is_last?: boolean;
}

export interface BeatSyncPlan {
  bpm: number;
  beat_times: number[];
  music_duration?: number;
  method?: string;
  tolerance?: number;
  music_start?: number;
  transition?: string;
  transition_duration?: number;
  clips: BeatSyncClipPlan[];
  cut_times: number[];
  timeline_duration?: number;
  total_shift?: number;
}

export interface BeatPlanResponse {
  project_id: string;
  analysis: MusicAnalysis;
  plan: BeatSyncPlan;
  music?: ProjectMusicEntry | null;
}

export interface BeatSyncInfo {
  bpm: number;
  method?: string;
  tolerance?: number;
  music_start?: number;
  cut_times: number[];
  timeline_duration?: number;
  total_shift?: number;
  clips?: BeatSyncClipPlan[];
}

export interface ClipMediaEntry {
  file: string;
  source_start: number;
  source_end: number;
  downloaded_at?: string;
}

export interface SubtitleRequestPayload {
  format: "srt" | "ass";
  clip_id?: string | null;
  clip_ids?: string[] | null;
  style?: CaptionStyle;
  aspect?: AspectRatio;
  transition?: TransitionName;
  transition_duration?: number;
}

export interface SubtitleResponse {
  project_id: string;
  filename: string;
  format: "srt" | "ass";
  cues: number;
  clip_ids: string[];
  duration: number;
  size: number;
  url: string;
}

export interface ExportsListing {
  project_id: string;
  output_dir: string;
  exports: ExportEntry[];
}

export interface ExportJobResult {
  project_id: string;
  output_dir: string;
  exports: ExportEntry[];
  warnings: string[];
  encoder: string;
  gpu_fallback: boolean;
  music?: MusicInfo | null;
  beat_sync?: BeatSyncInfo | null;
}

export interface Project {
  id: string;
  title: string;
  status: "processing" | "downloading" | "ready" | "error";
  source_type: SourceType;
  source_url?: string | null;
  original_url?: string | null;
  source_path?: string | null;
  video_file?: string | null;
  uploader?: string | null;
  youtube_id?: string | null;
  analysis_only?: boolean;
  clip_media?: Record<string, ClipMediaEntry>;
  duration: number;
  width: number;
  height: number;
  fps: number;
  has_audio?: boolean;
  thumbnail?: string | null;
  heatmap: HeatCell[];
  clips: Clip[];
  captions: Record<string, CaptionDoc>;
  exports: ExportEntry[];
  music?: ProjectMusicEntry | null;
  error?: string | null;
  waveform_points?: number;
  created_at?: string;
  updated_at?: string;
  has_source_video?: boolean;
  detection?: { params: DetectionParams; audio_peaks: number; heatmap_used: boolean };
}

export interface ProjectSummary {
  id: string;
  title: string;
  source_type: SourceType;
  status: string;
  duration: number;
  thumbnail?: string | null;
  created_at?: string;
  updated_at?: string;
  clip_count: number;
  export_count: number;
}

export interface WaveformResponse {
  duration: number;
  sample_rate: number;
  points: number;
  peaks: number[];
}

export interface YoutubeInfo {
  id: string | null;
  title: string;
  duration: number;
  thumbnail: string | null;
  uploader: string | null;
  webpage_url: string;
  extractor: string | null;
  heatmap: HeatCell[];
  view_count?: number | null;
  upload_date?: string | null;
}

export interface FontEntry {
  file: string | null;
  family: string;
  full_name: string;
  style: string;
  font_name: string;
  source: "custom" | "system";
  ext?: string | null;
}

export interface FontsResponse {
  fonts: FontEntry[];
  custom_fonts: FontEntry[];
  system_fonts: FontEntry[];
  fonts_dir: string;
}

export interface CaptionStyle {
  font_family: string;
  font_size: number;
  primary_color: string;
  highlight_color: string;
  outline_color: string;
  background_color: string;
  background_box: boolean;
  outline: number;
  shadow: number;
  position: CaptionPosition;
  bold: boolean;
  italic: boolean;
  uppercase: boolean;
  words_per_caption: number;
  margin_pct: number;
  margin_l: number | null;
  margin_r: number | null;
  margin_v: number | null;
}

export interface ExportSettings {
  mode: ExportMode;
  captions_enabled: boolean;
  subtitles_sidecar: boolean;
  transition: TransitionName;
  transition_duration: number;
  aspect: AspectRatio;
  vertical_fill: VerticalFill;
  vertical_scale: number;
  vertical_offset_y: number;
  blur_sigma: number;
  darken: boolean;
  fade_in: boolean;
  fade_out: boolean;
  fade_duration: number;
  music_enabled: boolean;
  original_volume: number;
  music_volume: number;
  music_start: number;
  music_fade_out: boolean;
  music_fade_duration: number;
  beat_sync: boolean;
  beat_sync_tolerance: number;
}

export interface ExportRequestPayload extends ExportSettings {
  clip_ids: string[] | null;
  style: CaptionStyle;
}

export interface TranscribeRequest {
  clip_ids?: string[] | null;
  model_size?: string | null;
  language?: string;
  use_vad?: boolean;
  initial_prompt?: string | null;
}

export interface Job {
  id: string;
  type: string;
  project_id: string | null;
  status: JobStatus;
  progress: number;
  message: string;
  result: unknown;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface JobAccepted {
  project_id: string;
  job: Job;
}

export interface DetectionResult {
  clips: Clip[];
  audio_peaks: number;
  heatmap_used: boolean;
  heatmap_cells: number;
  duration: number;
  params: DetectionParams;
}
